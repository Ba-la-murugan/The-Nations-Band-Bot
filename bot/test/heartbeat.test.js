const test = require("node:test");
const assert = require("node:assert/strict");
const { createHeartbeat } = require("../src/heartbeat");

function createSilentLogger(entries = []) {
  return {
    entries,
    debug: (...a) => entries.push(["debug", a.join(" ")]),
    info: (...a) => entries.push(["info", a.join(" ")]),
    warn: (...a) => entries.push(["warn", a.join(" ")]),
    error: (...a) => entries.push(["error", a.join(" ")]),
  };
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("heartbeat pings the private URL without following redirects", async () => {
  const calls = [];
  const heartbeat = createHeartbeat({
    url: "https://hc-ping.com/private-token",
    logger: createSilentLogger(),
    now: () => 5000,
    fetch: async (url, options) => {
      calls.push({ url, options });
      return { ok: true };
    },
  });

  assert.equal(heartbeat.isConfigured(), true);
  assert.equal(await heartbeat.ping(), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://hc-ping.com/private-token");
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(heartbeat.getState().lastSuccessAt, 5000);
  assert.equal(heartbeat.getState().consecutiveFailures, 0);
});

test("heartbeat failures are counted and never log the private URL", async () => {
  const logs = [];
  const heartbeat = createHeartbeat({
    url: "https://hc-ping.com/private-token",
    logger: createSilentLogger(logs),
    fetch: async () => {
      throw new Error("network down");
    },
  });

  assert.equal(await heartbeat.ping(), false);
  assert.equal(await heartbeat.ping(), false);
  assert.equal(heartbeat.getState().consecutiveFailures, 2);

  const refused = createHeartbeat({
    url: "https://hc-ping.com/private-token",
    logger: createSilentLogger(),
    fetch: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(await refused.ping(), false);

  const text = logs.map((entry) => entry[1]).join(" ");
  assert.equal(text.includes("hc-ping.com"), false);
  assert.equal(text.includes("private-token"), false);
});

test("heartbeat does nothing at all without HEARTBEAT_URL", async () => {
  let called = false;
  const heartbeat = createHeartbeat({
    url: "",
    fetch: async () => {
      called = true;
      return { ok: true };
    },
  });

  assert.equal(heartbeat.isConfigured(), false);
  assert.equal(await heartbeat.ping(), false);
  heartbeat.start();
  heartbeat.stop();
  await flush();
  assert.equal(called, false);
});

test("heartbeat skips pings while unhealthy and resumes when healthy", async () => {
  const pending = new Map();
  let nextTimerId = 1;
  const calls = [];
  let healthy = false;

  const runNextTimer = () => {
    const entry = pending.entries().next();
    if (entry.done) return false;
    pending.delete(entry.value[0]);
    entry.value[1]();
    return true;
  };

  const heartbeat = createHeartbeat({
    url: "https://hc-ping.com/private-token",
    logger: createSilentLogger(),
    intervalMs: 1000,
    isHealthy: () => healthy,
    fetch: async () => {
      calls.push(1);
      return { ok: true };
    },
    setTimeout: (fn) => {
      const id = nextTimerId;
      nextTimerId += 1;
      pending.set(id, fn);
      return id;
    },
    clearTimeout: (id) => {
      pending.delete(id);
    },
  });

  heartbeat.start();
  await flush();
  assert.equal(calls.length, 0, "unhealthy start must not ping");
  assert.equal(pending.size, 1, "the next check is still scheduled");

  healthy = true;
  assert.equal(runNextTimer(), true);
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(pending.size, 1, "the loop keeps scheduling");

  heartbeat.stop();
  await flush();
  assert.equal(pending.size, 0, "a stopped heartbeat schedules nothing");
  assert.equal(runNextTimer(), false);
});
