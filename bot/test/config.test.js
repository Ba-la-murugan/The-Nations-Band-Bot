const test = require("node:test");
const assert = require("node:assert/strict");
const { validateEnv, validateCommandsConfig, getSecretValues } = require("../src/config");

function validPhase1Env(overrides = {}) {
  return {
    BAND_TRANSPORT: "ws",
    AUTH_TOKEN: "band-auth-token",
    BOT_USER_NO: "123456",
    CHANNEL_IDS: "C-abc123, C-def456",
    ...overrides,
  };
}

function validCommands(overrides = {}) {
  return {
    baseLinks: {
      18: "https://link.clashofclans.com/en?action=OpenLayout&id=TH18",
      8: "https://link.clashofclans.com/en?action=OpenLayout&id=TH8",
    },
    leagueSpots: {
      "Master League I": 15,
      "Master League II": 30,
      "Master League III": 30,
      default: 30,
    },
    responses: {
      help: ["!ping", "!help"],
      cwl: "CWL info",
      clans: "Clans info",
      cwlrules: "CWL rules info",
      bonus: "Bonus info",
      fwa: "FWA info",
      linksHeader: "Base links:",
      thSingleFormat: "TH{level}: {link}",
      thListFormat: "TH{level}:",
      invalidTh: "Invalid TH",
      unknownCommand: "Unknown command",
    },
    ...overrides,
  };
}

test("validateEnv parses valid Phase 1 settings and defaults", () => {
  const cfg = validateEnv(
    validPhase1Env({
      ADMIN_USER_NOS: "111, 222, 111",
      ALERT_CHANNEL_ID: "C-abc123",
      LOG_LEVEL: "debug",
      PORT: "8080",
    })
  );

  assert.equal(cfg.BOT_USER_NO, 123456);
  assert.deepEqual(cfg.CHANNEL_IDS, ["C-abc123", "C-def456"]);
  assert.deepEqual(cfg.ADMIN_USER_NOS, [111, 222]);
  assert.equal(cfg.ALERT_CHANNEL_ID, "C-abc123");
  assert.equal(cfg.LOG_LEVEL, "DEBUG");
  assert.equal(cfg.PORT, 8080);
  assert.equal(cfg.COC_API_BASE_URL, "https://cocproxy.royaleapi.dev/v1");
  assert.ok(getSecretValues(cfg).includes("band-auth-token"));
});

test("validateEnv rejects missing required settings, malformed admins, and bad ALERT_CHANNEL_ID", () => {
  assert.throws(
    () => validateEnv({ BAND_TRANSPORT: "ws", BOT_USER_NO: "1", CHANNEL_IDS: "C-1" }),
    /AUTH_TOKEN/
  );
  assert.throws(() => validateEnv(validPhase1Env({ BOT_USER_NO: "abc" })), /BOT_USER_NO/);
  assert.throws(() => validateEnv(validPhase1Env({ BOT_USER_NO: "0" })), /BOT_USER_NO/);
  assert.throws(() => validateEnv(validPhase1Env({ CHANNEL_IDS: "" })), /CHANNEL_IDS/);
  assert.throws(() => validateEnv(validPhase1Env({ CHANNEL_IDS: "bad-id" })), /CHANNEL_IDS/);
  assert.throws(() => validateEnv(validPhase1Env({ ADMIN_USER_NOS: "111,notnum" })), /ADMIN_USER_NOS/);
  assert.throws(() => validateEnv(validPhase1Env({ ADMIN_USER_NOS: "111," })), /ADMIN_USER_NOS/);
  assert.throws(
    () => validateEnv(validPhase1Env({ ALERT_CHANNEL_ID: "C-notlisted" })),
    /CHANNEL_IDS/
  );
  assert.throws(() => validateEnv(validPhase1Env({ LOG_LEVEL: "TRACE" })), /LOG_LEVEL/);
  assert.throws(() => validateEnv(validPhase1Env({ PORT: "70000" })), /PORT/);
  assert.throws(
    () => validateEnv(validPhase1Env({ WEIGHT_LIST_URL: "http://insecure.example" })),
    /WEIGHT_LIST_URL/
  );
  assert.throws(() => validateEnv(validPhase1Env({ WS_URL: "https://wrong.scheme" })), /WS_URL/);
});

test("validateEnv enforces Phase 2 settings only when requirePhase2 is true", () => {
  assert.doesNotThrow(() => validateEnv(validPhase1Env()));
  assert.throws(() => validateEnv(validPhase1Env(), { requirePhase2: true }), /COC_API_TOKEN/);
  assert.throws(
    () => validateEnv(validPhase1Env({ COC_API_TOKEN: "coc-tok" }), { requirePhase2: true }),
    /DATABASE_URL/
  );

  const phase2 = validateEnv(
    validPhase1Env({
      COC_API_TOKEN: "coc-tok",
      DATABASE_URL: "postgres://nations_bot:pw@nations-db:5432/nations",
    }),
    { requirePhase2: true }
  );
  assert.equal(phase2.DATABASE_URL, "postgres://nations_bot:pw@nations-db:5432/nations");
});

test("validateEnv accepts a Postgres DATABASE_URL and keeps it out of plain text", () => {
  const cfg = validateEnv(
    validPhase1Env({ DATABASE_URL: "postgres://bot_user:s3cret@nations-db:5432/nations" })
  );
  assert.equal(cfg.DATABASE_URL, "postgres://bot_user:s3cret@nations-db:5432/nations");
  assert.ok(getSecretValues(cfg).includes(cfg.DATABASE_URL));
  assert.equal(cfg.PG_POOL_MAX, 5);
  assert.equal(cfg.PG_TIMEOUT_MS, 10000);

  assert.equal(validateEnv(validPhase1Env()).DATABASE_URL, "");
  assert.equal(validateEnv(validPhase1Env({ DATABASE_URL: "  " })).DATABASE_URL, "");
  assert.equal(
    validateEnv(validPhase1Env({ DATABASE_URL: "postgresql://bot@localhost/nations" })).DATABASE_URL,
    "postgresql://bot@localhost/nations"
  );
});

test("validateEnv rejects malformed or non-Postgres DATABASE_URL values", () => {
  const badUrls = [
    "mysql://bot:pw@localhost:3306/nations",
    "https://bot:pw@localhost/nations",
    "postgres://",
    "postgres://localhost",
    "postgres://localhost/",
    "postgres://bot:pw@localhost:5432/nations?sslmode=require extra",
    "not a url",
    `postgres://bot:pw@localhost/nations${"\u0000"}`,
  ];

  for (const url of badUrls) {
    assert.throws(
      () => validateEnv(validPhase1Env({ DATABASE_URL: url })),
      /DATABASE_URL/,
      `Expected rejection for ${JSON.stringify(url)}`
    );
  }
});

test("validateCommandsConfig accepts valid content and catches missing text, bad links, and bad spots", () => {
  assert.doesNotThrow(() => validateCommandsConfig(validCommands()));

  const missingRules = validCommands();
  delete missingRules.responses.cwlrules;
  assert.throws(() => validateCommandsConfig(missingRules), /responses\.cwlrules/);

  const badLink = validCommands();
  badLink.baseLinks[18] = "https://evil.example.com/base";
  assert.throws(() => validateCommandsConfig(badLink), /baseLinks\.18/);

  const badLevel = validCommands();
  badLevel.baseLinks[7] = "https://link.clashofclans.com/en?action=OpenLayout&id=TH7";
  assert.throws(() => validateCommandsConfig(badLevel), /between 8 and 30/);

  const badSpots = validCommands();
  badSpots.leagueSpots["Master League I"] = 51;
  assert.throws(() => validateCommandsConfig(badSpots), /1 to 50/);

  const bareClashLink = validCommands();
  bareClashLink.baseLinks[18] = "https://link.clashofclans.com/";
  assert.throws(() => validateCommandsConfig(bareClashLink), /baseLinks\.18/);
});

test("validateEnv rejects private, loopback, metadata, obfuscated IP, and credential URLs in WEIGHT_LIST_URL", () => {
  const disallowedUrls = [
    "https://127.0.0.1/sheet.csv",
    "https://localhost/sheet.csv",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.5/sheet.csv",
    "https://192.168.1.10/sheet.csv",
    "https://[::1]/sheet.csv",
    "https://2130706433/sheet.csv",
    "https://user:pass@docs.google.com/spreadsheets/d/abc/export",
  ];

  for (const url of disallowedUrls) {
    assert.throws(
      () => validateEnv(validPhase1Env({ WEIGHT_LIST_URL: url })),
      /WEIGHT_LIST_URL/,
      `Expected rejection for ${url}`
    );
  }
});

function browserEnv(overrides = {}) {
  return {
    BOT_USER_NO: "123456",
    CHANNEL_IDS: "C-abc123",
    BROWSER_URL: "http://browser:9222",
    SESSION_ENCRYPTION_KEY: "session-key-for-tests-123456",
    ...overrides,
  };
}

test("validateEnv defaults to the puppeteer transport and requires its settings", () => {
  const cfg = validateEnv(browserEnv());
  assert.equal(cfg.BAND_TRANSPORT, "puppeteer");
  assert.equal(cfg.BROWSER_URL, "http://browser:9222");
  assert.equal(cfg.AUTH_TOKEN, "");
  assert.ok(getSecretValues(cfg).includes("session-key-for-tests-123456"));
  assert.equal(cfg.PAGE_LOAD_TIMEOUT_MS, 45000);
  assert.equal(cfg.SESSION_SAVE_INTERVAL, 15 * 60 * 1000);

  assert.throws(() => validateEnv({ BOT_USER_NO: "1", CHANNEL_IDS: "C-1" }), /BROWSER_URL/);
  assert.throws(
    () => validateEnv({ BOT_USER_NO: "1", CHANNEL_IDS: "C-1", BROWSER_URL: "http://browser:9222" }),
    /SESSION_ENCRYPTION_KEY/
  );
  assert.throws(
    () => validateEnv(browserEnv({ SESSION_ENCRYPTION_KEY: "short" })),
    /at least 16/
  );
  assert.throws(() => validateEnv(browserEnv({ BROWSER_URL: "ftp://browser" })), /BROWSER_URL/);
  assert.throws(
    () => validateEnv(browserEnv({ BROWSER_URL: "http://user:pass@browser:9222" })),
    /BROWSER_URL/
  );
  assert.throws(() => validateEnv(browserEnv({ BAND_TRANSPORT: "smtp" })), /BAND_TRANSPORT/);
});

test("validateEnv requires AUTH_TOKEN only in ws fallback mode", () => {
  const cfg = validateEnv({
    BAND_TRANSPORT: "ws",
    AUTH_TOKEN: "band-auth-token",
    BOT_USER_NO: "123456",
    CHANNEL_IDS: "C-abc123",
  });
  assert.equal(cfg.BAND_TRANSPORT, "ws");
  assert.equal(cfg.AUTH_TOKEN, "band-auth-token");
  assert.equal(cfg.BROWSER_URL, "");
  assert.equal(cfg.SESSION_ENCRYPTION_KEY, "");

  assert.throws(
    () => validateEnv({ BAND_TRANSPORT: "ws", BOT_USER_NO: "123456", CHANNEL_IDS: "C-abc123" }),
    /AUTH_TOKEN/
  );
});

test("validateEnv accepts only a public HTTPS HEARTBEAT_URL and keeps it secret", () => {
  const cfg = validateEnv(browserEnv({ HEARTBEAT_URL: "https://hc-ping.com/private-token" }));
  assert.equal(cfg.HEARTBEAT_URL, "https://hc-ping.com/private-token");
  assert.equal(cfg.HEARTBEAT_PING_INTERVAL, 10 * 60 * 1000);
  assert.ok(getSecretValues(cfg).includes("https://hc-ping.com/private-token"));

  assert.equal(validateEnv(browserEnv()).HEARTBEAT_URL, "");
  for (const bad of [
    "http://hc-ping.com/private-token",
    "https://127.0.0.1/ping",
    "https://localhost/ping",
    "https://[::1]/ping",
    "https://user:pass@hc-ping.com/ping",
  ]) {
    assert.throws(() => validateEnv(browserEnv({ HEARTBEAT_URL: bad })), /HEARTBEAT_URL/, bad);
  }
});

test("validateEnv defaults CHANNEL_IDS to all chats (*) in puppeteer mode and allows ALERT_CHANNEL_ID", () => {
  const omitted = browserEnv({ ALERT_CHANNEL_ID: "C-alert1" });
  delete omitted.CHANNEL_IDS;
  const cfgOmitted = validateEnv(omitted);
  assert.deepEqual(cfgOmitted.CHANNEL_IDS, ["*"]);
  assert.equal(cfgOmitted.ALERT_CHANNEL_ID, "C-alert1");

  const cfgEmpty = validateEnv(browserEnv({ CHANNEL_IDS: "   ", ALERT_CHANNEL_ID: "C-alert2" }));
  assert.deepEqual(cfgEmpty.CHANNEL_IDS, ["*"]);
  assert.equal(cfgEmpty.ALERT_CHANNEL_ID, "C-alert2");

  const cfgSelected = validateEnv(browserEnv({ CHANNEL_IDS: "C-x3qr, C-xgRF, Cab1234" }));
  assert.deepEqual(cfgSelected.CHANNEL_IDS, ["C-x3qr", "C-xgRF", "Cab1234"]);

  assert.throws(
    () => validateEnv(validPhase1Env({ CHANNEL_IDS: "" })),
    /Missing required setting: CHANNEL_IDS/
  );
});
