// Primary BAND transport (PLAN R23, ROADMAP T-P1-02): puppeteer-core against the shared
// chrome-headless-shell container.
//
// One isolated BrowserContext per bot, encrypted cookies + localStorage restored from and
// saved to Postgres, one tab that listens to every configured chat through the CDP
// Network.webSocketFrameReceived listener, and a single queued tab navigation per reply.
// BAND's own page is never used for scraping members; only chat frames are read.

const BAND_HOME_URL = "https://www.band.us/";
const BAND_CHAT_URL_TEMPLATE = "https://www.band.us/band/{channelId}/chat";
const LOGIN_URL_RE = /\/(sign-?in|login|auth)(\/|\?|$)/i;
const BLOCKED_RESOURCE_TYPES = new Set(["font", "media"]);
const MAX_COOLDOWN_ENTRIES = 500;
const SELECTORS = Object.freeze({
  // BAND's chat composer is a contenteditable box.
  composer: '[contenteditable="true"]',
});

function isAllowedRequestUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > 4096) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "wss:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "band.us" || host.endsWith(".band.us");
}

function isLoginUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  try {
    return LOGIN_URL_RE.test(new URL(rawUrl).pathname);
  } catch {
    return false;
  }
}

function buildChatUrl(template, channelId) {
  return String(template).replace("{channelId}", encodeURIComponent(channelId));
}

function createPuppeteerClient(deps = {}) {
  const CONFIG = deps.config || require("../config");
  const logger = deps.logger || require("../logger");
  const protocol = deps.protocol || require("../ws/protocol");
  const nowFn = deps.now || Date.now;
  const randomFn = deps.random || Math.random;
  const setTimer = deps.setTimeout || setTimeout;
  const clearTimer = deps.clearTimeout || clearTimeout;
  const setPeriodic = deps.setInterval || setInterval;
  const clearPeriodic = deps.clearInterval || clearInterval;
  const exit = typeof deps.exit === "function" ? deps.exit : (code) => process.exit(code);
  const sessionManager = deps.sessionManager || null;
  const selectors = { ...SELECTORS, ...(deps.selectors || {}) };
  const chatUrlTemplate =
    typeof deps.chatUrlTemplate === "string" ? deps.chatUrlTemplate : BAND_CHAT_URL_TEMPLATE;

  const channelStates = new Map();
  const cooldowns = new Map();
  const channelSends = new Map();
  const sendQueue = [];

  let browser = null;
  let context = null;
  let page = null;
  let cdp = null;
  let connectPromise = null;
  let reconnectTimer = null;
  let reloadTimer = null;
  let saveTimer = null;
  let reconnectAttempt = 0;
  let sendBusy = false;
  let lastSendAt = 0;
  let closed = false;
  let lastIncomingAt = 0;
  let lastLoginFailure = null;
  let chatHandler = () => {};

  function onChat(fn) {
    chatHandler = typeof fn === "function" ? fn : () => {};
  }

  function setStatus(state, nextStatus) {
    if (state.status !== nextStatus) {
      state.status = nextStatus;
      state.statusSince = nowFn();
    }
  }

  function recordLoginFailure(channelId, reason) {
    lastLoginFailure = { at: nowFn(), channelId, reason };
  }

  function createChannelState(channelId) {
    return {
      channelId,
      status: "disconnected",
      statusSince: nowFn(),
      loginRefused: false,
      lastIncomingAt: 0,
    };
  }

  function loadPuppeteer() {
    if (deps.puppeteer) return deps.puppeteer;
    try {
      return require("puppeteer-core");
    } catch {
      throw new Error("puppeteer-core is not installed; BAND_TRANSPORT=ws is the fallback.");
    }
  }

  // ============================================================
  // CONNECT
  // ============================================================
  function connect() {
    if (connectPromise) {
      logger.warn("BAND transport has already been started.");
      return connectPromise;
    }
    closed = false;
    for (const channelId of CONFIG.CHANNEL_IDS) {
      channelStates.set(channelId, createChannelState(channelId));
    }
    connectPromise = start().catch((err) => {
      connectPromise = null;
      disposeConnection();
      for (const state of channelStates.values()) {
        setStatus(state, "disconnected");
      }
      recordLoginFailure(null, "browser connection failed");
      logger.error("BAND browser connection failed:", err && err.message ? err.message : "unknown error");
      scheduleReconnect();
    });
    return connectPromise;
  }

  // Drop only our own client: the Chromium container is shared with another bot.
  function disposeConnection() {
    const currentContext = context;
    const currentBrowser = browser;
    context = null;
    page = null;
    cdp = null;
    browser = null;
    try {
      if (currentContext) currentContext.close().catch(() => {});
    } catch {
      // Already closed.
    }
    try {
      if (currentBrowser && typeof currentBrowser.disconnect === "function") {
        currentBrowser.disconnect();
      }
    } catch {
      // Already gone.
    }
  }

  async function start() {
    if (closed) return;
    const puppeteer = loadPuppeteer();
    logger.info("Connecting to the shared Chromium container...");
    const nextBrowser = await puppeteer.connect({
      browserURL: CONFIG.BROWSER_URL,
      defaultViewport: null,
    });
    if (closed) {
      try {
        nextBrowser.disconnect();
      } catch {
        // Already gone.
      }
      return;
    }

    browser = nextBrowser;
    browser.on("disconnected", onBrowserDisconnected);

    // Isolated state: never share cookies with another bot on the same browser.
    context = await browser.createBrowserContext();
    page = await context.newPage();
    if (typeof page.setDefaultTimeout === "function") {
      page.setDefaultTimeout(CONFIG.PAGE_LOAD_TIMEOUT_MS);
    }
    await installRequestRules(page);

    cdp = await page.createCDPSession();
    await cdp.send("Network.enable");
    cdp.on("Network.webSocketFrameReceived", onWebSocketFrame);

    const session = sessionManager ? await sessionManager.load() : null;
    await applyCookies(context, page, session);

    await page.goto(BAND_HOME_URL, {
      waitUntil: "domcontentloaded",
      timeout: CONFIG.PAGE_LOAD_TIMEOUT_MS,
    });

    if (await applyLocalStorage(page, session)) {
      await reloadPage();
    }

    if (isLoginUrl(page.url())) {
      for (const state of channelStates.values()) {
        state.loginRefused = true;
        setStatus(state, "re-auth-needed");
      }
      recordLoginFailure(null, "BAND showed the login page");
      logger.error("BAND session is not signed in — capture fresh cookies with dev-secrets.");
      return;
    }

    for (const state of channelStates.values()) {
      setStatus(state, "connected");
    }
    reconnectAttempt = 0;
    startTimers();
    if (session) logger.info("Saved BAND session restored.");
    logger.info(`BAND browser transport ready for ${channelStates.size} chat(s).`);
  }

  function onBrowserDisconnected() {
    if (closed) return;
    logger.error("BAND browser disconnected; exiting so Dokploy restarts the bot.");
    stopTimers();
    exit(1);
  }

  function scheduleReconnect() {
    if (closed) return;
    const base = CONFIG.RECONNECT_BASE_DELAY;
    const max = CONFIG.RECONNECT_MAX_DELAY;
    const delay =
      Math.min(base * Math.pow(2, reconnectAttempt), max) + Math.floor(randomFn() * 1000);
    reconnectAttempt++;
    logger.info(`Retrying BAND browser connection in ${Math.round(delay / 1000)}s...`);
    clearTimer(reconnectTimer);
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      if (closed) return;
      connectPromise = start().catch((err) => {
        connectPromise = null;
        logger.error(
          "BAND browser connection failed:",
          err && err.message ? err.message : "unknown error"
        );
        scheduleReconnect();
      });
    }, delay);
  }

  // Only *.band.us may load, and heavy assets plus incoming chat images are dropped.
  async function installRequestRules(target) {
    await target.setRequestInterception(true);
    target.on("request", (request) => {
      try {
        if (!isAllowedRequestUrl(request.url())) {
          request.abort("blockedbyclient");
          return;
        }
        const type = request.resourceType();
        if (BLOCKED_RESOURCE_TYPES.has(type)) {
          request.abort("blockedbyclient");
          return;
        }
        if (type === "image" && request.method() === "GET") {
          request.abort("blockedbyclient");
          return;
        }
        request.continue();
      } catch {
        try {
          request.abort();
        } catch {
          // The request is already finished.
        }
      }
    });
  }

  // ============================================================
  // SESSION (encrypted, in Postgres)
  // ============================================================
  async function applyCookies(ctx, pg, session) {
    if (!session || session.cookies.length === 0) return;
    try {
      if (typeof ctx.setCookie === "function") {
        await ctx.setCookie(...session.cookies);
      } else if (typeof pg.setCookie === "function") {
        await pg.setCookie(...session.cookies);
      }
    } catch {
      logger.warn("Could not apply the saved BAND cookies.");
    }
  }

  async function applyLocalStorage(pg, session) {
    if (!session || session.origins.length === 0) return false;
    let origin;
    try {
      origin = new URL(pg.url()).origin;
    } catch {
      return false;
    }
    const entry = session.origins.find((item) => item.origin === origin);
    if (!entry || entry.localStorage.length === 0) return false;
    try {
      await pg.evaluate((items) => {
        for (const item of items) {
          window.localStorage.setItem(item.name, item.value);
        }
      }, entry.localStorage);
      return true;
    } catch {
      logger.warn("Could not apply the saved BAND localStorage.");
      return false;
    }
  }

  async function captureSession() {
    const cookies = context
      ? typeof context.cookies === "function"
        ? await context.cookies()
        : await page.cookies()
      : [];
    const origins = [];
    if (page) {
      try {
        const origin = new URL(page.url()).origin;
        const items = await page.evaluate(() => {
          const out = [];
          for (let i = 0; i < window.localStorage.length && out.length < 200; i += 1) {
            const name = window.localStorage.key(i);
            if (typeof name === "string") {
              out.push({ name, value: String(window.localStorage.getItem(name) ?? "") });
            }
          }
          return out;
        });
        origins.push({ origin, localStorage: Array.isArray(items) ? items : [] });
      } catch {
        // A page mid-navigation simply means no localStorage this round.
      }
    }
    return { cookies, origins };
  }

  async function saveSessionNow() {
    if (!sessionManager || closed) return;
    try {
      const session = await captureSession();
      await sessionManager.save(session);
    } catch {
      logger.warn("Could not capture the BAND session.");
    }
  }

  // ============================================================
  // TIMERS
  // ============================================================
  function startTimers() {
    stopTimers();
    reloadTimer = setPeriodic(() => {
      reloadPage().catch(() => {
        // A failed reload keeps the current page; the next tick tries again.
      });
    }, CONFIG.PAGE_RELOAD_INTERVAL);
    saveTimer = setPeriodic(() => {
      saveSessionNow().catch(() => {
        // Never let a session save take the bot down.
      });
    }, CONFIG.SESSION_SAVE_INTERVAL);
  }

  function stopTimers() {
    if (reloadTimer) {
      clearPeriodic(reloadTimer);
      reloadTimer = null;
    }
    if (saveTimer) {
      clearPeriodic(saveTimer);
      saveTimer = null;
    }
  }

  async function reloadPage() {
    if (!page || closed) return;
    await page.reload({ waitUntil: "domcontentloaded", timeout: CONFIG.PAGE_LOAD_TIMEOUT_MS });
  }

  // ============================================================
  // INCOMING CHAT (CDP WebSocket frames)
  // ============================================================
  function onWebSocketFrame(event) {
    if (closed) return;
    const payload = event && event.response ? event.response.payloadData : null;
    if (typeof payload !== "string" || payload.length === 0) return;
    lastIncomingAt = nowFn();

    const decoded = protocol.decode(payload, logger);
    if (decoded.type !== "chat") return;
    if (!channelStates.has(decoded.channelId)) {
      logger.debug("[CHAT] ignored a chat that is not in CHANNEL_IDS");
      return;
    }
    // The bot account's own messages echo back; never answer ourselves.
    if (decoded.userNo === CONFIG.BOT_USER_NO) return;

    const state = channelStates.get(decoded.channelId);
    if (state) state.lastIncomingAt = lastIncomingAt;

    Promise.resolve()
      .then(() => chatHandler(decoded))
      .catch((err) => {
        const message = err && err.message ? err.message : String(err);
        logger.error(`Error handling chat message for ${decoded.channelId}:`, message);
      });
  }

  // ============================================================
  // OUTGOING RATE LIMITER
  // ============================================================
  function pruneCooldowns(now) {
    if (cooldowns.size <= MAX_COOLDOWN_ENTRIES) return;
    for (const [key, last] of cooldowns) {
      if (now - last >= CONFIG.COOLDOWN_MS) cooldowns.delete(key);
    }
  }

  function consumeCooldown(userNo, command) {
    if (userNo == null || !command) return true;
    const now = nowFn();
    pruneCooldowns(now);
    const key = `${userNo}:${command}`;
    const last = cooldowns.get(key) || 0;
    if (now - last < CONFIG.COOLDOWN_MS) {
      logger.debug(`[COOLDOWN] dropped ${command} for user ${userNo}`);
      return false;
    }
    cooldowns.set(key, now);
    return true;
  }

  function allowChannelSend(channelId) {
    const now = nowFn();
    const cutoff = now - 60000;
    const list = (channelSends.get(channelId) || []).filter((t) => t > cutoff);
    if (list.length >= CONFIG.MAX_SENDS_PER_MIN) {
      channelSends.set(channelId, list);
      return false;
    }
    list.push(now);
    channelSends.set(channelId, list);
    return true;
  }

  function send(channelId, text, meta = {}) {
    if (closed || typeof text !== "string" || text.length === 0) return false;
    const { userNo, command, priority, cooldownChecked } = meta;
    if (!cooldownChecked && !consumeCooldown(userNo, command)) return false;
    if (priority !== "alert" && !allowChannelSend(channelId)) {
      logger.debug(`[RATELIMIT] channel ${channelId} over cap — dropped a reply`);
      return false;
    }
    sendQueue.push({ channelId, text });
    drain();
    return true;
  }

  function drain() {
    if (closed || sendBusy || sendQueue.length === 0) return;
    sendBusy = true;
    Promise.resolve()
      .then(async () => {
        while (!closed && sendQueue.length > 0) {
          const item = sendQueue.shift();
          const wait = Math.max(0, CONFIG.MIN_SEND_INTERVAL - (nowFn() - lastSendAt));
          if (wait > 0) await delay(wait);
          if (closed) return;
          await deliver(item);
          lastSendAt = nowFn();
        }
      })
      .catch((err) => {
        logger.error("BAND send queue failed:", err && err.message ? err.message : "unknown error");
      })
      .finally(() => {
        sendBusy = false;
        if (!closed && sendQueue.length > 0) drain();
      });
  }

  function delay(ms) {
    return new Promise((resolve) => {
      setTimer(resolve, ms);
    });
  }

  // One tab: open the chat, type the reply, press Enter, then move on.
  async function deliver(item) {
    if (!page || closed) return false;
    const state = channelStates.get(item.channelId);
    if (!state || state.status !== "connected") {
      logger.warn(`Cannot send to ${item.channelId} — chat is not connected`);
      return false;
    }
    try {
      await page.goto(buildChatUrl(chatUrlTemplate, item.channelId), {
        waitUntil: "domcontentloaded",
        timeout: CONFIG.PAGE_LOAD_TIMEOUT_MS,
      });
      if (isLoginUrl(page.url())) {
        recordLoginFailure(item.channelId, "BAND showed the login page");
        state.loginRefused = true;
        setStatus(state, "re-auth-needed");
        logger.error("BAND session expired while sending; capture fresh cookies with dev-secrets.");
        return false;
      }
      await page.waitForSelector(selectors.composer, { timeout: CONFIG.SEND_TIMEOUT_MS });
      await page.click(selectors.composer);
      await typeReply(page, item.text);
      await page.keyboard.press("Enter");
      logger.info(`[SENT] reply sent to ${item.channelId} (${item.text.length} chars)`);
      return true;
    } catch (err) {
      const message = err && err.message ? err.message : "unknown error";
      logger.warn(`Failed to send a reply to ${item.channelId}: ${message}`);
      return false;
    }
  }

  async function typeReply(target, text) {
    const lines = String(text).split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].length > 0) await target.keyboard.type(lines[i]);
      if (i < lines.length - 1) {
        await target.keyboard.down("Shift");
        await target.keyboard.press("Enter");
        await target.keyboard.up("Shift");
      }
    }
  }

  // In browser mode the bot's own echoes are dropped by user number, not by message id.
  function hasSentMsgTid() {
    return false;
  }

  function close() {
    closed = true;
    connectPromise = null;
    stopTimers();
    clearTimer(reconnectTimer);
    reconnectTimer = null;
    sendQueue.length = 0;
    for (const state of channelStates.values()) {
      state.loginRefused = false;
      setStatus(state, "disconnected");
    }
    disposeConnection();
  }

  // ============================================================
  // STATUS ACCESSORS
  // ============================================================
  function getStatus() {
    const states = Array.from(channelStates.values());
    if (states.some((state) => state.status === "re-auth-needed")) return "re-auth-needed";
    if (states.length > 0 && states.every((state) => state.status === "connected")) {
      return "connected";
    }
    return "disconnected";
  }

  function getChannelStates() {
    return Array.from(channelStates.values()).map((state) => ({
      channelId: state.channelId,
      status: state.status,
      since: state.statusSince,
      loginRefused: state.loginRefused,
      lastIncomingAt: state.lastIncomingAt,
    }));
  }

  function getLastLoginFailure() {
    return lastLoginFailure ? { ...lastLoginFailure } : null;
  }

  function getLastIncomingAt() {
    return lastIncomingAt;
  }

  return {
    transportName: "puppeteer",
    connect,
    close,
    onChat,
    consumeCooldown,
    send,
    hasSentMsgTid,
    getStatus,
    getChannelStates,
    getLastLoginFailure,
    getLastIncomingAt,
    // Exported for tests and for the dev-secrets documentation.
    isAllowedRequestUrl,
    buildChatUrl,
  };
}

module.exports = {
  BAND_HOME_URL,
  BAND_CHAT_URL_TEMPLATE,
  SELECTORS,
  isAllowedRequestUrl,
  isLoginUrl,
  buildChatUrl,
  createPuppeteerClient,
};
