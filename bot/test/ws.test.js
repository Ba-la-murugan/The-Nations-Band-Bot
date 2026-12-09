const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const protocol = require("../src/ws/protocol");
const { createConnection, HEADERS } = require("../src/ws/connection");

function createFakeLogger() {
  const entries = [];
  return {
    entries,
    debug: (...args) => entries.push(["debug", args.join(" ")]),
    info: (...args) => entries.push(["info", args.join(" ")]),
    warn: (...args) => entries.push(["warn", args.join(" ")]),
    error: (...args) => entries.push(["error", args.join(" ")]),
  };
}

function makeFakeWebSocketClass(instances) {
  return class FakeWebSocket extends EventEmitter {
    static OPEN = 1;
    static CLOSED = 3;

    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.readyState = FakeWebSocket.OPEN;
      this.sent = [];
      instances.push(this);
    }

    send(data) {
      this.sent.push(JSON.parse(data));
    }

    close() {
      this.readyState = FakeWebSocket.CLOSED;
      this.emit("close");
    }
  };
}

function makeFakeConfig(overrides = {}) {
  return {
    WS_URL: "wss://chat.example.invalid/ws",
    CHANNEL_IDS: ["C-test1"],
    BOT_USER_NO: 999999,
    AUTH_TOKEN: "secret-test-token",
    HEARTBEAT_INTERVAL: 30000,
    RECONNECT_BASE_DELAY: 1000,
    RECONNECT_MAX_DELAY: 10000,
    COOLDOWN_MS: 5000,
    MAX_SENDS_PER_MIN: 10,
    MIN_SEND_INTERVAL: 1500,
    ...overrides,
  };
}

function createFakeTimers() {
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    timeouts,
    intervals,
    setTimeout(fn, delay) {
      const id = nextId++;
      timeouts.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    setInterval(fn, delay) {
      const id = nextId++;
      intervals.set(id, { fn, delay });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    runTimeout(id) {
      const entry = timeouts.get(id);
      if (entry) {
        timeouts.delete(id);
        entry.fn();
      }
    },
    runAllTimeouts() {
      const entries = Array.from(timeouts.entries());
      for (const [id, entry] of entries) {
        if (timeouts.has(id)) {
          timeouts.delete(id);
          entry.fn();
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// protocol.decode tests
// ---------------------------------------------------------------------------
test("protocol.decode ignores silent keepalive/ack frames", () => {
  const logger = createFakeLogger();
  for (const cmd of [0, "0", "100000", 19002]) {
    assert.deepEqual(protocol.decode(JSON.stringify({ cmd }), logger), { type: "ignore" });
  }
});

test("protocol.decode extracts sid on cmd 10100 and rejects invalid/missing sid", () => {
  const logger = createFakeLogger();
  assert.deepEqual(
    protocol.decode(JSON.stringify({ cmd: 10100, bdy: { sid: "sess-123" } }), logger),
    { type: "auth", sid: "sess-123" }
  );
  assert.deepEqual(
    protocol.decode(JSON.stringify({ cmd: 10100, bdy: {} }), logger),
    { type: "auth", sid: undefined }
  );
  assert.deepEqual(
    protocol.decode(JSON.stringify({ cmd: 10100, bdy: { sid: "" } }), logger),
    { type: "auth", sid: undefined }
  );
  assert.deepEqual(
    protocol.decode(JSON.stringify({ cmd: 10100, bdy: { sid: "x".repeat(4097) } }), logger),
    { type: "auth", sid: undefined }
  );
});

test("protocol.decode parses current (93001) and legacy (band/29001) chat frames", () => {
  const logger = createFakeLogger();

  const current = protocol.decode(
    JSON.stringify({
      cmd: 93001,
      bdy: {
        ct: "C-abc12",
        uno: 424242,
        msg: "!cwlclans",
        msgTid: 123456789,
        extras: JSON.stringify({ mention: "<band:mention uno=1/>" }),
      },
    }),
    logger
  );
  assert.deepEqual(current, {
    type: "chat",
    channelId: "C-abc12",
    text: "!cwlclans",
    userNo: 424242,
    msgTid: 123456789,
    mentionMarkup: "<band:mention uno=1/>",
    mentionUserNos: [1],
  });

  const legacy = protocol.decode(
    JSON.stringify({
      cmd: "band",
      cid: "C-legacy",
      bdy: { cmd: 29001, uno: "77", msg: "!ping", msgTid: 99, extras: "{bad" },
    }),
    logger
  );
  assert.deepEqual(legacy, {
    type: "chat",
    channelId: "C-legacy",
    text: "!ping",
    userNo: 77,
    msgTid: 99,
    mentionMarkup: null,
    mentionUserNos: [],
  });
});

test("protocol.decode rejects oversized (>64KB) frames, >10000 char text, and malformed frames", () => {
  const logger = createFakeLogger();

  // Over 64 KB buffer & string
  const bigBuf = Buffer.alloc(protocol.MAX_FRAME_BYTES + 1, 0x61);
  assert.deepEqual(protocol.decode(bigBuf, logger), { type: "other" });
  const bigStr = JSON.stringify({ cmd: 93001, bdy: { ct: "C-1", uno: 1, msg: "a".repeat(65536) } });
  assert.deepEqual(protocol.decode(bigStr, logger), { type: "other" });

  // Over 10,000 char text inside < 64 KB JSON
  const longMsg = JSON.stringify({
    cmd: 93001,
    bdy: { ct: "C-1", uno: 1, msg: "a".repeat(protocol.MAX_CHAT_TEXT_LENGTH + 1) },
  });
  assert.deepEqual(protocol.decode(longMsg, logger), { type: "other" });

  // Invalid userNo, control chars in channelId, non-object JSON, null/invalid JSON
  for (const raw of [
    null,
    undefined,
    "{not-json",
    "[1,2,3]",
    JSON.stringify({ cmd: 93001, bdy: { ct: "C-1\n", uno: 1, msg: "hi" } }),
    JSON.stringify({ cmd: 93001, bdy: { ct: "C-1", uno: 0, msg: "hi" } }),
    JSON.stringify({ cmd: 93001, bdy: { ct: "C-1", uno: -5, msg: "hi" } }),
    JSON.stringify({ cmd: 93001, bdy: { ct: "C-1", uno: 1.5, msg: "hi" } }),
    JSON.stringify({ cmd: 93001, bdy: { ct: "C-1", uno: true, msg: "hi" } }),
    JSON.stringify({ cmd: 93001, bdy: { ct: "C-1", uno: 1, msg: "" } }),
  ]) {
    assert.deepEqual(protocol.decode(raw, logger), { type: "other" });
  }
});

test("protocol.decode strips control characters when logging unknown cmd", () => {
  const logger = createFakeLogger();
  protocol.decode(JSON.stringify({ cmd: "9999\nFAKE" }), logger);
  assert.equal(logger.entries.length, 1);
  assert.equal(logger.entries[0][1], "[OTHER] cmd:9999FAKE");
});

test("protocol encoders preserve exact BAND login, subscribe, and chat payload shapes", () => {
  const auth = protocol.encodeAuthHandshake("C-test1", 12345, "tok-abc");
  assert.equal(auth.ver, "3");
  assert.equal(auth.cmd, 100);
  assert.equal(auth.svcid, "band");
  assert.equal(auth.cid, "C-test1");
  assert.equal(auth.sid, null);
  assert.equal(auth.tid, 1);
  assert.equal(auth.bdy.uno, 12345);
  assert.equal(auth.bdy.devType, 2001);
  assert.deepEqual(JSON.parse(auth.bdy.accTkn), { authTokenValue: "tok-abc" });
  assert.equal(auth.bdy.timezone, "Asia/Calcutta");

  const sub = protocol.encodeSubscribe("sid-1", 3, 2, "C-test1");
  assert.deepEqual(sub, { ver: "3", cmd: 9002, sid: "sid-1", bdy: { type: 3 }, tid: 2, cid: "C-test1" });

  const chat = protocol.encodeChatMessage("C-test1", "Pong!", "sid-1", 4, 555666777);
  assert.equal(chat.cmd, 3001);
  assert.equal(chat.bdy.msg, "Pong!");
  assert.equal(chat.bdy.msgTid, 555666777);
  assert.equal(chat.bdy.mentionUserNoList, null);
  assert.deepEqual(JSON.parse(chat.bdy.extras), { language: "en" });
});

// ---------------------------------------------------------------------------
// connection.js lifecycle, auth refusal, rate limiting, and async safety tests
// ---------------------------------------------------------------------------
test("connection authenticates with browser headers, subscribes, and dispatches matching chat", async () => {
  const sockets = [];
  const logger = createFakeLogger();
  const timers = createFakeTimers();
  let clock = 1000;

  const conn = createConnection({
    WebSocket: makeFakeWebSocketClass(sockets),
    config: makeFakeConfig(),
    logger,
    protocol,
    now: () => clock,
    random: () => 0.5,
    ...timers,
  });

  const received = [];
  conn.onChat(async (msg) => {
    received.push(msg);
  });

  conn.connect();
  assert.equal(sockets.length, 1);
  assert.deepEqual(sockets[0].options.headers, HEADERS);

  sockets[0].emit("open");
  assert.equal(sockets[0].sent.length, 1);
  assert.equal(sockets[0].sent[0].cmd, 100);

  // Auth reply with sid -> connected + 2 subscribe frames
  clock = 2000;
  sockets[0].emit("message", JSON.stringify({ cmd: 10100, bdy: { sid: "sid-ok" } }));
  assert.equal(conn.getStatus(), "connected");
  assert.equal(sockets[0].sent.length, 3);
  assert.equal(sockets[0].sent[1].cmd, 9002);
  assert.equal(sockets[0].sent[1].bdy.type, 1);
  assert.equal(sockets[0].sent[2].cmd, 9002);
  assert.equal(sockets[0].sent[2].bdy.type, 3);

  // Mismatched channel ignored
  sockets[0].emit(
    "message",
    JSON.stringify({ cmd: 93001, bdy: { ct: "C-other", uno: 55, msg: "!ping", msgTid: 1 } })
  );
  // Matching channel delivered
  sockets[0].emit(
    "message",
    JSON.stringify({ cmd: 93001, bdy: { ct: "C-test1", uno: 55, msg: "!ping", msgTid: 2 } })
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(received.length, 1);
  assert.equal(received[0].text, "!ping");
  assert.equal(conn.getLastIncomingAt(), 2000);

  // Heartbeat sends cmd 0
  const hb = Array.from(timers.intervals.values())[0];
  hb.fn();
  assert.deepEqual(sockets[0].sent[3], { ver: "2", cmd: 0 });

  conn.close();
});

test("connection records refused login and stops after 3 fast fails without leaking AUTH_TOKEN", () => {
  const sockets = [];
  const logger = createFakeLogger();
  const timers = createFakeTimers();
  let clock = 1000;

  const conn = createConnection({
    WebSocket: makeFakeWebSocketClass(sockets),
    config: makeFakeConfig({ AUTH_TOKEN: "super-secret-token-value" }),
    logger,
    protocol,
    now: () => clock,
    random: () => 0,
    ...timers,
  });

  conn.connect();

  // Attempt 1: auth reply without sid + quick close
  sockets[0].emit("open");
  clock += 500;
  sockets[0].emit("message", JSON.stringify({ cmd: 10100, bdy: {} }));
  assert.equal(conn.getChannelStates()[0].loginRefused, true);
  assert.ok(conn.getLastLoginFailure());
  sockets[0].close();
  assert.equal(conn.getStatus(), "disconnected");

  // Attempt 2: quick close
  clock += 1000;
  timers.runAllTimeouts();
  assert.equal(sockets.length, 2);
  sockets[1].emit("open");
  clock += 500;
  sockets[1].close();
  assert.equal(conn.getStatus(), "disconnected");

  // Attempt 3: quick close -> re-auth-needed, no further reconnect scheduled
  clock += 2000;
  timers.runAllTimeouts();
  assert.equal(sockets.length, 3);
  sockets[2].emit("open");
  clock += 500;
  sockets[2].close();

  assert.equal(conn.getStatus(), "re-auth-needed");
  assert.equal(timers.timeouts.size, 0);
  for (const [, line] of logger.entries) {
    assert.equal(line.includes("super-secret-token-value"), false);
  }

  conn.close();
});

test("connection enforces cooldown, per-channel cap, send spacing, and echo detection", () => {
  const sockets = [];
  const logger = createFakeLogger();
  const timers = createFakeTimers();
  let clock = 10000;

  const conn = createConnection({
    WebSocket: makeFakeWebSocketClass(sockets),
    config: makeFakeConfig({ COOLDOWN_MS: 5000, MAX_SENDS_PER_MIN: 2, MIN_SEND_INTERVAL: 1500 }),
    logger,
    protocol,
    now: () => clock,
    random: () => 0.1,
    ...timers,
  });

  conn.connect();
  sockets[0].emit("open");
  sockets[0].emit("message", JSON.stringify({ cmd: 10100, bdy: { sid: "sid-1" } }));

  // First send queued and drained immediately (lastSendAt was 0)
  conn.send("C-test1", "First reply", { userNo: 10, command: "ping" });
  // Duplicate within 5s cooldown for same user+command is dropped
  conn.send("C-test1", "Cooldown dropped", { userNo: 10, command: "ping" });
  // Different command for same user passes, hits rolling cap=2
  conn.send("C-test1", "Second reply", { userNo: 10, command: "help" });
  // 3rd send within 60s exceeds MAX_SENDS_PER_MIN=2
  conn.send("C-test1", "Cap dropped", { userNo: 11, command: "ping" });

  // Drain first
  timers.runAllTimeouts();
  clock += 1500;
  // Drain second
  timers.runAllTimeouts();

  const chatFrames = sockets[0].sent.filter((f) => f.cmd === 3001);
  assert.equal(chatFrames.length, 2);
  assert.equal(chatFrames[0].bdy.msg, "First reply");
  assert.equal(chatFrames[1].bdy.msg, "Second reply");

  // Echo detection consumes msgTid once
  const msgTid = chatFrames[0].bdy.msgTid;
  assert.equal(conn.hasSentMsgTid(msgTid), true);
  assert.equal(conn.hasSentMsgTid(msgTid), false);

  conn.close();
});

test("connection catches async errors thrown by chatHandler without crashing", async () => {
  const sockets = [];
  const logger = createFakeLogger();
  const timers = createFakeTimers();

  const conn = createConnection({
    WebSocket: makeFakeWebSocketClass(sockets),
    config: makeFakeConfig(),
    logger,
    protocol,
    now: () => 1000,
    ...timers,
  });

  conn.onChat(async () => {
    throw new Error("handler boom");
  });

  conn.connect();
  sockets[0].emit("open");
  sockets[0].emit("message", JSON.stringify({ cmd: 10100, bdy: { sid: "sid-1" } }));
  sockets[0].emit(
    "message",
    JSON.stringify({ cmd: 93001, bdy: { ct: "C-test1", uno: 55, msg: "!ping", msgTid: 9 } })
  );

  await new Promise((r) => setImmediate(r));
  assert.ok(logger.entries.some(([level, msg]) => level === "error" && msg.includes("handler boom")));
  conn.close();
});

test("protocol.decode rejects non-digit uno strings", () => {
  const logger = createFakeLogger();
  for (const badUno of ["0x3e9", "1e3", " 123", "-5"]) {
    const decoded = protocol.decode(
      JSON.stringify({ cmd: 93001, bdy: { ct: "C-test1", uno: badUno, msg: "!ping", msgTid: 1 } }),
      logger
    );
    assert.deepEqual(decoded, { type: "other" });
  }
});

test("connection sets maxPayload, handles socket send throws, stops heartbeat without sid, and prioritizes alerts", () => {
  const sockets = [];
  const logger = createFakeLogger();
  const timers = createFakeTimers();
  const clock = 10000;

  const conn = createConnection({
    WebSocket: makeFakeWebSocketClass(sockets),
    config: makeFakeConfig({ MAX_SENDS_PER_MIN: 1, COOLDOWN_MS: 5000, MIN_SEND_INTERVAL: 0 }),
    logger,
    protocol,
    now: () => clock,
    random: () => 0,
    ...timers,
  });

  conn.connect();
  assert.equal(sockets[0].options.maxPayload, protocol.MAX_FRAME_BYTES);

  // Sync send failure on open handshake and heartbeat logs warnings without crashing.
  const origSend = sockets[0].send.bind(sockets[0]);
  sockets[0].send = () => {
    throw new Error("socket write failed");
  };
  sockets[0].emit("open");
  assert.equal(timers.intervals.size, 1);
  for (const interval of timers.intervals.values()) {
    interval.fn();
  }
  assert.ok(logger.entries.some(([level, msg]) => level === "warn" && msg.includes("auth frame")));
  assert.ok(logger.entries.some(([level, msg]) => level === "warn" && msg.includes("heartbeat frame")));

  // Receiving 10100 without sid stops heartbeat timer.
  sockets[0].send = origSend;
  sockets[0].emit("message", JSON.stringify({ cmd: 10100, bdy: {} }));
  assert.equal(timers.intervals.size, 0);

  // Establish session, saturate MAX_SENDS_PER_MIN=1, verify priority alert still sends.
  sockets[0].emit("message", JSON.stringify({ cmd: 10100, bdy: { sid: "sid-ok" } }));
  assert.equal(conn.send("C-test1", "Normal 1", { userNo: 10, command: "ping" }), true);
  assert.equal(conn.send("C-test1", "Dropped normal", { userNo: 11, command: "ping" }), false);
  assert.equal(conn.send("C-test1", "Priority alert!", { priority: "alert" }), true);

  // Simulate throw during queued transmit drain without crashing process.
  timers.runAllTimeouts();
  sockets[0].send = () => {
    throw new Error("drain write boom");
  };
  timers.runAllTimeouts();
  assert.ok(logger.entries.some(([level, msg]) => level === "warn" && msg.includes("chat frame")));

  conn.close();
});
