const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ClashApiError,
  normalizeTag,
  createClashClient,
} = require("../src/clash");

function createSilentLogger(captured = []) {
  return {
    debug: (...a) => captured.push({ level: "DEBUG", text: a.join(" ") }),
    info: (...a) => captured.push({ level: "INFO", text: a.join(" ") }),
    warn: (...a) => captured.push({ level: "WARN", text: a.join(" ") }),
    error: (...a) => captured.push({ level: "ERROR", text: a.join(" ") }),
  };
}

function sampleClanPayload(overrides = {}) {
  return {
    tag: "#2PYLQGRJ",
    name: "Nations\nAlpha",
    type: "open",
    description: "FWA & CWL\r\nstarted",
    warLeague: { id: 48000016, name: "Master League I" },
    badgeUrls: { small: "https://api-assets.clashofclans.com/badges/64/test-alpha.png" },
    clanLevel: 25,
    extraUntrustedField: "should-not-be-returned",
    memberList: [
      {
        tag: "#9UVCJ890",
        name: "LeaderOne",
        role: "leader",
        townHallLevel: 18,
        donations: 999,
      },
      {
        tag: "#8PQLY029",
        name: "Member\u0007Two",
        role: "member",
        townHallLevel: 18,
      },
    ],
    ...overrides,
  };
}

test("normalizeTag uppercases, converts O to 0, adds #, and rejects invalid tags", () => {
  assert.equal(normalizeTag("2pylqgro"), "#2PYLQGR0");
  assert.equal(normalizeTag(" #2pylqgrj "), "#2PYLQGRJ");
  assert.equal(normalizeTag("#AB"), null);
  assert.equal(normalizeTag("#2PYLQGRJ12345"), null);
  assert.equal(normalizeTag("https://evil.example"), null);
  assert.equal(normalizeTag(123), null);
});

test("clash client fetches clan and CWL group with fixed proxy URL, Bearer key, and minimal fields", async () => {
  const calls = [];
  const client = createClashClient({
    config: {
      COC_API_BASE_URL: "https://cocproxy.royaleapi.dev/v1",
      COC_API_TOKEN: "secret-coc-key-123",
    },
    logger: createSilentLogger(),
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/currentwar/leaguegroup")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              state: "inWar",
              season: "2026-12-01",
              clans: [{ tag: "#2PYLQGRJ" }],
              rounds: [],
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return sampleClanPayload();
        },
      };
    },
  });

  assert.equal(client.isConfigured(), true);
  const clan = await client.getClan("2pylqgrj");
  assert.deepEqual(clan, {
    tag: "#2PYLQGRJ",
    name: "Nations Alpha",
    type: "open",
    description: "FWA & CWL  started",
    warLeague: "Master League I",
    badgeUrl: "https://api-assets.clashofclans.com/badges/64/test-alpha.png",
    members: [
      { tag: "#9UVCJ890", name: "LeaderOne", role: "leader", townHallLevel: 18 },
      { tag: "#8PQLY029", name: "Member Two", role: "member", townHallLevel: 18 },
    ],
  });
  assert.equal(clan.extraUntrustedField, undefined);

  const group = await client.getCwlGroup("#2PYLQGRJ");
  assert.deepEqual(group, { state: "inWar", season: "2026-12" });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://cocproxy.royaleapi.dev/v1/clans/%232PYLQGRJ");
  assert.equal(
    calls[1].url,
    "https://cocproxy.royaleapi.dev/v1/clans/%232PYLQGRJ/currentwar/leaguegroup"
  );
  assert.equal(calls[0].options.headers.Authorization, "Bearer secret-coc-key-123");
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(calls[1].options.redirect, "error");
});

test("clash client treats 404 (and notInWar) for CWL group and 404 for clan as null", async () => {
  let mode = "404";
  const client = createClashClient({
    config: { COC_API_TOKEN: "secret-coc-key-123" },
    logger: createSilentLogger(),
    fetch: async () => {
      if (mode === "404") {
        return { ok: false, status: 404, async json() { return { reason: "notFound" }; } };
      }
      return { ok: true, status: 200, async json() { return { state: "notInWar" }; } };
    },
  });

  assert.equal(await client.getClan("#2PYLQGRJ"), null);
  assert.equal(await client.getCwlGroup("#2PYLQGRJ"), null);

  mode = "notInWar";
  assert.equal(await client.getCwlGroup("#2PYLQGRJ"), null);
});

test("clash client stops slow requests at timeout, rejects bad shapes/HTTP/JSON, and never leaks token", async () => {
  const logs = [];
  const token = "super-secret-coc-token";
  let mode = "timeout";

  const client = createClashClient({
    config: { COC_API_TOKEN: token },
    logger: createSilentLogger(logs),
    timeoutMs: 25,
    fetch: async (_url, opts) => {
      if (mode === "timeout") {
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () => {
            const err = new Error(`Aborted with ${token}`);
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      if (mode === "http503") {
        return { ok: false, status: 503, async json() { return {}; } };
      }
      if (mode === "badJson") {
        return { ok: true, status: 200, async json() { throw new SyntaxError(`bad ${token}`); } };
      }
      if (mode === "badClan") {
        return {
          ok: true,
          status: 200,
          async json() {
            return sampleClanPayload({ memberList: [{ tag: "#9UVCJ890", name: "X", role: "member", townHallLevel: "18" }] });
          },
        };
      }
      if (mode === "badGroup") {
        return {
          ok: true,
          status: 200,
          async json() {
            return { state: "inWar", season: "December" };
          },
        };
      }
      throw new Error(`network fail ${token}`);
    },
  });

  for (const nextMode of ["timeout", "http503", "badJson", "badClan", "network"]) {
    mode = nextMode;
    await assert.rejects(() => client.getClan("#2PYLQGRJ"), (err) => {
      assert.ok(err instanceof ClashApiError);
      assert.equal(err.message.includes(token), false);
      return true;
    });
  }

  mode = "badGroup";
  await assert.rejects(() => client.getCwlGroup("#2PYLQGRJ"), ClashApiError);

  await assert.rejects(() => client.getClan("bad!tag"), TypeError);

  const unconfigured = createClashClient({ config: {}, logger: createSilentLogger() });
  assert.equal(unconfigured.isConfigured(), false);
  await assert.rejects(() => unconfigured.getClan("#2PYLQGRJ"), ClashApiError);

  for (const entry of logs) {
    assert.equal(entry.text.includes(token), false);
  }
});
