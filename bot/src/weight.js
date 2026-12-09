// Downloads the war weight sheet (CSV/TSV) and checks Master 1 counted members (SPECS S11, FR-18, SECURITY T13).

const dns = require("node:dns");
const net = require("node:net");
const { normalizeTag } = require("./clash");
const { StoreUnavailableError } = require("./store");
const { getCountedMembers, sanitizeClanDisplayName } = require("./cwl/rules");
const { readMaster1ThSetting } = require("./cwl/watcher");
const { validatePublicHttpsUrl, isDisallowedPublicHostname } = require("./config");

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_SHEET_BYTES = 2 * 1024 * 1024;
const MAX_MISSING_LINES = 30;
const MAX_REDIRECTS = 5;
const UNRANKED_LEAGUE = "Unranked";

function extractTagFromCell(rawCell) {
  if (typeof rawCell !== "string") return null;
  const trimmed = rawCell.replace(/^\uFEFF/, "").trim();
  if (!trimmed || trimmed.length > 512) return null;

  // Require explicit # prefix so numeric war weights (e.g. 200, 888) and words never fake tags.
  if (trimmed.startsWith("#")) {
    return normalizeTag(trimmed);
  }

  if (trimmed.includes("://") || trimmed.includes("?")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        const paramTag = parsed.searchParams.get("tag");
        return paramTag ? normalizeTag(paramTag) : null;
      }
    } catch {
      return null;
    }
  }

  return null;
}

function detectDelimiter(text, contentType = "") {
  const ct = typeof contentType === "string" ? contentType.toLowerCase() : "";
  if (ct.includes("tab-separated-values") || ct.includes("text/tsv")) {
    return "\t";
  }

  const firstLineEnd = text.indexOf("\n");
  const sample = (firstLineEnd === -1 ? text : text.slice(0, firstLineEnd)).replace(/\r$/, "");
  let commas = 0;
  let tabs = 0;
  let inQuotes = false;

  for (let i = 0; i < sample.length; i += 1) {
    const ch = sample[i];
    if (ch === "\"") {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ",") commas += 1;
      else if (ch === "\t") tabs += 1;
    }
  }

  return tabs > commas ? "\t" : ",";
}

function parseSpreadsheetTags(text, contentType = "") {
  if (typeof text !== "string" || text.length === 0) {
    return new Set();
  }

  const cleaned = text.replace(/^\uFEFF/, "");
  const trimmedStart = cleaned.trimStart().toLowerCase();
  const normalizedCt = typeof contentType === "string" ? contentType.toLowerCase() : "";
  if (
    normalizedCt.includes("text/html") ||
    trimmedStart.startsWith("<!doctype html") ||
    trimmedStart.startsWith("<html")
  ) {
    throw new Error("html_response");
  }

  const delimiter = detectDelimiter(cleaned, contentType);
  const tags = new Set();
  let cell = "";
  let inQuotes = false;

  function flushCell() {
    const tag = extractTagFromCell(cell);
    if (tag) tags.add(tag);
    cell = "";
  }

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (cleaned[i + 1] === "\"") {
          cell += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === "\"" && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter || ch === "\n" || ch === "\r") {
      flushCell();
      if (ch === "\r" && cleaned[i + 1] === "\n") {
        i += 1;
      }
    } else {
      cell += ch;
    }
  }

  flushCell();
  return tags;
}

async function readResponseTextBounded(res, maxBytes, controller) {
  const rawLength =
    res && res.headers && typeof res.headers.get === "function"
      ? res.headers.get("content-length")
      : null;
  if (rawLength !== null && rawLength !== "") {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      if (res.body && typeof res.body.cancel === "function") {
        await res.body.cancel().catch(() => {});
      }
      throw new Error("too_large");
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        if (controller) controller.abort();
        await reader.cancel().catch(() => {});
        throw new Error("too_large");
      }
      chunks.push(buf);
    }

    return Buffer.concat(chunks, totalBytes).toString("utf8");
  }

  if (typeof res.arrayBuffer === "function") {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error("too_large");
    }
    return Buffer.from(ab).toString("utf8");
  }

  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error("too_large");
  }
  return text;
}

function createWeightChecker(deps = {}) {
  const weightListUrl =
    typeof deps.weightListUrl === "string" ? deps.weightListUrl.trim() : "";
  const store = deps.store;
  const getCachedClan = deps.getCachedClan || (() => null);
  const logger = deps.logger || require("./logger");
  const fetchFn = deps.fetch || globalThis.fetch;
  const dnsLookup =
    typeof deps.dnsLookup === "function"
      ? deps.dnsLookup
      : deps.fetch
        ? null
        : (host) => dns.promises.lookup(host, { all: true });
  const timeoutMs =
    typeof deps.timeoutMs === "number" && deps.timeoutMs > 0
      ? deps.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxBytes =
    typeof deps.maxBytes === "number" && deps.maxBytes > 0
      ? deps.maxBytes
      : MAX_SHEET_BYTES;
  const getMaster1Th =
    deps.getMaster1Th || (() => readMaster1ThSetting(store));

  async function assertSafeRedirectUrl(rawUrl) {
    let checked;
    try {
      checked = validatePublicHttpsUrl(rawUrl, "WEIGHT_LIST_URL");
      if (!checked) throw new Error("empty_url");
    } catch {
      logger.warn("War weight list download failed (non-HTTPS or unsafe redirect).");
      throw new Error("insecure_redirect");
    }

    if (dnsLookup) {
      const host = new URL(checked).hostname.replace(/^\[|\]$/g, "");
      if (net.isIP(host) === 0) {
        let records;
        try {
          records = await dnsLookup(host);
        } catch {
          logger.warn("War weight list download failed (DNS lookup failed).");
          throw new Error("insecure_redirect");
        }
        const list = Array.isArray(records) ? records : records ? [records] : [];
        if (list.length === 0) {
          logger.warn("War weight list download failed (DNS returned no addresses).");
          throw new Error("insecure_redirect");
        }
        for (const rec of list) {
          const addr = typeof rec === "string" ? rec : rec && rec.address;
          if (!addr || isDisallowedPublicHostname(addr)) {
            logger.warn("War weight list download failed (hostname resolved to non-public address).");
            throw new Error("insecure_redirect");
          }
        }
      }
    }

    return checked;
  }

  async function downloadSheetTags() {
    if (typeof fetchFn !== "function") {
      throw new Error("fetch_unavailable");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let currentUrl = await assertSafeRedirectUrl(weightListUrl);
      let res = null;

      for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
        res = await fetchFn(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
        });

        if (res && res.status >= 300 && res.status < 400) {
          if (res.body && typeof res.body.cancel === "function") {
            await res.body.cancel().catch(() => {});
          }
          const location =
            res.headers && typeof res.headers.get === "function"
              ? res.headers.get("location")
              : "";
          if (!location) {
            logger.warn("War weight list download failed (non-HTTPS or unsafe redirect).");
            throw new Error("insecure_redirect");
          }
          if (hops === MAX_REDIRECTS) {
            logger.warn("War weight list download failed (too many redirects).");
            throw new Error("too_many_redirects");
          }
          let resolvedLocation;
          try {
            resolvedLocation = new URL(location, currentUrl).toString();
          } catch {
            logger.warn("War weight list download failed (non-HTTPS or unsafe redirect).");
            throw new Error("insecure_redirect");
          }
          currentUrl = await assertSafeRedirectUrl(resolvedLocation);
          continue;
        }
        break;
      }

      if (!res || !res.ok) {
        const status = res && typeof res.status === "number" ? res.status : "unknown";
        logger.warn(`War weight list download failed (HTTP ${status}).`);
        throw new Error("http_error");
      }

      if (typeof res.url === "string" && res.url.length > 0) {
        try {
          validatePublicHttpsUrl(res.url, "WEIGHT_LIST_URL");
        } catch {
          if (res.body && typeof res.body.cancel === "function") {
            await res.body.cancel().catch(() => {});
          }
          logger.warn("War weight list download failed (non-HTTPS or unsafe redirect).");
          throw new Error("insecure_redirect");
        }
      }

      const contentType =
        res.headers && typeof res.headers.get === "function"
          ? res.headers.get("content-type") || ""
          : "";
      const bodyText = await readResponseTextBounded(res, maxBytes, controller);
      return parseSpreadsheetTags(bodyText, contentType);
    } catch (err) {
      if (err && err.name === "AbortError") {
        logger.warn("War weight list download failed (timeout).");
      } else if (err && err.message === "too_large") {
        logger.warn("War weight list download failed (exceeds 2 MB limit).");
      } else if (err && err.message === "html_response") {
        logger.warn("War weight list download failed (received HTML instead of CSV/TSV).");
      } else if (
        !err ||
        (err.message !== "http_error" &&
          err.message !== "insecure_redirect" &&
          err.message !== "too_many_redirects")
      ) {
        // Never include WEIGHT_LIST_URL or err.message in logs in case fetch error embeds URL.
        logger.warn("War weight list download failed (network error).");
      }
      throw new Error("download_failed");
    } finally {
      clearTimeout(timer);
    }
  }

  async function handleCheckWeight({ userNo } = {}) {
    if (!weightListUrl) {
      return "The war weight list is not set up.";
    }

    const hasConfiguredStore = Boolean(
      store &&
        ((typeof store.isConfigured === "function" && store.isConfigured()) ||
          (!store.isConfigured && typeof store.listClans === "function"))
    );

    let listedClans = [];
    if (hasConfiguredStore) {
      try {
        listedClans = await store.listClans();
      } catch (err) {
        if (err instanceof StoreUnavailableError) {
          return "The clan list is not available right now.";
        }
        throw err;
      }
      if (listedClans.length === 0) {
        return "No CWL clans are listed yet.";
      }
    }

    let sheetTags;
    try {
      sheetTags = await downloadSheetTags();
    } catch {
      return "The war weight list cannot be read right now.";
    }

    if (sheetTags.size === 0) {
      return "The war weight list has no player tags yet.";
    }

    if (!hasConfiguredStore) {
      return "No CWL clans are listed yet.";
    }

    let cachedCount = 0;
    const master1Th = await getMaster1Th();
    const seenMemberTags = new Set();
    const missing = [];

    for (const listed of listedClans) {
      const cached = getCachedClan(listed.tag);
      if (!cached || !cached.clan) continue;
      cachedCount += 1;

      if (cached.clan.warLeague && cached.clan.warLeague !== UNRANKED_LEAGUE) continue;

      const counted = getCountedMembers(cached.clan, master1Th);
      for (const member of counted) {
        if (seenMemberTags.has(member.tag)) continue;
        seenMemberTags.add(member.tag);

        if (!sheetTags.has(member.tag)) {
          const safeName = sanitizeClanDisplayName(member.name) || member.tag;
          missing.push({ name: safeName, tag: member.tag });
        }
      }
    }

    if (cachedCount === 0) {
      return "No game data for the CWL clans yet. Try again in a minute.";
    }

    logger.info(`Admin ${userNo} ran !checkweight: ${missing.length} missing player(s).`);

    if (missing.length === 0) {
      return "Everyone in the Unranked CWL clans is on the list.";
    }

    const lines = ["Not on the war weight list:"];
    const shown = missing.slice(0, MAX_MISSING_LINES);
    for (const player of shown) {
      lines.push(`${player.name} (${player.tag})`);
    }
    if (missing.length > MAX_MISSING_LINES) {
      lines.push(`and ${missing.length - MAX_MISSING_LINES} more`);
    }
    return lines.join("\n");
  }

  return {
    handleCheckWeight,
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MAX_SHEET_BYTES,
  MAX_MISSING_LINES,
  extractTagFromCell,
  parseSpreadsheetTags,
  createWeightChecker,
};
