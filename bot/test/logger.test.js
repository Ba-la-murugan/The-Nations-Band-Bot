const test = require("node:test");
const assert = require("node:assert/strict");
const { Writable } = require("node:stream");
const { createLogger } = require("../src/logger");

function makeCaptureStream() {
  const lines = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString("utf8"));
      cb();
    },
  });
  return { stream, lines };
}

test("logger redacts all configured secrets, URL-encoded secrets, and Bearer/JSON tokens", () => {
  const out = makeCaptureStream();
  const err = makeCaptureStream();
  const logger = createLogger({
    level: "DEBUG",
    secrets: [
      "tok+with/special=chars",
      "coc-api-secret-key",
      "d1-secret-token",
      "https://docs.google.com/spreadsheets/d/secret123/export?format=csv",
    ],
    stdout: out.stream,
    stderr: err.stream,
    now: () => "2026-12-01T00:00:00.000Z",
  });

  logger.info("Using token tok+with/special=chars and", encodeURIComponent("tok+with/special=chars"));
  logger.error(new Error("Request failed to https://docs.google.com/spreadsheets/d/secret123/export?format=csv"));
  logger.warn("Header Authorization: Bearer abc.def_123 and {\"sid\":\"live-sid-999\"}");
  logger.debug("Key leaked: coc-api-secret-key and d1-secret-token");

  const all = [...out.lines, ...err.lines].join("");
  assert.equal(all.includes("tok+with/special=chars"), false);
  assert.equal(all.includes(encodeURIComponent("tok+with/special=chars")), false);
  assert.equal(all.includes("coc-api-secret-key"), false);
  assert.equal(all.includes("d1-secret-token"), false);
  assert.equal(all.includes("secret123"), false);
  assert.equal(all.includes("abc.def_123"), false);
  assert.equal(all.includes("live-sid-999"), false);
  assert.ok(all.includes("[REDACTED]"));
});

test("logger strips newlines and control characters to prevent log injection", () => {
  const out = makeCaptureStream();
  const err = makeCaptureStream();
  const logger = createLogger({
    level: "INFO",
    stdout: out.stream,
    stderr: err.stream,
    now: () => "2026-12-01T00:00:00.000Z",
  });

  logger.info("hello\r\n[ERROR] forged line\x07!");
  assert.equal(out.lines.length, 1);
  assert.equal(out.lines[0], "[2026-12-01T00:00:00.000Z] [INFO] hello [ERROR] forged line!\n");
});

test("logger respects LOG_LEVEL filtering", () => {
  const out = makeCaptureStream();
  const err = makeCaptureStream();
  const logger = createLogger({
    level: "WARN",
    stdout: out.stream,
    stderr: err.stream,
  });

  logger.debug("skip debug");
  logger.info("skip info");
  logger.warn("keep warn");
  logger.error("keep error");

  assert.equal(out.lines.length, 0);
  assert.equal(err.lines.length, 2);
});

test("logger redacts escaped JSON tokens, lowercase percent-encoded secrets, and ignores process.env.LOG_LEVEL", () => {
  const prevLevel = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = "DEBUG";
  try {
    const out = makeCaptureStream();
    const err = makeCaptureStream();
    const secret = "tok+with/special=chars";
    const logger = createLogger({
      secrets: [secret],
      stdout: out.stream,
      stderr: err.stream,
    });

    logger.debug("should not appear under default INFO level");
    logger.info(
      'payload \\"sid\\":\\"escaped-sid-secret\\" and \\"authTokenValue\\":\\"escaped-auth-secret\\"'
    );
    logger.info("lower encoded", encodeURIComponent(secret).toLowerCase());

    const stdoutText = out.lines.join("");
    assert.equal(stdoutText.includes("should not appear"), false);
    assert.equal(stdoutText.includes("escaped-sid-secret"), false);
    assert.equal(stdoutText.includes("escaped-auth-secret"), false);
    assert.equal(stdoutText.includes(encodeURIComponent(secret).toLowerCase()), false);
    assert.ok(stdoutText.includes("[REDACTED]"));
  } finally {
    if (prevLevel === undefined) {
      delete process.env.LOG_LEVEL;
    } else {
      process.env.LOG_LEVEL = prevLevel;
    }
  }
});

test("logger redacts Postgres credentials and Cookie headers, and getSecretValues extracts DB password", () => {
  const { getSecretValues } = require("../src/config");
  const out = makeCaptureStream();
  const err = makeCaptureStream();
  const secrets = getSecretValues({
    DATABASE_URL: "postgres://nations_bot:s3cr3t%21pass@db:5432/nations",
  });
  const logger = createLogger({ secrets, stdout: out.stream, stderr: err.stream });

  logger.warn("connect failed for postgres://other_user:inlinepass99@db:5432/nations");
  logger.warn("password was s3cr3t!pass");
  logger.warn("header Cookie: band_session=abc123; Set-Cookie: sid=xyz789");

  const errText = err.lines.join("");
  assert.equal(errText.includes("inlinepass99"), false);
  assert.equal(errText.includes("s3cr3t!pass"), false);
  assert.equal(errText.includes("abc123"), false);
  assert.equal(errText.includes("xyz789"), false);
});
