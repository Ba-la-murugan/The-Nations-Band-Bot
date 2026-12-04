const test = require("node:test");
const assert = require("node:assert/strict");
const {
  checkSource,
  checkMigrationSql,
  checkCompose,
} = require("../scripts/check-security-invariants");

test("security invariant checker catches forbidden imports, env, fetch, SQL, crypto, and HTML sinks", () => {
  assert.ok(
    checkSource("router.js", 'const { Pool } = require("pg");').some((v) =>
      v.includes("raw pg import outside store.js")
    )
  );
  assert.deepEqual(checkSource("store.js", 'const { Pool } = require("pg");'), []);

  assert.ok(
    checkSource("index.js", 'const p = require("puppeteer-core");').some((v) =>
      v.includes("puppeteer import outside transport/puppeteer.js")
    )
  );
  assert.deepEqual(
    checkSource("transport/puppeteer.js", 'const p = require("puppeteer-core");'),
    []
  );

  assert.ok(
    checkSource("store.js", "fetch('https://example.com')").some((v) =>
      v.includes("raw fetch usage outside allowlisted HTTP clients")
    )
  );

  assert.ok(
    checkSource("router.js", "const x = process.env.SECRET;").some((v) =>
      v.includes("direct process.env access outside config.js")
    )
  );

  // Multi-line SQL template interpolation must be caught (not bypassed by newlines).
  const multilineSql = "pool.query(`\n  SELECT * FROM bot.clans\n  WHERE tag = '${tag}'\n`);";
  assert.ok(
    checkSource("store.js", multilineSql).some((v) =>
      v.includes("unparameterized SQL template interpolation")
    )
  );

  assert.ok(
    checkSource("transport/session.js", "const iv = Math.random();").some((v) =>
      v.includes("Math.random() is forbidden in cryptographic code")
    )
  );

  assert.ok(
    checkSource("health.js", 'res.setHeader("Access-Control-Allow-Origin", "*");').some((v) =>
      v.includes("wildcard CORS")
    )
  );

  assert.ok(
    checkSource("router.js", "el.innerHTML = userText;").some((v) =>
      v.includes("unsafe HTML sink")
    )
  );

  assert.ok(
    checkSource("clash.js", 'fetch(url, { redirect: "follow" })').some((v) =>
      v.includes('redirect: "follow" is forbidden')
    )
  );
});

test("security invariant checker blocks GRANT in migrations and --single-process in compose.yaml", () => {
  assert.ok(
    checkMigrationSql("003_bad.sql", "GRANT SELECT ON bot.band_session TO nations_site;").some((v) =>
      v.includes("GRANT statements are forbidden in migrations")
    )
  );
  assert.deepEqual(
    checkMigrationSql("001_ok.sql", "-- GRANT only in a comment\nCREATE TABLE bot.x (id INT);"),
    []
  );

  assert.ok(
    checkCompose('command:\n  - "--single-process"\n').some((v) =>
      v.includes("--single-process flag is forbidden")
    )
  );
  assert.deepEqual(checkCompose("# never --single-process\ninit: true\n"), []);
});
