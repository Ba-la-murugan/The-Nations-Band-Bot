// Zero-dependency static security-invariant checks for bot/src/.
// Enforces boundaries across env access, outbound fetch, dynamic execution, and SQL safety.

const fs = require("node:fs");
const path = require("node:path");

const srcRoot = path.resolve(__dirname, "../src");

const FETCH_ALLOWED_FILES = new Set(["store.js", "clash.js", "weight.js", "heartbeat.js"]);
const ENV_ALLOWED_FILES = new Set(["config.js"]);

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

function main() {
  const files = collectJsFiles(srcRoot);
  const violations = [];

  for (const file of files) {
    const rel = path.relative(srcRoot, file).replace(/\\/g, "/");
    const raw = fs.readFileSync(file, "utf8");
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
        violations.push(`${rel}:${lineNo} automatic redirect: "follow" is forbidden (use manual validation)`);
      }

      if (
        /`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)\b[^`]*\$\{/i.test(line) ||
        /["'](?:SELECT|INSERT|UPDATE|DELETE)\b[^"']*["']\s*\+/i.test(line)
      ) {
        violations.push(`${rel}:${lineNo} possible unparameterized SQL interpolation`);
      }
    }
  }

  if (violations.length > 0) {
    console.error("Security invariant check failed:");
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`Security invariant check passed (${files.length} source files verified).`);
}

main();
