const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createSessionCipher,
  createSessionManager,
  normalizeSession,
} = require("../src/transport/session");
const {
  createPuppeteerClient,
  isAllowedRequestUrl,
  isLoginUrl,
  buildChatUrl,
  resolveBrowserUrl,
  BAND_CHAT_URL_TEMPLATE,
} = require("../src/transport/puppeteer");
const { createTransport, resolveTransportName } = require("../src/transport");
const { createHealth } = require("../src/health");

const SECRET = "test-session-key-0123456789abcdef";

function createSilentLogger() {
  const entries = [];
  return {
    entries,
    debug: (...args) => entries.push(["debug", args.join(" ")]),
    info: (...args) => entries.push(["info", args.join(" ")]),
    warn: (...args) => entries.push(["warn", args.join(" ")]),
    error: (...args) => entries.push(["error", args.join(" ")]),
  };
}

function makeConfig(overrides = {}) {
  return {
    BAND_TRANSPORT: "puppeteer",
    BROWSER_URL: "http://browser:9222",
    SESSION_ENCRYPTION_KEY: SECRET,
    BOT_USER_NO: 9999,
    CHANNEL_IDS: ["C-test1"],
    COOLDOWN_MS: 5000,
    MAX_SENDS_PER_MIN: 10,
    MIN_SEND_INTERVAL: 0,
    PAGE_LOAD_TIMEOUT_MS: 1000,
    SEND_TIMEOUT_MS: 1000,
    PAGE_RELOAD_INTERVAL: 60000,
    SESSION_SAVE_INTERVAL: 60000,
    RECONNECT_BASE_DELAY: 10,
    RECONNECT_MAX_DELAY: 20,
    WS_URL: "",
    ...overrides,
  };
}

function fakeTimers() {
  return {
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 2,
    clearInterval: () => {},
    dnsLookup: async () => {
      throw new Error("ENOTFOUND");
    },
  };
}

async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// Minimal stand-in for puppeteer-core: the client must work through the public API only.
function createFakePuppeteer(options = {}) {
  const cdpHandlers = new Map();
  const pageHandlers = new Map();
  const pageMultiHandlers = new Map();
  const browserHandlers = new Map();
  const calls = {
    connect: [],
    cookies: [],
    setCookies: [],
    navigations: [],
    reloads: [],
    contextClosed: 0,
    disconnected: 0,
    closed: 0,
  };

  const page = {
    currentUrl: "about:blank",
    typed: "",
    keys: [],
    storage: [],
    url() {
      return this.currentUrl;
    },
    setDefaultTimeout() {},
    async setRequestInterception() {},
    on(event, fn) {
      pageHandlers.set(event, fn);
      if (!pageMultiHandlers.has(event)) pageMultiHandlers.set(event, new Set());
      pageMultiHandlers.get(event).add(fn);
    },
    ...(options.supportOff
      ? {
          off(event, fn) {
            const set = pageMultiHandlers.get(event);
            if (set) set.delete(fn);
          },
        }
      : {}),
    async goto(url) {
      calls.navigations.push(url);
      this.currentUrl = options.gotoUrl ? options.gotoUrl(url) : url;
      if (options.onGoto) {
        const emitResponse = async (res) => {
          const set = pageMultiHandlers.get("response");
          if (!set) return;
          for (const fn of Array.from(set)) {
            await fn(res);
          }
        };
        await options.onGoto(url, emitResponse);
      }
    },
    async reload() {
      calls.reloads.push(this.currentUrl);
    },
    async evaluate(fn, arg) {
      if (arguments.length > 1) {
        this.storage = arg;
        return undefined;
      }
      return [];
    },
    async waitForSelector() {},
    async click() {},
    keyboard: {
      async type(text) {
        page.typed += text;
      },
      async press(key) {
        page.keys.push(key);
      },
      async down() {},
      async up() {},
    },
    async createCDPSession() {
      return {
        async send() {},
        on(event, fn) {
          cdpHandlers.set(event, fn);
        },
      };
    },
  };

  const context = {
    async newPage() {
      return page;
    },
    async setCookie(...cookies) {
      calls.setCookies.push(...cookies);
    },
    async cookies() {
      return [{ name: "band_session", value: "fresh", domain: ".band.us", path: "/" }];
    },
    async close() {
      calls.contextClosed += 1;
    },
  };

  const browser = {
    on(event, fn) {
      browserHandlers.set(event, fn);
    },
    async createBrowserContext() {
      return context;
    },
    disconnect() {
      calls.disconnected += 1;
    },
    async close() {
      calls.closed += 1;
    },
  };

  return {
    puppeteer: {
      async connect(opts) {
        calls.connect.push(opts);
        return browser;
      },
    },
    page,
    calls,
    emitFrame(payload) {
      const handler = cdpHandlers.get("Network.webSocketFrameReceived");
      if (handler) handler({ response: { payloadData: payload } });
    },
    emitDisconnected() {
      const handler = browserHandlers.get("disconnected");
      if (handler) handler();
    },
    requestHandler() {
      return pageHandlers.get("request");
    },
  };
}

function makeRequest(url, type = "script", method = "GET") {
  const result = { url, aborted: false, continued: false };
  return {
    request: {
      url: () => url,
      resourceType: () => type,
      method: () => method,
      abort: () => {
        result.aborted = true;
      },
      continue: () => {
        result.continued = true;
      },
    },
    result,
  };
}

// ---------------------------------------------------------------- URL rules

test("only band.us origins are allowed, and login pages are recognised", () => {
  assert.equal(isAllowedRequestUrl("https://www.band.us/band/1"), true);
  assert.equal(isAllowedRequestUrl("https://band.us/"), true);
  assert.equal(isAllowedRequestUrl("https://api.band.us/v1/chat"), true);
  assert.equal(isAllowedRequestUrl("wss://chat-sg-ss1.band.us/chat"), true);
  assert.equal(isAllowedRequestUrl("https://ssl.pstatic.net/static/band/app.js"), true);
  assert.equal(isAllowedRequestUrl("wss://ssl.pstatic.net/chat"), false);
  assert.equal(isAllowedRequestUrl("https://www.band.us.evil.example/"), false);
  assert.equal(isAllowedRequestUrl("https://evil.example/piwik.js"), false);
  assert.equal(isAllowedRequestUrl("http://www.band.us/insecure"), false);
  assert.equal(isAllowedRequestUrl("data:text/html,<script>1</script>"), false);
  assert.equal(isAllowedRequestUrl(""), false);
  assert.equal(isAllowedRequestUrl("not a url"), false);

  assert.equal(isLoginUrl("https://www.band.us/signin"), true);
  assert.equal(isLoginUrl("https://www.band.us/about/global/intro"), true);
  assert.equal(isLoginUrl("https://www.band.us/login?next=/band/1"), true);
  assert.equal(isLoginUrl("https://www.band.us/band/123456"), false);
});

test("chat URLs are built from the channel id and are URL-encoded", () => {
  assert.equal(
    buildChatUrl(BAND_CHAT_URL_TEMPLATE, "C-abc123"),
    "https://www.band.us/band/C-abc123/chat"
  );
  assert.equal(
    buildChatUrl(BAND_CHAT_URL_TEMPLATE, "C-xgRF", "102450842"),
    "https://www.band.us/band/102450842/chat/C-xgRF"
  );
  assert.equal(
    buildChatUrl("https://www.band.us/band/{channelId}", "C-a/b"),
    "https://www.band.us/band/C-a%2Fb"
  );
});

// ---------------------------------------------------------------- session crypto

test("session cipher round-trips and never stores readable cookies", () => {
  const cipher = createSessionCipher(SECRET);
  const session = {
    savedAt: 1000,
    cookies: [
      { name: "band_session", value: "super-secret-cookie", domain: ".band.us", path: "/" },
      { name: "foreign", value: "nope", domain: ".evil.example", path: "/" },
    ],
    origins: [
      { origin: "https://www.band.us", localStorage: [{ name: "uno", value: "9999" }] },
      { origin: "https://evil.example", localStorage: [{ name: "x", value: "y" }] },
    ],
  };

  const payload = cipher.encrypt(session);
  assert.match(payload, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(payload.includes("super-secret-cookie"), false);
  assert.equal(payload.includes("evil.example"), false);

  const restored = cipher.decrypt(payload);
  assert.equal(restored.savedAt, 1000);
  assert.equal(restored.cookies.length, 1);
  assert.equal(restored.cookies[0].value, "super-secret-cookie");
  assert.deepEqual(restored.origins.map((entry) => entry.origin), ["https://www.band.us"]);
  assert.deepEqual(restored.origins[0].localStorage, [{ name: "uno", value: "9999" }]);
});

test("session cipher rejects tampered payloads, wrong keys, and short secrets", () => {
  const cipher = createSessionCipher(SECRET);
  const payload = cipher.encrypt({ cookies: [], origins: [] });

  const tampered = payload.slice(0, -4) + (payload.endsWith("AAAA") ? "BBBB" : "AAAA");
  assert.equal(cipher.decrypt(tampered), null);
  assert.equal(cipher.decrypt("v1.not-a-payload"), null);
  assert.equal(cipher.decrypt(""), null);
  assert.equal(cipher.decrypt(null), null);

  const other = createSessionCipher("another-session-key-9876543210");
  assert.equal(other.decrypt(payload), null);
  assert.throws(() => createSessionCipher("too-short"), /at least 16/);
});

test("normalizeSession drops non-band cookies and malformed entries", () => {
  const normalized = normalizeSession({
    cookies: [
      { name: "", value: "x", domain: ".band.us" },
      { name: "ok", value: "1", domain: ".band.us" },
      { name: "js", value: "1", domain: ".band.us", path: "not-a-path" },
    ],
    origins: [{ origin: "http://www.band.us" }, null, { origin: "https://www.band.us" }],
  });

  assert.deepEqual(
    normalized.cookies.map((cookie) => cookie.name),
    ["ok", "js"]
  );
  assert.equal(normalized.cookies[1].path, "/");
  assert.deepEqual(
    normalized.origins.map((entry) => entry.origin),
    ["https://www.band.us"]
  );
});

test("session manager saves and loads through the store, and never throws", async () => {
  const cipher = createSessionCipher(SECRET);
  let saved = null;
  const store = {
    isConfigured: () => true,
    async getSession() {
      return saved === null ? null : { payload: saved, updatedAt: 5000 };
    },
    async saveSession(payload, at) {
      saved = payload;
      assert.equal(at, 7000);
    },
  };

  const manager = createSessionManager({
    cipher,
    store,
    logger: createSilentLogger(),
    now: () => 7000,
  });

  assert.equal(await manager.load(), null);
  assert.equal(await manager.save({ cookies: [], origins: [] }), true);
  assert.ok(saved);
  const loaded = await manager.load();
  assert.equal(loaded.savedAt, 7000);

  const broken = createSessionManager({
    cipher,
    store: {
      isConfigured: () => true,
      async getSession() {
        throw new Error("down");
      },
      async saveSession() {
        throw new Error("down");
      },
    },
    logger: createSilentLogger(),
  });
  assert.equal(await broken.load(), null);
  assert.equal(await broken.save({ cookies: [], origins: [] }), false);
  assert.equal(broken.isUsable(), true);
});

test("session manager is inert without a cipher or a configured store", async () => {
  const manager = createSessionManager({ cipher: null, store: null });
  assert.equal(manager.isUsable(), false);
  assert.equal(await manager.load(), null);
  assert.equal(await manager.save({ cookies: [], origins: [] }), false);
});

// ---------------------------------------------------------------- adapter

test("the transport adapter selects puppeteer by default and ws only on request", () => {
  assert.equal(resolveTransportName({}), "puppeteer");
  assert.equal(resolveTransportName({ BAND_TRANSPORT: "puppeteer" }), "puppeteer");
  assert.equal(resolveTransportName({ BAND_TRANSPORT: "ws" }), "ws");

  const puppeteerDeps = {
    config: makeConfig(),
    logger: createSilentLogger(),
    puppeteer: createFakePuppeteer().puppeteer,
    ...fakeTimers(),
  };
  const primary = createTransport(puppeteerDeps);
  assert.equal(primary.transportName, "puppeteer");

  const fakeWebSocket = class {
    static OPEN = 1;
    constructor() {}
    on() {}
    send() {}
    close() {}
  };
  const fallback = createTransport({
    config: makeConfig({ BAND_TRANSPORT: "ws" }),
    logger: createSilentLogger(),
    WebSocket: fakeWebSocket,
  });
  assert.equal(fallback.transportName, "ws");
});

test("ws mode without WS_URL does not connect and does not throw", async () => {
  const logger = createSilentLogger();
  const transport = createTransport({
    config: makeConfig({ BAND_TRANSPORT: "ws", WS_URL: "" }),
    logger,
    WebSocket: class {},
  });
  await transport.connect();
  assert.ok(logger.entries.some(([level]) => level === "warn"));
});

// ---------------------------------------------------------------- puppeteer client

test("client restores the saved session, isolates its context, and blocks non-band requests", async () => {
  const fake = createFakePuppeteer();
  const cipher = createSessionCipher(SECRET);
  const saved = cipher.encrypt({
    savedAt: 1000,
    cookies: [{ name: "band_session", value: "saved", domain: ".band.us", path: "/" }],
    origins: [{ origin: "https://www.band.us", localStorage: [{ name: "uno", value: "9999" }] }],
  });
  const sessionManager = createSessionManager({
    cipher,
    logger: createSilentLogger(),
    store: {
      isConfigured: () => true,
      async getSession() {
        return { payload: saved, updatedAt: 1000 };
      },
      async saveSession() {},
    },
  });

  const client = createPuppeteerClient({
    config: makeConfig(),
    logger: createSilentLogger(),
    puppeteer: fake.puppeteer,
    sessionManager,
    ...fakeTimers(),
  });
  await client.connect();

  assert.deepEqual(fake.calls.connect, [{ browserURL: "http://browser:9222", defaultViewport: null }]);
  assert.equal(fake.calls.setCookies.length, 1);
  assert.equal(fake.calls.setCookies[0].name, "band_session");
  assert.deepEqual(fake.page.storage, [{ name: "uno", value: "9999" }]);
  assert.equal(fake.calls.reloads.length, 1);
  assert.equal(client.transportName, "puppeteer");
  assert.equal(client.getStatus(), "connected");
  assert.deepEqual(
    client.getChannelStates().map((state) => state.channelId),
    ["C-test1"]
  );

  const handler = fake.requestHandler();
  assert.equal(typeof handler, "function");

  const evil = makeRequest("https://evil.example/tracker.js");
  handler(evil.request);
  assert.equal(evil.result.aborted, true);

  const font = makeRequest("https://www.band.us/font.woff2", "font");
  handler(font.request);
  assert.equal(font.result.aborted, true);

  const image = makeRequest("https://www.band.us/chat-image.png", "image", "GET");
  handler(image.request);
  assert.equal(image.result.aborted, true);

  const allowed = makeRequest("https://www.band.us/app.js", "script");
  handler(allowed.request);
  assert.equal(allowed.result.continued, true);

  client.close();
  assert.equal(fake.calls.disconnected, 1);
  assert.equal(fake.calls.closed, 0, "the shared browser must never be closed");
});

test("client routes chat frames for configured chats and ignores its own messages", async () => {
  const fake = createFakePuppeteer();
  const received = [];
  const client = createPuppeteerClient({
    config: makeConfig(),
    logger: createSilentLogger(),
    puppeteer: fake.puppeteer,
    ...fakeTimers(),
  });
  client.onChat((message) => received.push(message));
  await client.connect();

  fake.emitFrame(
    JSON.stringify({ cmd: "93001", bdy: { ct: "C-test1", uno: 555, msg: "!help" } })
  );
  fake.emitFrame(
    JSON.stringify({ cmd: "93001", bdy: { ct: "C-other", uno: 555, msg: "!help" } })
  );
  fake.emitFrame(
    JSON.stringify({ cmd: "93001", bdy: { ct: "C-test1", uno: 9999, msg: "!help" } })
  );
  fake.emitFrame("not json at all");
  await flush();

  assert.equal(received.length, 1);
  assert.equal(received[0].channelId, "C-test1");
  assert.equal(received[0].text, "!help");
  assert.equal(received[0].userNo, 555);
  assert.ok(client.getLastIncomingAt() > 0);

  client.close();
});

test("client sends through the single tab, typing each line and pressing Enter", async () => {
  const fake = createFakePuppeteer();
  const client = createPuppeteerClient({
    config: makeConfig({ CHANNEL_IDS: ["C-test1", "C-test2"] }),
    logger: createSilentLogger(),
    puppeteer: fake.puppeteer,
    ...fakeTimers(),
  });
  await client.connect();

  assert.equal(client.send("C-test1", "line one\nline two", {}), true);
  await flush(30);

  const chatUrls = fake.calls.navigations.filter((url) => url.includes("/band/"));
  assert.deepEqual(chatUrls, ["https://www.band.us/band/C-test1/chat"]);
  assert.equal(fake.page.typed, "line oneline two");
  assert.deepEqual(fake.page.keys, ["Enter", "Enter"]);
  assert.equal(client.hasSentMsgTid("anything"), false);

  client.close();
});

test("client applies the cooldown and the per-chat send cap", async () => {
  const fake = createFakePuppeteer();
  const client = createPuppeteerClient({
    config: makeConfig({ MAX_SENDS_PER_MIN: 1 }),
    logger: createSilentLogger(),
    puppeteer: fake.puppeteer,
    ...fakeTimers(),
  });
  await client.connect();

  assert.equal(client.send("C-test1", "first", { userNo: 555, command: "help" }), true);
  assert.equal(client.send("C-test1", "again", { userNo: 555, command: "help" }), false);
  assert.equal(client.send("C-test1", "cap", { userNo: 777, command: "links" }), false);
  assert.equal(client.send("C-test1", "alert", { priority: "alert" }), true);

  client.close();
});

test("a login redirect while sending marks the chat as needing a new session", async () => {
  const fake = createFakePuppeteer({
    gotoUrl: (url) => (url.includes("/band/") ? "https://www.band.us/signin" : url),
  });
  const client = createPuppeteerClient({
    config: makeConfig(),
    logger: createSilentLogger(),
    puppeteer: fake.puppeteer,
    ...fakeTimers(),
  });
  await client.connect();

  client.send("C-test1", "hello", {});
  await flush(30);

  assert.equal(client.getStatus(), "re-auth-needed");
  assert.equal(client.getChannelStates()[0].loginRefused, true);
  assert.ok(client.getLastLoginFailure().reason.includes("login"));

  client.close();
});

test("a disconnected shared browser exits so Dokploy restarts the bot", async () => {
  const fake = createFakePuppeteer();
  const exits = [];
  const client = createPuppeteerClient({
    config: makeConfig(),
    logger: createSilentLogger(),
    puppeteer: fake.puppeteer,
    exit: (code) => exits.push(code),
    ...fakeTimers(),
  });
  await client.connect();

  fake.emitDisconnected();
  assert.deepEqual(exits, [1]);

  // A deliberate close must not trigger the restart path.
  client.close();
  assert.deepEqual(exits, [1]);
});

test("client reports a re-auth-needed state when BAND opens the login page", async () => {
  const fake = createFakePuppeteer({ gotoUrl: () => "https://www.band.us/signin" });
  const client = createPuppeteerClient({
    config: makeConfig(),
    logger: createSilentLogger(),
    puppeteer: fake.puppeteer,
    ...fakeTimers(),
  });
  await client.connect();

  assert.equal(client.getStatus(), "re-auth-needed");
  assert.equal(client.getChannelStates()[0].status, "re-auth-needed");
  client.close();
});

test("client queues nothing after close and stays silent", async () => {
  const fake = createFakePuppeteer();
  const client = createPuppeteerClient({
    config: makeConfig(),
    logger: createSilentLogger(),
    puppeteer: fake.puppeteer,
    ...fakeTimers(),
  });
  await client.connect();
  client.close();

  assert.equal(client.send("C-test1", "after close", {}), false);
  fake.emitFrame(JSON.stringify({ cmd: "93001", bdy: { ct: "C-test1", uno: 555, msg: "!help" } }));
  assert.equal(client.getStatus(), "disconnected");
});

test("!status names the active transport and ignores unsafe values (SPECS S14)", () => {
  const health = createHealth({
    startedAt: 1000,
    now: () => 2000,
    getTransportName: () => "puppeteer",
  });
  assert.ok(health.formatStatusText().includes("Transport: puppeteer"));

  const wsHealth = createHealth({
    startedAt: 1000,
    now: () => 2000,
    getTransportName: () => "ws",
  });
  assert.ok(wsHealth.formatStatusText().includes("Transport: ws"));

  const unsafe = createHealth({
    startedAt: 1000,
    now: () => 2000,
    getTransportName: () => "<script>alert(1)</script>",
  });
  assert.equal(unsafe.formatStatusText().includes("Transport:"), false);
});

test("resolveBrowserUrl resolves container hostnames to IPs for Chromium Host checks", async () => {
  assert.equal(
    await resolveBrowserUrl("http://browser:9222", async () => ({ address: "172.18.0.2" })),
    "http://172.18.0.2:9222"
  );
  assert.equal(
    await resolveBrowserUrl("http://browser:9222", async () => ({ address: "::1" })),
    "http://[::1]:9222"
  );
  let called = false;
  assert.equal(
    await resolveBrowserUrl("http://localhost:9222", async () => {
      called = true;
      return { address: "127.0.0.1" };
    }),
    "http://localhost:9222"
  );
  assert.equal(
    await resolveBrowserUrl("http://127.0.0.1:9222", async () => {
      called = true;
      return { address: "127.0.0.1" };
    }),
    "http://127.0.0.1:9222"
  );
  assert.equal(called, false);
  assert.equal(
    await resolveBrowserUrl("http://browser:9222", async () => {
      throw new Error("ENOTFOUND");
    }),
    "http://browser:9222"
  );
});

test("client discovers bandId from BAND JSON responses, opens chat, and reuses open tab on reply", async () => {
  const fake = createFakePuppeteer({
    supportOff: true,
    async onGoto(url, emitResponse) {
      if (url === "https://www.band.us/") {
        // Non-band origin must be ignored.
        await emitResponse({
          url: () => "https://evil.example/v2.3.0/get_band_list",
          headers: () => ({ "content-type": "application/json" }),
          text: async () => JSON.stringify({ bands: [{ band_no: 999999 }] }),
        });
        await emitResponse({
          url: () => "https://api-sg.band.us/v2.3.0/get_band_list",
          headers: () => ({ "content-type": "application/json" }),
          text: async () => JSON.stringify({ bands: [{ band_no: 102450842 }] }),
        });
      }
      if (url === "https://www.band.us/band/102450842/chat") {
        await emitResponse({
          url: () => "https://api-sg.band.us/v2.0.0/get_open_chat_channels",
          headers: () => ({ "content-type": "application/json" }),
          text: async () => JSON.stringify({ result_data: { channels: [{ channel_id: "C-test1" }] } }),
        });
      }
    },
  });

  const client = createPuppeteerClient({
    config: makeConfig(),
    logger: createSilentLogger(),
    puppeteer: fake.puppeteer,
    ...fakeTimers(),
  });
  await client.connect();

  assert.deepEqual(fake.calls.navigations, [
    "https://www.band.us/",
    "https://www.band.us/band/102450842/chat",
    "https://www.band.us/band/102450842/chat/C-test1",
  ]);

  const navCountBeforeSend = fake.calls.navigations.length;
  assert.equal(client.send("C-test1", "pong", {}), true);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(
    fake.calls.navigations.length,
    navCountBeforeSend,
    "should not reload when already on the target chat URL"
  );
  assert.equal(fake.page.typed, "pong");
  assert.deepEqual(fake.page.keys, ["Enter"]);
  client.close();
});

test("wildcard CHANNEL_IDS=['*'] discovers bands and chats instead of returning early with 0 chats", async () => {
  const fake = createFakePuppeteer({
    supportOff: true,
    async onGoto(url, emitResponse) {
      if (url === "https://www.band.us/") {
        await emitResponse({
          url: () => "https://api-sg.band.us/v2.3.0/get_band_list",
          headers: () => ({ "content-type": "application/json" }),
          text: async () => JSON.stringify({ bands: [{ band_no: 102450842 }] }),
        });
      }
      if (url === "https://www.band.us/band/102450842/chat") {
        await emitResponse({
          url: () => "https://api-sg.band.us/v2.0.0/get_open_chat_channels",
          headers: () => ({ "content-type": "application/json" }),
          text: async () =>
            JSON.stringify({
              result_data: {
                channels: [{ channel_id: "C-x3qr" }, { channel_id: "C-xgRF" }],
              },
            }),
        });
      }
    },
  });

  const client = createPuppeteerClient({
    config: makeConfig({ CHANNEL_IDS: ["*"] }),
    logger: createSilentLogger(),
    puppeteer: fake.puppeteer,
    ...fakeTimers(),
    setTimeout: (fn) => setImmediate(fn),
  });
  await client.connect();

  assert.deepEqual(
    client.getChannelStates().map((s) => s.channelId),
    ["C-x3qr", "C-xgRF"]
  );
  assert.deepEqual(fake.calls.navigations, [
    "https://www.band.us/",
    "https://www.band.us/band/102450842/chat",
    "https://www.band.us/band/102450842/chat/C-x3qr",
  ]);
  client.close();
});
