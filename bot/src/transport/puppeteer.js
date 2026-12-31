// Primary BAND transport (PLAN R23, ROADMAP T-P1-02): puppeteer-core against the shared
// chrome-headless-shell container.
//
// One isolated BrowserContext per bot, encrypted cookies + localStorage restored from and
// saved to Postgres, one tab that listens to every configured chat through the CDP
// Network.webSocketFrameReceived listener, and a single queued tab navigation per reply.
// BAND's own page is never used for scraping members; only chat frames are read.

const dns = require("node:dns");
const net = require("node:net");

const BAND_HOME_URL = "https://www.band.us/";
const BAND_CHAT_URL_TEMPLATE = "https://www.band.us/band/{channelId}/chat";
const BAND_SCOPED_CHAT_URL_TEMPLATE = "https://www.band.us/band/{bandId}/chat/{channelId}";
const LOGIN_URL_RE = /\/(sign-?in|login|auth|about\/global\/intro)(\/|\?|$)/i;
const BAND_ID_HREF_RE = /\/band\/(\d+)(?:\/|$|\?)/;
const BAND_NO_JSON_RE = /"band_no"\s*:\s*"?(\d{4,15})"?/g;
const DISCOVERED_CHANNEL_ID_RE = /(?:(?:"(?:channel_id|chat_id|channelId|ct)"\s*:\s*")|\/chat\/|")(C-?[A-Za-z0-9_-]{2,64})"?/g;
const SAFE_CHANNEL_ID_RE = /^C-?[A-Za-z0-9_-]{2,64}$/;
const ALLOWED_STATIC_ASSET_HOSTS = new Set(["ssl.pstatic.net"]);
const BLOCKED_RESOURCE_TYPES = new Set(["font", "media"]);
const MAX_COOLDOWN_ENTRIES = 500;
const SELECTORS = Object.freeze({
  // BAND desktop web uses textarea._messageTextArea; keep contenteditable as fallback.
  composer: 'textarea._messageTextArea, textarea.chatWriteAreaBox, [contenteditable="true"]',
});

function isAllowedRequestUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > 4096) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "wss:") {
    return host === "band.us" || host.endsWith(".band.us");
  }
  if (parsed.protocol !== "https:") return false;
  return host === "band.us" || host.endsWith(".band.us") || ALLOWED_STATIC_ASSET_HOSTS.has(host);
}

function isLoginUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  try {
    return LOGIN_URL_RE.test(new URL(rawUrl).pathname);
  } catch {
    return false;
  }
}

function buildChatUrl(template, channelId, bandId = null) {
  if (bandId && String(template) === BAND_CHAT_URL_TEMPLATE) {
    return BAND_SCOPED_CHAT_URL_TEMPLATE.replace("{bandId}", encodeURIComponent(String(bandId))).replace(
      "{channelId}",
      encodeURIComponent(channelId)
    );
  }
  return String(template)
    .replace("{bandId}", encodeURIComponent(String(bandId || "")))
    .replace("{channelId}", encodeURIComponent(channelId));
}

// Chromium DevTools rejects /json/version requests whose Host header is not localhost or an IP.
// Resolving Docker service hostnames (e.g. "browser") to their IP lets puppeteer.connect work
// in both local Compose and Dokploy without changing BROWSER_URL.
async function resolveBrowserUrl(rawUrl, lookup = dns.promises.lookup) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || net.isIP(host) !== 0) {
    return rawUrl;
  }
  try {
    const resolved = await lookup(host);
    const address = typeof resolved === "string" ? resolved : resolved && resolved.address;
    if (typeof address !== "string" || net.isIP(address) === 0) return rawUrl;
    parsed.hostname = address.includes(":") ? `[${address}]` : address;
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return rawUrl;
  }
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
  const dnsLookup = typeof deps.dnsLookup === "function" ? deps.dnsLookup : dns.promises.lookup;
  const selectors = { ...SELECTORS, ...(deps.selectors || {}) };
  const chatUrlTemplate =
    typeof deps.chatUrlTemplate === "string" ? deps.chatUrlTemplate : BAND_CHAT_URL_TEMPLATE;

  const channelStates = new Map();
  const channelBandIds = new Map();
  const acceptAllChannels =
    Array.isArray(CONFIG.CHANNEL_IDS) && CONFIG.CHANNEL_IDS.includes("*");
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
      if (channelId === "*") continue;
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
    const browserURL = await resolveBrowserUrl(CONFIG.BROWSER_URL, dnsLookup);
    const nextBrowser = await puppeteer.connect({
      browserURL,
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
    if (typeof page.on === "function") {
      page.on("dialog", (dialog) => {
        dialog.dismiss().catch(() => {});
      });
    }
    await installRequestRules(page);

    cdp = await page.createCDPSession();
    await cdp.send("Network.enable");
    cdp.on("Network.webSocketFrameReceived", onWebSocketFrame);

    const session = sessionManager ? await sessionManager.load() : null;
    await applyCookies(context, page, session);

    const discoveredBandIds = new Set();
    const onHomeResponse = async (res) => {
      try {
        const u = new URL(res.url());
        if (u.hostname !== "band.us" && !u.hostname.endsWith(".band.us")) return;
        const ct = (res.headers && res.headers()["content-type"]) || "";
        if (!ct.includes("json")) return;
        if (!u.pathname.includes("band_list")) return;
        const text = await res.text();
        if (text.length > 2 * 1024 * 1024) return;
        for (const match of text.matchAll(BAND_NO_JSON_RE)) {
          discoveredBandIds.add(match[1]);
        }
      } catch {
        // Ignore unreadable responses.
      }
    };
    if (typeof page.on === "function") page.on("response", onHomeResponse);

    await page.goto(BAND_HOME_URL, {
      waitUntil: "domcontentloaded",
      timeout: CONFIG.PAGE_LOAD_TIMEOUT_MS,
    });

    if (await applyLocalStorage(page, session)) {
      await reloadPage();
    }

    if (isLoginUrl(page.url())) {
      if (typeof page.off === "function") page.off("response", onHomeResponse);
      for (const state of channelStates.values()) {
        state.loginRefused = true;
        setStatus(state, "re-auth-needed");
      }
      recordLoginFailure(null, "BAND showed the login page");
      logger.error("BAND session is not signed in — capture fresh cookies with dev-secrets.");
      return;
    }

    await discoverAndOpenChat(page, discoveredBandIds, onHomeResponse);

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
    if (channelStates.size > 0) {
      lastLoginFailure = null;
    }
    reconnectAttempt = 0;
    startTimers();
    if (session) logger.info("Saved BAND session restored.");
    logger.info(`BAND browser transport ready for ${channelStates.size} chat(s).`);
  }

  // BAND only opens its chat WebSocket on /band/<bandId>/chat/<channelId>, not on the home page.
  // Discover each configured channelId's numeric bandId from BAND's own chat-list responses, then
  // open the first configured chat so incoming frames start flowing immediately.
  async function discoverAndOpenChat(target, discoveredBandIds, onHomeResponse) {
    if (!target || closed || (!acceptAllChannels && channelStates.size === 0)) {
      if (typeof target.off === "function" && onHomeResponse) target.off("response", onHomeResponse);
      return;
    }

    // Wait for BAND's JS bundle to boot and return band_no JSON on the home page (no-op in mock tests).
    const isRealPage = typeof target.off === "function";
    if (isRealPage) {
      for (let i = 0; i < 40 && !closed && discoveredBandIds.size === 0; i += 1) {
        await delay(250);
      }
      if (onHomeResponse) target.off("response", onHomeResponse);
    }

    const bandIds = Array.from(discoveredBandIds).slice(0, 20);
    if (bandIds.length === 0) {
      try {
        const hrefs = await target.evaluate(() =>
          typeof document === "undefined"
            ? []
            : Array.from(document.querySelectorAll('a[href*="/band/"]')).map(
                (el) => el.getAttribute("href") || ""
              )
        );
        if (Array.isArray(hrefs)) {
          const seen = new Set();
          for (const href of hrefs) {
            const match = BAND_ID_HREF_RE.exec(String(href));
            if (match && !seen.has(match[1])) {
              seen.add(match[1]);
              bandIds.push(match[1]);
              if (bandIds.length >= 20) break;
            }
          }
        }
      } catch {
        return;
      }
    }

    if (bandIds.length === 0) {
      logger.warn("BAND discovery found 0 band(s) on the home page.");
      return;
    }

    const allMapped = () => {
      if (acceptAllChannels) return false;
      for (const cid of channelStates.keys()) {
        if (!channelBandIds.has(cid)) return false;
      }
      return true;
    };

    for (const bandId of bandIds) {
      if (closed || allMapped()) break;
      let sawChatApi = false;
      const seenPaths = new Set();
      const onResponse = async (res) => {
        try {
          const u = new URL(res.url());
          if (u.hostname !== "band.us" && !u.hostname.endsWith(".band.us")) return;
          const ct = (res.headers && res.headers()["content-type"]) || "";
          if (!ct.includes("json")) return;
          if (seenPaths.size < 20) seenPaths.add(u.pathname);
          const text = await res.text();
          if (text.length > 2 * 1024 * 1024) return;
          if (u.pathname.includes("chat_channels") || u.pathname.includes("chat_list")) {
            sawChatApi = true;
          }
          if (acceptAllChannels) {
            for (const match of text.matchAll(DISCOVERED_CHANNEL_ID_RE)) {
              const cid = match[1];
              if (!channelBandIds.has(cid)) {
                channelBandIds.set(cid, bandId);
                if (!channelStates.has(cid)) {
                  channelStates.set(cid, createChannelState(cid));
                }
              }
            }
          } else {
            for (const cid of channelStates.keys()) {
              if (!channelBandIds.has(cid) && text.includes(cid)) {
                channelBandIds.set(cid, bandId);
              }
            }
          }
        } catch {
          // Ignore unreadable responses.
        }
      };

      if (typeof target.on === "function") target.on("response", onResponse);
      try {
        await target.goto(`https://www.band.us/band/${encodeURIComponent(bandId)}/chat`, {
          waitUntil: "domcontentloaded",
          timeout: CONFIG.PAGE_LOAD_TIMEOUT_MS,
        });
        for (let i = 0; i < 60 && !closed && !allMapped() && !sawChatApi; i += 1) {
          await delay(250);
        }
        if (sawChatApi && !allMapped()) await delay(500);
        if (acceptAllChannels && channelStates.size === 0 && typeof target.evaluate === "function") {
          const domHrefs = await target
            .evaluate(() =>
              typeof document === "undefined"
                ? []
                : Array.from(document.querySelectorAll('a[href*="/chat/"]')).map(
                    (el) => el.getAttribute("href") || ""
                  )
            )
            .catch(() => []);
          if (Array.isArray(domHrefs)) {
            for (const href of domHrefs) {
              const m = /\/chat\/(C-?[A-Za-z0-9_-]{2,64})/.exec(String(href));
              if (m && !channelBandIds.has(m[1])) {
                channelBandIds.set(m[1], bandId);
                if (!channelStates.has(m[1])) {
                  channelStates.set(m[1], createChannelState(m[1]));
                }
              }
            }
          }
        }
        if (channelStates.size === 0) {
          logger.debug(
            `BAND chat page saw ${seenPaths.size} JSON path(s): ${Array.from(seenPaths).join(", ") || "(none)"}`
          );
        }
      } catch {
        // Skip unreachable Band and continue.
      } finally {
        if (typeof target.off === "function") target.off("response", onResponse);
      }
    }

    const firstChannelId = channelStates.keys().next().value;
    const firstBandId = firstChannelId ? channelBandIds.get(firstChannelId) : null;
    if (firstChannelId && firstBandId && !closed) {
      const chatUrl = buildChatUrl(chatUrlTemplate, firstChannelId, firstBandId);
      await target.goto(chatUrl, {
        waitUntil: "domcontentloaded",
        timeout: CONFIG.PAGE_LOAD_TIMEOUT_MS,
      });
      logger.info(`Opened BAND chat listener for ${channelBandIds.size}/${channelStates.size} chat(s).`);
    } else if (!closed) {
      logger.warn(
        `BAND discovery found ${bandIds.length} band(s) but 0 chat(s).`
      );
    }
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
      if (acceptAllChannels && SAFE_CHANNEL_ID_RE.test(decoded.channelId)) {
        const dynamicState = createChannelState(decoded.channelId);
        dynamicState.status = "connected";
        channelStates.set(decoded.channelId, dynamicState);
      } else {
        logger.debug("[CHAT] ignored a chat that is not in CHANNEL_IDS");
        return;
      }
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
      const targetUrl = buildChatUrl(
        chatUrlTemplate,
        item.channelId,
        channelBandIds.get(item.channelId) || null
      );
      const currentUrl = typeof page.url === "function" ? page.url().split("?")[0] : "";
      if (currentUrl !== targetUrl) {
        await page.goto(targetUrl, {
          waitUntil: "domcontentloaded",
          timeout: CONFIG.PAGE_LOAD_TIMEOUT_MS,
        });
      }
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
      if (lines[i].length > 0) {
        if (typeof target.keyboard.sendCharacter === "function") {
          await target.keyboard.sendCharacter(lines[i]);
        } else {
          await target.keyboard.type(lines[i]);
        }
      }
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
  resolveBrowserUrl,
  createPuppeteerClient,
};
