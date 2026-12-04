// Zero-dependency static security-invariant checks for bot/src/, bot/migrations/, and compose.yaml.
// Enforces boundaries across env access, raw DB/browser clients, outbound fetch, dynamic execution,
// SQL safety, crypto randomness, HTML/CORS sinks, and least-privilege migration rules.

const fs = require("node:fs");
const path = require("node:path");

const botRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(botRoot, "..");
const srcRoot = path.resolve(botRoot, "src");
const migrationsRoot = path.resolve(botRoot, "migrations");
const composePath = path.resolve(repoRoot, "compose.yaml");

const FETCH_ALLOWED_FILES = new Set(["clash.js", "weight.js", "heartbeat.js"]);
const ENV_ALLOWED_FILES = new Set(["config.js"]);
const PG_ALLOWED_FILES = new Set(["store.js"]);
const PUPPETEER_ALLOWED_FILES = new Set(["transport/puppeteer.js"]);
const CRYPTO_FILES = new Set(["transport/session.js"]);

function collectJsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      results.push(full);
    }
  }
  return results.sort();
}

function collectSqlFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

function stripCommentsPreservingLines(source) {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      } else if (ch === "\n") {
        out += "\n";
      }
      continue;
    }

    if (inSingle || inDouble || inTemplate) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (inSingle && ch === "'") {
        inSingle = false;
      } else if (inDouble && ch === "\"") {
        inDouble = false;
      } else if (inTemplate && ch === "`") {
        inTemplate = false;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === "\"") inDouble = true;
    else if (ch === "`") inTemplate = true;

    out += ch;
  }

  return out;
}

function stripSqlComments(source) {
  return String(source)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/--[^\r\n]*/g, "");
}

function checkSource(rel, raw) {
  const violations = [];
  const code = stripCommentsPreservingLines(raw);
  const lines = code.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;

    if (/\beval\s*\(/.test(line) || /\bnew\s+Function\b/.test(line)) {
      violations.push(`${rel}:${lineNo} forbidden dynamic code execution (eval / new Function)`);
    }

    if (/['"](?:node:)?child_process['"]/.test(line)) {
      violations.push(`${rel}:${lineNo} forbidden child_process import`);
    }

    if (!PG_ALLOWED_FILES.has(rel) && /(?:require\s*\(\s*|from\s+)['"]pg['"]/.test(line)) {
      violations.push(`${rel}:${lineNo} raw pg import outside store.js`);
    }

    if (
      !PUPPETEER_ALLOWED_FILES.has(rel) &&
      /(?:require\s*\(\s*|from\s+)['"]puppeteer(?:-core)?['"]/.test(line)
    ) {
      violations.push(`${rel}:${lineNo} puppeteer import outside transport/puppeteer.js`);
    }

    if (!ENV_ALLOWED_FILES.has(rel) && /\bprocess\.env\b/.test(line)) {
      violations.push(`${rel}:${lineNo} direct process.env access outside config.js`);
    }

    if (
      !FETCH_ALLOWED_FILES.has(rel) &&
      (/\bfetch\s*\(/.test(line) || /\bglobalThis\.fetch\b/.test(line))
    ) {
      violations.push(`${rel}:${lineNo} raw fetch usage outside allowlisted HTTP clients`);
    }

    if (/redirect\s*:\s*["']follow["']/.test(line)) {
      violations.push(`${rel}:${lineNo} automatic redirect: "follow" is forbidden (use manual validation or error)`);
    }

    if (/\.(?:innerHTML|outerHTML)\s*=/.test(line) || /\bdocument\.write\s*\(/.test(line)) {
      violations.push(`${rel}:${lineNo} unsafe HTML sink (innerHTML / outerHTML / document.write)`);
    }

    if (/Access-Control-Allow-Origin['"]?\s*[:=,]\s*['"]\*/i.test(line)) {
      violations.push(`${rel}:${lineNo} wildcard CORS header Access-Control-Allow-Origin: * is forbidden`);
    }

    if (CRYPTO_FILES.has(rel) && /\bMath\.random\s*\(/.test(line)) {
      violations.push(`${rel}:${lineNo} Math.random() is forbidden in cryptographic code (use node:crypto)`);
    }

    if (/--single-process/.test(line)) {
      violations.push(`${rel}:${lineNo} Chromium --single-process flag is forbidden`);
    }

    if (/["'](?:SELECT|INSERT|UPDATE|DELETE)\b[^"']*["']\s*\+/i.test(line)) {
      violations.push(`${rel}:${lineNo} possible unparameterized SQL concatenation`);
    }
  }

  // Catch both single-line and multi-line template literals that interpolate into SQL statements.
  const templateSqlRe = /`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)\b[^`]*\$\{[^`]*`/gi;
  let match;
  while ((match = templateSqlRe.exec(code)) !== null) {
    const lineNo = code.slice(0, match.index).split(/\r?\n/).length;
    violations.push(`${rel}:${lineNo} possible unparameterized SQL template interpolation`);
  }

  return violations;
}

function checkMigrationSql(filename, raw) {
  const violations = [];
  const cleaned = stripSqlComments(raw);
  if (/\bGRANT\b/i.test(cleaned)) {
    violations.push(
      `migrations/${filename}: GRANT statements are forbidden in migrations (keep website grants in bot/db/site-user.sql)`
    );
  }
  return violations;
}

function checkCompose(raw) {
  const violations = [];
  const lines = String(raw).split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx].replace(/#.*$/, "");
    if (/--single-process/.test(line)) {
      violations.push(`compose.yaml:${idx + 1} Chromium --single-process flag is forbidden`);
    }
  }
  return violations;
}

function main() {
  const files = collectJsFiles(srcRoot);
  const sqlFiles = collectSqlFiles(migrationsRoot);
  const violations = [];

  for (const file of files) {
    const rel = path.relative(srcRoot, file).replace(/\\/g, "/");
    const raw = fs.readFileSync(file, "utf8");
    violations.push(...checkSource(rel, raw));
  }

  for (const sqlFile of sqlFiles) {
    const name = path.basename(sqlFile);
    const raw = fs.readFileSync(sqlFile, "utf8");
    violations.push(...checkMigrationSql(name, raw));
  }

  if (fs.existsSync(composePath)) {
    violations.push(...checkCompose(fs.readFileSync(composePath, "utf8")));
  }

  if (violations.length > 0) {
    console.error("Security invariant check failed:");
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `Security invariant check passed (${files.length} source files, ${sqlFiles.length} migrations verified).`
  );
}

if (require.main === module) {
  main();
}

module.exports = {
  checkSource,
  checkMigrationSql,
  checkCompose,
};
