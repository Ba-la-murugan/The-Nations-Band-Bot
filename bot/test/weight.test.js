const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCommandsFile } = require("../src/config");
const { StoreUnavailableError } = require("../src/store");
const { extractTagFromCell, parseSpreadsheetTags, createWeightChecker } = require("../src/weight");
const { createApp } = require("../src/index");

function createFakeLogger() {
  const entries = [];
  return {
    entries,
    setLevel: () => {},
    setSecrets: () => {},
    debug: (...args) => entries.push(["debug", args.join(" ")]),
    info: (...args) => entries.push(["info", args.join(" ")]),
    warn: (...args) => entries.push(["warn", args.join(" ")]),
    error: (...args) => entries.push(["error", args.join(" ")]),
  };
}

function makeMaster1Clan(tag, members, warLeague = "Master League I") {
  return {
    clan: {
      tag,
      name: `Clan ${tag}`,
      type: "open",
      description: "",
      warLeague,
      members,
    },
    cwlGroup: null,
    fetchedAt: 1700000000000,
  };
}

test("parseSpreadsheetTags handles CSV, TSV, BOM, quotes, Clash links, and ignores weights/words", () => {
  const csv = [
    "\uFEFFName,Weight,Tag,Notes",
    "\"Alice, One\",200,#2pylqgro,ready",
    "Bob,888,https://link.clashofclans.com/en?action=OpenPlayerProfile&tag=9v8u2l0q,sub",
    "July,220,CUP,no hash so ignored",
    "LVL,2026,#AB1,invalid clash letters",
  ].join("\r\n");

  const csvTags = parseSpreadsheetTags(csv, "text/csv");
  assert.deepEqual(Array.from(csvTags).sort(), ["#2PYLQGR0", "#9V8U2L0Q"]);

  const tsv = "Player\tTag\tWeight\nEve\t#8Q0R2CUV\t280\n";
  const tsvTags = parseSpreadsheetTags(tsv, "text/tab-separated-values");
  assert.deepEqual(Array.from(tsvTags), ["#8Q0R2CUV"]);

  assert.equal(extractTagFromCell("200"), null);
  assert.equal(extractTagFromCell("July"), null);
  assert.throws(() => parseSpreadsheetTags("<!DOCTYPE html><html><body>Sign in</body></html>"), /html_response/);
  assert.throws(() => parseSpreadsheetTags("Name,Tag\nA,#2PYLQGRJ", "text/html; charset=utf-8"), /html_response/);
});

test("!checkweight excludes leaders/fillers/other leagues, strips name newlines, and caps at 30 lines (S11)", async () => {
  const secretUrl = "https://docs.google.com/spreadsheets/d/SECRET-SHEET-ID-XYZ/export?format=csv";
  const logger = createFakeLogger();

  const clans = [
    { tag: "#2AAA1111", name: "Master One", addedAt: 100 },
    { tag: "#2BBB2222", name: "Master Two", addedAt: 200 },
  ];

  const m1Members = [
    { tag: "#2P0L0001".replace(/1/g, "2"), name: "LeaderOne", role: "leader", townHallLevel: 18 },
    { tag: "#2C0L0002", name: "CoLeaderTwo", role: "coLeader", townHallLevel: 18 },
    { tag: "#2P0L0008", name: "TH17Filler", role: "member", townHallLevel: 17 },
    { tag: "#2PYLQGRJ", name: "ListedMember", role: "member", townHallLevel: 18 },
  ];
  for (let i = 1; i <= 35; i += 1) {
    const mapDigit = { "1": "G", "3": "P", "4": "Y", "5": "L", "6": "Q", "7": "R" };
    const suffix = String(i)
      .padStart(2, "0")
      .replace(/[134567]/g, (d) => mapDigit[d]);
    m1Members.push({
      tag: `#2PYL${suffix}C`,
      name: i === 1 ? "Sneaky\nInjectedLine" : `Missing${i}`,
      role: "member",
      townHallLevel: 18,
    });
  }

  const cache = new Map([
    ["#2P0L0002", makeMaster1Clan("#2P0L0002", m1Members, "Master League I")],
    [
      "#2C0L0008",
      makeMaster1Clan(
        "#2C0L0008",
        [{ tag: "#2CUV9999", name: "Master2Player", role: "member", townHallLevel: 18 }],
        "Master League II"
      ),
    ],
  ]);
  clans[0].tag = "#2P0L0002";
  clans[1].tag = "#2C0L0008";

  let currentCsv = "Name,Tag\nListed,#2PYLQGRJ\n";
  let master1Th = 18;

  const checker = createWeightChecker({
    weightListUrl: secretUrl,
    logger,
    getCachedClan: (tag) => cache.get(tag) || null,
    getMaster1Th: async () => master1Th,
    store: {
      isConfigured: () => true,
      listClans: async () => clans,
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      url: secretUrl,
      headers: { get: () => "text/csv" },
      text: async () => currentCsv,
    }),
  });

  const reply = await checker.handleCheckWeight({ userNo: 1001 });
  const lines = reply.split("\n");
  assert.equal(lines[0], "Not on the war weight list:");
  // Header (1) + 30 players (30) + "and 5 more" (1) = 32 lines.
  assert.equal(lines.length, 32);
  assert.ok(lines[1].startsWith("Sneaky InjectedLine ("));
  assert.equal(lines[lines.length - 1], "and 5 more");

  // Leaders, Co-Leaders, TH17 fillers, listed members, and Master 2 members must NOT appear.
  for (const excluded of ["LeaderOne", "CoLeaderTwo", "TH17Filler", "ListedMember", "Master2Player"]) {
    assert.ok(!reply.includes(excluded), `Did not expect ${excluded} in reply`);
  }

  // Sheet updates are picked up cleanly because nothing from the list is cached after reply.
  currentCsv = ["Name,Tag", ...m1Members.map((m) => `${m.name},${m.tag}`)].join("\n");
  assert.equal(
    await checker.handleCheckWeight({ userNo: 1001 }),
    "Everyone in the Master 1 clans is on the list."
  );

  // Changing Master 1 TH to 19 ignores TH18s and catches counted TH19 members.
  master1Th = 19;
  m1Members.push({ tag: "#2P0LQGR9", name: "NewTH19", role: "member", townHallLevel: 19 });
  currentCsv = "Name,Tag\nOldTH18,#2PYLQGRJ\n";
  const th19Reply = await checker.handleCheckWeight({ userNo: 1001 });
  assert.equal(th19Reply, "Not on the war weight list:\nNewTH19 (#2P0LQGR9)");

  // Privacy invariant: logs never contain SECRET-SHEET-ID-XYZ, player names, or player tags.
  for (const [, logLine] of logger.entries) {
    assert.ok(!logLine.includes("SECRET-SHEET-ID-XYZ"));
    assert.ok(!logLine.includes("NewTH19"));
    assert.ok(!logLine.includes("#2P0LQGR9"));
    assert.ok(!logLine.includes("#2PYLQGRJ"));
  }
});

test("!checkweight handles missing URL, failures, timeout, >2 MB limit, empty tags, and store outage without leaking URL", async () => {
  const secretUrl = "https://docs.google.com/spreadsheets/d/PRIVATE-WEIGHT-KEY-999/export?format=csv";
  const logger = createFakeLogger();

  // 1. Unconfigured URL.
  let fetchCalled = false;
  const unconfigured = createWeightChecker({
    weightListUrl: "",
    logger,
    fetch: async () => {
      fetchCalled = true;
      return { ok: true, text: async () => "" };
    },
  });
  assert.equal(await unconfigured.handleCheckWeight({ userNo: 1001 }), "The war weight list is not set up.");
  assert.equal(fetchCalled, false);

  // 2. HTTP 500, network throw, timeout abort, HTML page, and non-HTTPS redirect.
  const failingModes = [
    async () => ({ ok: false, status: 500, url: secretUrl, headers: { get: () => "text/plain" } }),
    async () => {
      throw new Error(`request to ${secretUrl} failed`);
    },
    async (_url, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
    async () => ({
      ok: true,
      status: 200,
      url: "https://accounts.google.com/Login",
      headers: { get: () => "text/html; charset=utf-8" },
      text: async () => "<html><body>Login</body></html>",
    }),
    async () => ({
      ok: true,
      status: 200,
      url: "http://insecure.example.com/sheet.csv",
      headers: { get: () => "text/csv" },
      text: async () => "Tag\n#2PYLQGRJ\n",
    }),
  ];

  for (const mockFetch of failingModes) {
    const checker = createWeightChecker({
      weightListUrl: secretUrl,
      logger,
      timeoutMs: 15,
      fetch: mockFetch,
    });
    assert.equal(
      await checker.handleCheckWeight({ userNo: 1001 }),
      "The war weight list cannot be read right now."
    );
  }

  // 3. > 2 MB limit (Content-Length header and streamed chunks).
  let streamCancelled = false;
  const overContentLength = createWeightChecker({
    weightListUrl: secretUrl,
    logger,
    maxBytes: 100,
    fetch: async () => ({
      ok: true,
      status: 200,
      url: secretUrl,
      headers: { get: (h) => (h.toLowerCase() === "content-length" ? "101" : "text/csv") },
      body: {
        cancel: async () => {
          streamCancelled = true;
        },
      },
    }),
  });
  assert.equal(
    await overContentLength.handleCheckWeight({ userNo: 1001 }),
    "The war weight list cannot be read right now."
  );
  assert.equal(streamCancelled, true);

  let chunkReadCount = 0;
  const overStreamedBytes = createWeightChecker({
    weightListUrl: secretUrl,
    logger,
    maxBytes: 50,
    fetch: async () => ({
      ok: true,
      status: 200,
      url: secretUrl,
      headers: { get: () => "text/csv" },
      body: new ReadableStream(
        {
          pull(controller) {
            chunkReadCount += 1;
            controller.enqueue(new Uint8Array(30).fill(65));
          },
        },
        { highWaterMark: 0 }
      ),
    }),
  });
  assert.equal(
    await overStreamedBytes.handleCheckWeight({ userNo: 1001 }),
    "The war weight list cannot be read right now."
  );
  assert.equal(chunkReadCount, 2);

  // 4. List with no player tags yet.
  const noTagsChecker = createWeightChecker({
    weightListUrl: secretUrl,
    logger,
    fetch: async () => ({
      ok: true,
      status: 200,
      url: secretUrl,
      headers: { get: () => "text/csv" },
      text: async () => "Player,Weight\nAlice,200\nJuly,888\n",
    }),
  });
  assert.equal(
    await noTagsChecker.handleCheckWeight({ userNo: 1001 }),
    "The war weight list has no player tags yet."
  );

  // 5. Store outage returns safe clan-list-unavailable reply.
  const storeOutageChecker = createWeightChecker({
    weightListUrl: secretUrl,
    logger,
    store: {
      isConfigured: () => true,
      listClans: async () => {
        throw new StoreUnavailableError("D1 offline");
      },
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      url: secretUrl,
      headers: { get: () => "text/csv" },
      text: async () => "Tag\n#2PYLQGRJ\n",
    }),
  });
  assert.equal(
    await storeOutageChecker.handleCheckWeight({ userNo: 1001 }),
    "The clan list is not available right now."
  );

  // Secret URL must never appear in any log line, even when thrown inside fetch error!
  for (const [, line] of logger.entries) {
    assert.ok(!line.includes("PRIVATE-WEIGHT-KEY-999"));
    assert.ok(!line.includes("docs.google.com"));
  }
});

test("createApp wires !checkweight end-to-end and refuses non-admins without fetching (negative authz)", async () => {
  const logger = createFakeLogger();
  const sent = [];
  let chatHandler = null;
  let fetchCalls = 0;

  const clanCache = new Map([
    [
      "#2CPY0002",
      makeMaster1Clan("#2CPY0002", [
        { tag: "#2PYLQGR0", name: "ListedHero", role: "member", townHallLevel: 18 },
        { tag: "#9V8U2L0Q", name: "UnlistedHero", role: "member", townHallLevel: 18 },
      ]),
    ],
  ]);

  const app = createApp({
    logger,
    loadedConfig: {
      commands: loadCommandsFile(),
      config: Object.freeze({
        PORT: 0,
        LOG_LEVEL: "WARN",
        ADMIN_USER_NOS: [1001],
        BOT_USER_NO: 9999,
        CHANNEL_IDS: ["C-test"],
        ALERT_CHANNEL_ID: "C-test",
        WS_URL: "",
        WEIGHT_LIST_URL: "https://docs.google.com/spreadsheets/d/APP-SECRET/export?format=csv",
      }),
    },
    store: {
      isConfigured: () => true,
      getDatabaseState: () => "ready",
      initSchema: async () => {},
      listTexts: async () => [],
      listClans: async () => [{ tag: "#2CPY0002", name: "Master One", addedAt: 100 }],
      getSetting: async () => "18",
    },
    watcher: {
      start: () => {},
      stop: () => {},
      getCachedClan: (tag) => clanCache.get(tag) || null,
      getGameDataOldestAt: () => ({ configured: true, oldestAt: 1700000000000 }),
    },
    fetch: async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        url: "https://docs.google.com/spreadsheets/d/APP-SECRET/export?format=csv",
        headers: { get: () => "text/csv" },
        text: async () => "Tag\n#2PYLQGR0\n",
      };
    },
    createConnection: () => ({
      connect: () => {},
      close: () => {},
      send: (channelId, reply) => {
        sent.push({ channelId, reply });
        return true;
      },
      onChat: (handler) => {
        chatHandler = handler;
      },
      hasSentMsgTid: () => false,
      getChannelStates: () => [],
      getLastLoginFailure: () => null,
      getLastIncomingAt: () => null,
    }),
    createServer: () => ({
      listening: false,
      once: () => {},
      removeListener: () => {},
      listen: (_port, cb) => cb(),
      address: () => ({ port: 3000 }),
      close: (cb) => cb(),
    }),
  });

  await app.start();

  // Non-admin must be refused before any network fetch happens.
  await chatHandler({ type: "chat", channelId: "C-test", userNo: 2002, text: "!checkweight", msgTid: 1 });
  assert.equal(sent[sent.length - 1].reply, "Unavailable command. Use !help for list of commands.");
  assert.equal(fetchCalls, 0);

  // Admin receives the missing player report.
  await chatHandler({ type: "chat", channelId: "C-test", userNo: 1001, text: "!checkweight", msgTid: 2 });
  assert.equal(sent[sent.length - 1].reply, "Not on the war weight list:\nUnlistedHero (#9V8U2L0Q)");
  assert.equal(fetchCalls, 1);

  await app.stop();
});

test("!checkweight blocks unsafe manual redirects before fetching target and allows public HTTPS redirects", async () => {
  const unsafeTargets = [
    "http://evil.example/sheet.csv",
    "https://127.0.0.1/sheet.csv",
    "https://169.254.169.254/latest/meta-data/",
    "https://localhost/sheet.csv",
    "",
  ];

  for (const location of unsafeTargets) {
    let fetchCount = 0;
    const checker = createWeightChecker({
      weightListUrl: "https://docs.google.com/spreadsheets/d/SECRET-ID/export?format=csv",
      logger: createFakeLogger(),
      fetch: async (_url, opts) => {
        fetchCount += 1;
        assert.equal(opts.redirect, "manual");
        return {
          ok: false,
          status: 302,
          headers: { get: (h) => (h.toLowerCase() === "location" ? location : "") },
          body: { cancel: async () => {} },
        };
      },
    });

    const reply = await checker.handleCheckWeight({ userNo: 1001 });
    assert.equal(reply, "The war weight list cannot be read right now.");
    assert.equal(fetchCount, 1);
  }

  // Safe public HTTPS redirect completes cleanly without needing store.
  let redirectCalls = 0;
  const safeRedirectChecker = createWeightChecker({
    weightListUrl: "https://docs.google.com/spreadsheets/d/SECRET-ID/export?format=csv",
    logger: createFakeLogger(),
    fetch: async (url) => {
      redirectCalls += 1;
      if (redirectCalls === 1) {
        return {
          ok: false,
          status: 302,
          headers: {
            get: (h) =>
              h.toLowerCase() === "location" ? "https://docs.googleusercontent.com/uc?id=123" : "",
          },
          body: { cancel: async () => {} },
        };
      }
      assert.equal(url, "https://docs.googleusercontent.com/uc?id=123");
      return {
        ok: true,
        status: 200,
        url,
        headers: { get: () => "text/csv" },
        text: async () => "Tag\n#2PYLQGR0\n",
      };
    },
  });
  const okReply = await safeRedirectChecker.handleCheckWeight({ userNo: 1001 });
  assert.equal(okReply, "No CWL clans are listed yet.");
  assert.equal(redirectCalls, 2);
});

test("!checkweight skips Google Sheet download when configured store has no CWL clans", async () => {
  let fetchCalls = 0;
  const checker = createWeightChecker({
    weightListUrl: "https://docs.google.com/spreadsheets/d/SECRET-ID/export?format=csv",
    logger: createFakeLogger(),
    store: {
      isConfigured: () => true,
      listClans: async () => [],
    },
    fetch: async () => {
      fetchCalls += 1;
      throw new Error("should not fetch");
    },
  });

  const reply = await checker.handleCheckWeight({ userNo: 1001 });
  assert.equal(reply, "No CWL clans are listed yet.");
  assert.equal(fetchCalls, 0);
});

test("!checkweight blocks hostnames whose DNS resolves to private/internal IPs (SSRF)", async () => {
  for (const privateIp of ["127.0.0.1", "169.254.169.254", "172.18.0.2", "::1"]) {
    let fetched = false;
    const checker = createWeightChecker({
      weightListUrl: "https://sheets.example.com/export?format=csv",
      logger: createFakeLogger(),
      dnsLookup: async () => [{ address: privateIp }],
      fetch: async () => {
        fetched = true;
        throw new Error("must not fetch private DNS resolution");
      },
    });
    const reply = await checker.handleCheckWeight({ userNo: 1001 });
    assert.equal(reply, "The war weight list cannot be read right now.");
    assert.equal(fetched, false, `must block DNS resolving to ${privateIp}`);
  }
});
