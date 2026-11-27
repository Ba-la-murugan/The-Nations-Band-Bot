const test = require("node:test");
const assert = require("node:assert/strict");
const { validateEnv, validateCommandsConfig, getSecretValues } = require("../src/config");

function validPhase1Env(overrides = {}) {
  return {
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
      guide: "Guide info",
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
  assert.equal(cfg.D1_API_BASE_URL, "https://api.cloudflare.com/client/v4");
  assert.ok(getSecretValues(cfg).includes("band-auth-token"));
});

test("validateEnv rejects missing required settings, malformed admins, and bad ALERT_CHANNEL_ID", () => {
  assert.throws(() => validateEnv({ BOT_USER_NO: "1", CHANNEL_IDS: "C-1" }), /AUTH_TOKEN/);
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

  const phase2 = validateEnv(
    validPhase1Env({
      COC_API_TOKEN: "coc-tok",
      D1_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      D1_DATABASE_ID: "11111111-2222-3333-4444-555555555555",
      D1_API_TOKEN: "cf-d1-token",
    }),
    { requirePhase2: true }
  );
  assert.equal(phase2.D1_ACCOUNT_ID, "0123456789abcdef0123456789abcdef");
});

test("validateCommandsConfig accepts valid content and catches missing text, bad links, and bad spots", () => {
  assert.doesNotThrow(() => validateCommandsConfig(validCommands()));

  const missingGuide = validCommands();
  delete missingGuide.responses.guide;
  assert.throws(() => validateCommandsConfig(missingGuide), /responses\.guide/);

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
