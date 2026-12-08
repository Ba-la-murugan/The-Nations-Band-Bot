const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { TEN_MINUTES_MS, formatIst, formatDuration, createHealth } = require("../src/health");
const { createApp } = require("../src/index");
const { loadCommandsFile, validateEnv } = require("../src/config");

function mockRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: undefined,
    writeHead(code, headers) {
      res.statusCode = code;
      res.headers = headers;
    },
    end(chunk) {
      res.body = chunk;
    },
  };
  return res;
}

test("formatIst renders UTC+05:30 timestamp and formatDuration renders readable spans", () => {
  const utc = Date.UTC(2026, 11, 2, 0, 0, 0);
  assert.equal(formatIst(utc), "2026-12-02 05:30:00 IST");
  assert.equal(formatIst(0), "never");
  assert.equal(formatDuration(90061000), "1d 1h 1m 1s");
  assert.equal(formatDuration(45000), "45s");
});

test("/live, /, 405, and 404 HTTP behaviors match SPECS S14", () => {
  const health = createHealth({ startedAt: 1000, now: () => 2000 });

  for (const url of ["/", "/live"]) {
    const res = mockRes();
    health.handleHttpRequest({ method: "GET", url }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "ok");

    const headRes = mockRes();
    health.handleHttpRequest({ method: "HEAD", url }, headRes);
    assert.equal(headRes.statusCode, 200);
    assert.equal(headRes.body, undefined);
  }

  const postRes = mockRes();
  health.handleHttpRequest({ method: "POST", url: "/health" }, postRes);
  assert.equal(postRes.statusCode, 405);
  assert.equal(postRes.headers.Allow, "GET, HEAD");

  const notFoundRes = mockRes();
  health.handleHttpRequest({ method: "GET", url: "/unknown" }, notFoundRes);
  assert.equal(notFoundRes.statusCode, 404);
});

test("/health reports ok in first 10 minutes unless login refused, then enforces 10-minute thresholds", () => {
  let clock = 0;
  let channels = [{ channelId: "C-secret123", status: "disconnected", since: 0, loginRefused: false }];
  let dbState = { configured: true, ok: false, problemSince: 0 };

  const health = createHealth({
    startedAt: 0,
    now: () => clock,
    getChannelStates: () => channels,
    getLastIncomingAt: () => 60000,
    getDatabaseState: () => dbState,
  });

  // Within first 10 minutes: transient disconnect / DB issue still returns 200 ok
  clock = TEN_MINUTES_MS - 1000;
  let res = mockRes();
  health.handleHttpRequest({ method: "GET", url: "/health" }, res);
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.startsWith("status: ok\nuptime: "));
  assert.equal(res.body.includes("C-secret123"), false);

  // Within first 10 minutes, a refused login immediately triggers 503 problem
  channels = [{ channelId: "C-secret123", status: "disconnected", since: 0, loginRefused: true }];
  res = mockRes();
  health.handleHttpRequest({ method: "GET", url: "/health" }, res);
  assert.equal(res.statusCode, 503);
  assert.ok(res.body.startsWith("status: problem\n"));
  assert.equal(res.body.includes("C-secret123"), false);

  // Past 10 minutes: connected + ok DB -> 200 ok
  clock = TEN_MINUTES_MS + 1000;
  channels = [{ channelId: "C-secret123", status: "connected", since: 1000, loginRefused: false }];
  dbState = { configured: true, ok: true, problemSince: 0 };
  res = mockRes();
  health.handleHttpRequest({ method: "GET", url: "/health" }, res);
  assert.equal(res.statusCode, 200);

  // Past 10 minutes: disconnected >= 10 minutes -> 503 problem
  channels = [{ channelId: "C-secret123", status: "disconnected", since: 1000, loginRefused: false }];
  res = mockRes();
  health.handleHttpRequest({ method: "GET", url: "/health" }, res);
  assert.equal(res.statusCode, 503);

  // Past 10 minutes: connected, but DB problem >= 10 minutes -> 503 problem
  channels = [{ channelId: "C-secret123", status: "connected", since: 1000, loginRefused: false }];
  dbState = { configured: true, ok: false, problemSince: 500 };
  res = mockRes();
  health.handleHttpRequest({ method: "GET", url: "/health" }, res);
  assert.equal(res.statusCode, 503);
});

test("formatStatusText renders chat states, login failure, Phase 1 placeholders, and IST times", () => {
  const baseTime = Date.UTC(2026, 11, 2, 6, 0, 0);
  const health = createHealth({
    startedAt: baseTime,
    now: () => baseTime + 125000,
    getChannelStates: () => [
      { channelId: "C-chat1", status: "connected", since: baseTime, loginRefused: false },
      { channelId: "C-chat2", status: "re-auth-needed", since: baseTime + 60000, loginRefused: true },
    ],
    getLastLoginFailure: () => ({ at: baseTime + 60000, channelId: "C-chat2", reason: "handshake failed" }),
  });

  const output = health.formatStatusText();
  assert.ok(output.includes("Chat C-chat1: connected (since 2026-12-02 11:30:00 IST)"));
  assert.ok(output.includes("Chat C-chat2: needs a new token (since 2026-12-02 11:31:00 IST)"));
  assert.ok(output.includes("Uptime: 2m 5s"));
  assert.ok(output.includes("Last login failure: handshake failed (2026-12-02 11:31:00 IST)"));
  assert.ok(output.includes("Database: not set up"));
  assert.ok(output.includes("Game data: not set up"));
});

test("createApp wires router, health server, and !status command end-to-end", async () => {
  class FakeSocket extends EventEmitter {
    static OPEN = 1;
    constructor() {
      super();
      this.readyState = 1;
      this.sent = [];
    }
    send(d) {
      this.sent.push(JSON.parse(d));
    }
    close() {
      this.emit("close");
    }
  }

  const fakeLogger = {
    setLevel() {},
    setSecrets() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
  };

  const baseConfig = validateEnv({
    BAND_TRANSPORT: "ws",
    AUTH_TOKEN: "secret-tok",
    BOT_USER_NO: "9999",
    CHANNEL_IDS: "C-test1",
    ADMIN_USER_NOS: "1001",
    WS_URL: "wss://chat.example.invalid/ws",
  });
  const config = Object.freeze({ ...baseConfig, PORT: 0 });
  const commands = loadCommandsFile();

  const app = createApp({
    loadedConfig: { config, commands },
    logger: fakeLogger,
    WebSocket: FakeSocket,
  });

  const { port } = await app.start();
  try {
    assert.ok(port > 0);
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes("status: ok"));
    assert.equal(body.includes("C-test1"), false);
    assert.equal(body.includes("1001"), false);
    assert.equal(body.includes("secret-tok"), false);

    const replies = [];
    await app.router.handleMessage(
      { type: "chat", channelId: "C-test1", userNo: 2002, text: "!status", msgTid: "m-0" },
      (channelId, text) => replies.push({ channelId, text }),
    );
    assert.equal(replies.length, 1);
    assert.equal(replies[0].text.includes("Database:"), false);

    await app.router.handleMessage(
      { type: "chat", channelId: "C-test1", userNo: 1001, text: "!status", msgTid: "m-1" },
      (channelId, text) => replies.push({ channelId, text }),
    );
    assert.equal(replies.length, 2);
    assert.equal(replies[1].channelId, "C-test1");
    assert.ok(replies[1].text.includes("Chat C-test1:"));
    assert.ok(replies[1].text.includes("Uptime:"));
    assert.ok(replies[1].text.includes("Database: not set up"));
  } finally {
    await app.stop();
  }
});

test("HTTP server sets strict security headers on health, live, 404, and 405 responses", () => {
  const health = createHealth({ startedAt: 1000, now: () => 2000 });
  const requests = [
    { method: "GET", url: "/health" },
    { method: "GET", url: "/live" },
    { method: "GET", url: "/unknown" },
    { method: "POST", url: "/health" },
  ];

  for (const req of requests) {
    const res = mockRes();
    health.handleHttpRequest(req, res);
    assert.equal(res.headers["X-Content-Type-Options"], "nosniff");
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.equal(res.headers["X-Frame-Options"], "DENY");
    assert.equal(res.headers["Content-Security-Policy"], "default-src 'none'");
    assert.equal(res.headers["Referrer-Policy"], "no-referrer");
  }
});

test("/health reports 503 problem in wildcard mode (0 channels) on login failure or after startup grace", () => {
  let clock = 0;
  let lastLoginFailure = null;

  const health = createHealth({
    startedAt: 0,
    now: () => clock,
    getChannelStates: () => [],
    getLastLoginFailure: () => lastLoginFailure,
  });

  // Inside grace window with no login failure yet: still booting -> 200 ok.
  clock = 30000;
  let res = mockRes();
  health.handleHttpRequest({ method: "GET", url: "/health" }, res);
  assert.equal(res.statusCode, 200);

  // Inside grace window with a login failure and 0 channels -> immediate 503 problem.
  lastLoginFailure = { at: 30000, channelId: null, reason: "BAND showed the login page" };
  res = mockRes();
  health.handleHttpRequest({ method: "GET", url: "/health" }, res);
  assert.equal(res.statusCode, 503);

  // Past grace window with 0 connected chats even without login failure -> 503 problem.
  lastLoginFailure = null;
  clock = TEN_MINUTES_MS + 1000;
  res = mockRes();
  health.handleHttpRequest({ method: "GET", url: "/health" }, res);
  assert.equal(res.statusCode, 503);
});
