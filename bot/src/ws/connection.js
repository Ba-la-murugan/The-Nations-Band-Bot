// Owns one WebSocket connection per configured channel: connect, heartbeat,
// reconnect with backoff, re-auth detection, and the outgoing rate limiter.

// Exact browser headers the old bot used for the handshake. Do not change.
const HEADERS = {
  Origin: "https://www.band.us",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
};

const MAX_COOLDOWN_ENTRIES = 500;

function createConnection(deps = {}) {
  const WebSocket = deps.WebSocket || require("ws");
  const CONFIG = deps.config || require("../config");
  const logger = deps.logger || require("../logger");
  const protocol = deps.protocol || require("./protocol");
  const nowFn = deps.now || Date.now;
  const randomFn = deps.random || Math.random;
  const setTimer = deps.setTimeout || setTimeout;
  const clearTimer = deps.clearTimeout || clearTimeout;
  const setPeriodic = deps.setInterval || setInterval;
  const clearPeriodic = deps.clearInterval || clearInterval;

  // channelId -> isolated socket/session/lifecycle state.
  const connections = new Map();

  // Our own sent message ids and send times, so we can ignore the echoes BAND
  // sends back and expire entries without treating the opaque id as a clock.
  const sentMsgTids = new Map();

  // Rate limiter state.
  const sendQueue = [];
  let lastSendAt = 0;
  let drainTimer = null;
  const channelSends = new Map(); // channelId -> [timestamps within the last minute]
  const cooldowns = new Map(); // "userNo:command" -> last reply timestamp
  let lastLoginFailure = null; // { at, channelId, reason } (never contains secrets)
  let closed = false;

  // Handler for decoded chat messages (set by the app in index.js).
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
    lastLoginFailure = {
      at: nowFn(),
      channelId,
      reason,
    };
  }

  // ============================================================
  // WEBSOCKET LIFECYCLE
  // ============================================================
  function connect() {
    if (connections.size > 0) {
      logger.warn("Channel connections have already been started.");
      return;
    }

    closed = false;
    for (const channelId of CONFIG.CHANNEL_IDS) {
      connections.set(channelId, createChannelState(channelId));
    }

    logger.info(`Starting ${connections.size} channel connections...`);
    for (const state of connections.values()) connectChannel(state);
  }

  function createChannelState(channelId) {
    return {
      channelId,
      ws: null,
      tid: 1,
      heartbeatTimer: null,
      currentSid: null,
      status: "disconnected",
      statusSince: nowFn(),
      loginRefused: false,
      openedAt: 0,
      didOpen: false,
      lastIncomingAt: 0,
      fastFails: 0,
      reconnectAttempt: 0,
      reconnectTimer: null,
    };
  }

  function connectChannel(state) {
    if (closed) return;
    clearTimer(state.reconnectTimer);
    state.reconnectTimer = null;
    state.didOpen = false;
    setStatus(state, "disconnected");

    const socket = new WebSocket(CONFIG.WS_URL, {
      headers: HEADERS,
      maxPayload: protocol.MAX_FRAME_BYTES,
    });
    state.ws = socket;

    socket.on("open", () => {
      if (closed || state.ws !== socket) return;
      state.openedAt = nowFn();
      state.didOpen = true;
      state.reconnectAttempt = 0;
      authenticate(state, socket);
      startHeartbeat(state, socket);
    });

    socket.on("message", (raw) => {
      if (closed || state.ws !== socket) return;
      state.lastIncomingAt = nowFn();
      const decoded = protocol.decode(raw, logger);

      if (decoded.type === "auth") {
        if (!decoded.sid) {
          state.loginRefused = true;
          stopHeartbeat(state);
          recordLoginFailure(state.channelId, "auth reply carried no session id");
          logger.error(
            `Auth reply for channel ${state.channelId} carried no sid — check AUTH_TOKEN and BOT_USER_NO in the env`
          );
          return;
        }
        state.currentSid = decoded.sid;
        state.loginRefused = false;
        setStatus(state, "connected");
        logger.info(`Channel ${state.channelId} connected`);
        subscribe(state, socket);
        return;
      }

      if (decoded.type === "chat") {
        // Bind an incoming channel to the socket that authenticated for it.
        if (decoded.channelId !== state.channelId) {
          logger.warn(`[CHAT] ignored channel mismatch on ${state.channelId}`);
          return;
        }

        Promise.resolve()
          .then(() => chatHandler(decoded))
          .catch((e) => {
            const message = e && e.message ? e.message : String(e);
            logger.error(`Error handling chat message for ${state.channelId}:`, message);
          });
      }
    });

    socket.on("close", () => {
      if (state.ws !== socket) return;
      state.ws = null;
      state.currentSid = null;
      stopHeartbeat(state);

      if (closed) {
        setStatus(state, "disconnected");
        return;
      }

      const lasted = state.didOpen ? nowFn() - state.openedAt : 0;
      if (lasted < 15000) state.fastFails++;
      else state.fastFails = 0;

      if (state.fastFails >= 3) {
        state.loginRefused = true;
        setStatus(state, "re-auth-needed");
        recordLoginFailure(state.channelId, "handshake failed repeatedly");
        logger.error(
          `Channel ${state.channelId} handshake keeps failing — capture a fresh AUTH_TOKEN and check BOT_USER_NO`
        );
        return;
      }

      setStatus(state, "disconnected");
      if (lasted < 15000) {
        logger.warn(`Channel ${state.channelId} failed to connect, retrying...`);
      } else {
        logger.warn(`Channel ${state.channelId} disconnected, retrying...`);
      }
      scheduleReconnect(state);
    });

    socket.on("error", (err) => {
      const message = err && err.message ? err.message : "unknown socket error";
      logger.error(`WebSocket error for channel ${state.channelId}:`, message);
      // A "close" event follows and handles this channel's reconnect.
    });
  }

  function safeSocketSend(state, socket, payload, context) {
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      const message = err && err.message ? err.message : "unknown send error";
      logger.warn(`Failed to send ${context} frame for channel ${state.channelId}: ${message}`);
      return false;
    }
  }

  // ============================================================
  // AUTH HANDSHAKE
  // ============================================================
  // Must be the first thing we send after "open" — BAND closes an unidentified
  // socket after ~10s. The server replies with cmd 10100 carrying the sid.
  function authenticate(state, socket) {
    state.currentSid = null;
    // The handshake always uses tid 1. Reset here so every fresh socket then
    // uses 2 and 3 for subscriptions and starts chat messages at 4.
    state.tid = 1;
    const payload = protocol.encodeAuthHandshake(
      state.channelId,
      CONFIG.BOT_USER_NO,
      CONFIG.AUTH_TOKEN
    );
    if (safeSocketSend(state, socket, payload, "auth")) {
      logger.info(`Sent auth handshake for channel ${state.channelId}, waiting for session...`);
    }
  }

  // Ask BAND to start pushing chat events. Without this the socket stays open
  // and silent. Sent as a pair right after the 10100 auth reply, continuing
  // the tid sequence the handshake started at 1.
  function subscribe(state, socket) {
    safeSocketSend(
      state,
      socket,
      protocol.encodeSubscribe(state.currentSid, 1, ++state.tid, state.channelId),
      "subscribe"
    );
    safeSocketSend(
      state,
      socket,
      protocol.encodeSubscribe(state.currentSid, 3, ++state.tid, state.channelId),
      "subscribe"
    );
  }

  // Exponential backoff with jitter: min(base * 2^attempt, max) + random(0..1000).
  function scheduleReconnect(state) {
    if (closed) return;
    const base = CONFIG.RECONNECT_BASE_DELAY;
    const max = CONFIG.RECONNECT_MAX_DELAY;
    const delay =
      Math.min(base * Math.pow(2, state.reconnectAttempt), max) +
      Math.floor(randomFn() * 1000);
    state.reconnectAttempt++;
    logger.info(
      `Reconnecting channel ${state.channelId} in ${Math.round(delay / 1000)}s...`
    );
    clearTimer(state.reconnectTimer);
    state.reconnectTimer = setTimer(() => connectChannel(state), delay);
  }

  // ============================================================
  // HEARTBEAT (keeps the WebSocket alive)
  // ============================================================
  function startHeartbeat(state, socket) {
    stopHeartbeat(state);
    state.heartbeatTimer = setPeriodic(() => {
      const openState = WebSocket.OPEN !== undefined ? WebSocket.OPEN : 1;
      if (state.ws === socket && socket.readyState === openState) {
        safeSocketSend(state, socket, { ver: "2", cmd: 0 }, "heartbeat");
      }
    }, CONFIG.HEARTBEAT_INTERVAL);
  }

  function stopHeartbeat(state) {
    if (state.heartbeatTimer) {
      clearPeriodic(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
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

  // Public send: decides whether to accept the reply, then queues it.
  // Returns true if accepted/queued, false if dropped.
  function send(channelId, text, meta = {}) {
    if (closed || typeof text !== "string" || text.length === 0) return false;

    const { userNo, command, priority, cooldownChecked } = meta;

    // Per-user per-command cooldown: drop repeats within COOLDOWN_MS.
    if (!cooldownChecked && !consumeCooldown(userNo, command)) {
      return false;
    }

    // Per-channel cap: at most MAX_SENDS_PER_MIN in any rolling minute (alerts are exempt).
    if (priority !== "alert" && !allowChannelSend(channelId)) {
      logger.debug(`[RATELIMIT] channel ${channelId} over cap — dropped a reply`);
      return false;
    }

    sendQueue.push({
      channelId,
      text,
      mention: meta.mention,
      mentionUserNoList: meta.mentionUserNoList,
    });
    drain();
    return true;
  }

  // Count sends per channel over the last 60s; allow or reject this one.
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

  // Drain the queue, leaving at least MIN_SEND_INTERVAL between real sends.
  function drain() {
    if (closed || drainTimer || sendQueue.length === 0) return;

    const now = nowFn();
    const wait = Math.max(0, CONFIG.MIN_SEND_INTERVAL - (now - lastSendAt));

    drainTimer = setTimer(() => {
      drainTimer = null;
      if (closed) return;
      const item = sendQueue.shift();
      if (item) {
        transmit(item.channelId, item.text, {
          mention: item.mention,
          mentionUserNoList: item.mentionUserNoList,
        });
        lastSendAt = nowFn();
      }
      if (sendQueue.length > 0) drain();
    }, wait);
  }

  // Actually put one message on the wire.
  function transmit(channelId, text, options = {}) {
    const state = connections.get(channelId);
    const openState = WebSocket.OPEN !== undefined ? WebSocket.OPEN : 1;
    if (!state || !state.ws || state.ws.readyState !== openState) {
      logger.warn(`Cannot send to ${channelId} — channel WebSocket not connected`);
      return;
    }
    if (!state.currentSid) {
      logger.warn(`Cannot send to ${channelId} — handshake has not returned a session yet`);
      return;
    }

    const msgTid = Math.floor(100000000 + randomFn() * 900000000);
    const now = nowFn();
    sentMsgTids.set(msgTid, now);

    // Forget sent ids older than 60s so the map cannot grow forever.
    const cutoff = now - 60000;
    for (const [sentMsgTid, sentAt] of sentMsgTids) {
      if (sentAt < cutoff) sentMsgTids.delete(sentMsgTid);
    }

    const payload = protocol.encodeChatMessage(
      channelId,
      text,
      state.currentSid,
      ++state.tid,
      msgTid,
      options
    );
    if (safeSocketSend(state, state.ws, payload, "chat")) {
      logger.info(`[SENT] reply sent to ${channelId} (${text.length} chars)`);
    } else {
      sentMsgTids.delete(msgTid);
    }
  }

  // True if this msgTid is one of ours (an echo of a message we sent).
  // Consumes the id on a match, mirroring the old bot.
  function hasSentMsgTid(msgTid) {
    if (sentMsgTids.has(msgTid)) {
      sentMsgTids.delete(msgTid);
      return true;
    }
    return false;
  }

  function close() {
    closed = true;
    if (drainTimer) {
      clearTimer(drainTimer);
      drainTimer = null;
    }
    sendQueue.length = 0;
    for (const state of connections.values()) {
      clearTimer(state.reconnectTimer);
      state.reconnectTimer = null;
      stopHeartbeat(state);
      if (state.ws && typeof state.ws.close === "function") {
        try {
          state.ws.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }
      state.ws = null;
      state.currentSid = null;
      setStatus(state, "disconnected");
    }
  }

  // ============================================================
  // STATUS ACCESSORS
  // ============================================================
  function getStatus() {
    const states = Array.from(connections.values());
    if (states.some((state) => state.status === "re-auth-needed")) {
      return "re-auth-needed";
    }
    if (states.length > 0 && states.every((state) => state.status === "connected")) {
      return "connected";
    }
    return "disconnected";
  }

  function getChannelStates() {
    return Array.from(connections.values()).map((state) => ({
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
    let latest = 0;
    for (const state of connections.values()) {
      if (state.lastIncomingAt > latest) latest = state.lastIncomingAt;
    }
    return latest;
  }

  return {
    HEADERS,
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
  };
}

module.exports = { HEADERS, createConnection };
