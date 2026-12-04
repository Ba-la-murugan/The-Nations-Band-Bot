// Secret-redacting, single-line logger for the Nations BAND Bot.
// Strips control characters/line breaks to prevent log forging (IO-4)
// and redacts configured secrets and bearer/session patterns (NFR-05).

const LEVELS = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
};

const CONTROL_AND_NEWLINES_RE = /[\r\n]+/g;
const REMAINING_CONTROL_RE = /[\u0000-\u001f\u007f]/g;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;
const SID_JSON_RE = /(\\?"sid\\?"\s*:\s*\\?")[^"\\]+(\\?")/gi;
const AUTH_TKN_JSON_RE = /(\\?"authTokenValue\\?"\s*:\s*\\?")[^"\\]+(\\?")/gi;
const PG_CREDS_RE = /(postgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s/]+(@)/gi;
const COOKIE_HDR_RE = /\b((?:Set-)?Cookie\s*:\s*)[^\r\n;]+/gi;

function normalizeLevel(level) {
  if (typeof level !== "string") return "INFO";
  const upper = level.trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(LEVELS, upper) ? upper : "INFO";
}

function buildSecretVariants(secrets) {
  const variants = new Set();
  for (const raw of secrets) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length < 4) continue;
    variants.add(trimmed);

    try {
      const encoded = encodeURIComponent(trimmed);
      if (encoded.length >= 4 && encoded !== trimmed) {
        variants.add(encoded);
        const lowerEncoded = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
        if (lowerEncoded !== encoded) variants.add(lowerEncoded);
      }
    } catch {
      // Ignore malformed URI sequences.
    }

    const jsonEscaped = JSON.stringify(trimmed).slice(1, -1);
    if (jsonEscaped.length >= 4 && jsonEscaped !== trimmed) variants.add(jsonEscaped);
  }
  return Array.from(variants).sort((a, b) => b.length - a.length);
}

function formatArg(arg) {
  if (arg instanceof Error) {
    return arg.message ? `${arg.name || "Error"}: ${arg.message}` : String(arg);
  }
  if (typeof arg === "string") return arg;
  if (arg === null || arg === undefined || typeof arg === "number" || typeof arg === "boolean") {
    return String(arg);
  }
  try {
    return JSON.stringify(arg);
  } catch {
    return "[unserializable]";
  }
}

function createLogger(options = {}) {
  let currentLevel = normalizeLevel(options.level);
  let secretVariants = buildSecretVariants(options.secrets || []);
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const nowFn = options.now || (() => new Date().toISOString());

  function setLevel(level) {
    currentLevel = normalizeLevel(level);
  }

  function setSecrets(secrets) {
    secretVariants = buildSecretVariants(Array.isArray(secrets) ? secrets : []);
  }

  function sanitize(text) {
    let clean = String(text)
      .replace(CONTROL_AND_NEWLINES_RE, " ")
      .replace(REMAINING_CONTROL_RE, "");

    for (const secret of secretVariants) {
      if (clean.includes(secret)) {
        clean = clean.replaceAll(secret, "[REDACTED]");
      }
    }

    clean = clean
      .replace(BEARER_RE, "$1 [REDACTED]")
      .replace(SID_JSON_RE, "$1[REDACTED]$2")
      .replace(AUTH_TKN_JSON_RE, "$1[REDACTED]$2")
      .replace(PG_CREDS_RE, "$1[REDACTED]$2")
      .replace(COOKIE_HDR_RE, "$1[REDACTED]");

    return clean;
  }

  function write(levelName, args) {
    if (LEVELS[levelName] < LEVELS[currentLevel]) return;
    const message = sanitize(args.map(formatArg).join(" "));
    const line = `[${nowFn()}] [${levelName}] ${message}\n`;
    const target = LEVELS[levelName] >= LEVELS.WARN ? stderr : stdout;
    target.write(line);
  }

  return {
    setLevel,
    setSecrets,
    sanitize,
    debug: (...args) => write("DEBUG", args),
    info: (...args) => write("INFO", args),
    warn: (...args) => write("WARN", args),
    error: (...args) => write("ERROR", args),
  };
}

const defaultLogger = createLogger();

module.exports = {
  LEVELS,
  createLogger,
  setLevel: defaultLogger.setLevel,
  setSecrets: defaultLogger.setSecrets,
  sanitize: defaultLogger.sanitize,
  debug: defaultLogger.debug,
  info: defaultLogger.info,
  warn: defaultLogger.warn,
  error: defaultLogger.error,
};
