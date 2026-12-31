// CWL clan list commands: !addclan, !removeclan, and !cwlclans (SPECS S4, S9, FR-07 to FR-09).

const { normalizeTag, ClashApiError } = require("../clash");
const { StoreUnavailableError } = require("../store");
const { formatIst } = require("../health");
const {
  sanitizeClanDisplayName,
  getCwlMonth,
  formatLeagueLabel,
  calculateSpots,
  evaluateClanState,
} = require("./rules");
const { readMaster1ThSetting, mapWithConcurrency } = require("./watcher");

const MAX_CLANS = 20;
const MAX_TOKENS_PER_CMD = 20;
const ADD_CLAN_CONCURRENCY = 4;
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const DIGITS_RE = /^\d+$/;

const LEAGUE_ORDER = Object.freeze({
  "Legend League": 1,
  "Titan League I": 2,
  "Titan League II": 3,
  "Titan League III": 4,
  "Champion League I": 5,
  "Champion League II": 6,
  "Champion League III": 7,
  "Master League I": 8,
  "Master League II": 9,
  "Master League III": 10,
  "Crystal League I": 11,
  "Crystal League II": 12,
  "Crystal League III": 13,
  "Gold League I": 14,
  "Gold League II": 15,
  "Gold League III": 16,
  "Silver League I": 17,
  "Silver League II": 18,
  "Silver League III": 19,
  "Bronze League I": 20,
  "Bronze League II": 21,
  "Bronze League III": 22,
  Unranked: 23,
});

const sanitizeDisplayName = sanitizeClanDisplayName;

// Extracts a clan tag from either a raw tag (#2PYLQGRJ / 2pylqgrj) or a Clash link
// (?tag=...). Never fetches or opens user-supplied URLs (SECURITY T6).
function extractTagInput(rawToken) {
  if (typeof rawToken !== "string") return null;
  const token = rawToken.trim();
  if (!token || token.length > 512) return null;

  if (token.includes("://") || token.includes("?")) {
    let parsed;
    try {
      parsed = new URL(token);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    const rawTag = parsed.searchParams.get("tag");
    return rawTag ? normalizeTag(rawTag) : null;
  }

  if (token.toLowerCase().startsWith("tag=")) {
    return normalizeTag(token.slice(4));
  }

  return normalizeTag(token);
}

function getLeagueRank(warLeague) {
  return Object.prototype.hasOwnProperty.call(LEAGUE_ORDER, warLeague)
    ? LEAGUE_ORDER[warLeague]
    : 24;
}

function sortClansForDisplay(clans, getLeagueForTag = () => "") {
  return clans.slice().sort((a, b) => {
    const rankA = getLeagueRank(getLeagueForTag(a.tag));
    const rankB = getLeagueRank(getLeagueForTag(b.tag));
    if (rankA !== rankB) return rankA - rankB;
    if (a.addedAt !== b.addedAt) return a.addedAt - b.addedAt;
    return a.tag.localeCompare(b.tag);
  });
}

function tokenizeArgs(argsText) {
  if (typeof argsText !== "string") return [];
  const trimmed = argsText.trim();
  if (!trimmed) return [];
  return trimmed.split(/\s+/);
}

function createClansHandler(deps = {}) {
  const store = deps.store;
  const clash = deps.clash;
  const logger = deps.logger || require("../logger");
  const nowFn = deps.now || Date.now;
  const leagueSpots = deps.leagueSpots || {};
  const getCachedClan = deps.getCachedClan || (() => null);
  const getLeagueForTag =
    deps.getLeagueForTag || ((tag) => getCachedClan(tag)?.clan?.warLeague || "");
  const getMaster1Th =
    deps.getMaster1Th || (() => readMaster1ThSetting(store, logger));

  let clanListQueue = Promise.resolve();
  function withClanListLock(fn) {
    const run = clanListQueue.then(fn, fn);
    clanListQueue = run.catch(() => {});
    return run;
  }

  const ADD_USAGE = [
    "Usage: !addclan <tag or link> [<tag or link> ...]",
    "Example: !addclan #2PYLQGRJ",
  ].join("\n");

  const REMOVE_USAGE = [
    "Usage: !removeclan <number or tag> [<number or tag> ...]",
    "Example: !removeclan 2 3",
  ].join("\n");

  async function handleAddClan({ argsText, userNo }) {
    const tokens = tokenizeArgs(argsText);
    if (tokens.length === 0) return ADD_USAGE;
    if (tokens.length > MAX_TOKENS_PER_CMD) {
      return `Cannot add more than ${MAX_TOKENS_PER_CMD} clans at once. Nothing was saved.`;
    }

    // Validate every tag before touching Clash API or the database (SPECS S4).
    const parsedTags = [];
    for (const token of tokens) {
      const tag = extractTagInput(token);
      if (!tag) {
        return ADD_USAGE;
      }
      parsedTags.push(tag);
    }

    return withClanListLock(async () => {
      let existingClans;
      try {
        existingClans = await store.listClans();
      } catch (err) {
        if (err instanceof StoreUnavailableError) {
          return "Nothing was saved: database is not available right now.";
        }
        throw err;
      }

      if (existingClans.length >= MAX_CLANS) {
        return `Cannot add clans: the list already holds the maximum of ${MAX_CLANS} clans.`;
      }

      const existingTags = new Set(existingClans.map((c) => c.tag));
      const seenInCommand = new Set();
      const results = new Array(parsedTags.length);
      const lookupTargets = [];

      for (let i = 0; i < parsedTags.length; i++) {
        const tag = parsedTags[i];
        if (existingTags.has(tag) || seenInCommand.has(tag)) {
          results[i] = { type: "skip", tag, reason: "already listed" };
          continue;
        }
        seenInCommand.add(tag);
        lookupTargets.push({ index: i, tag });
      }

      const lookups = await mapWithConcurrency(
        lookupTargets,
        ADD_CLAN_CONCURRENCY,
        async ({ index, tag }) => {
          let clanData;
          try {
            clanData = await clash.getClan(tag);
          } catch (err) {
            if (err instanceof ClashApiError) {
              return { index, type: "skip", tag, reason: "could not check right now" };
            }
            throw err;
          }

          if (!clanData) {
            return { index, type: "skip", tag, reason: "not found" };
          }

          const displayName = sanitizeDisplayName(clanData.name) || clanData.tag;
          return {
            index,
            type: "add",
            tag: clanData.tag,
            name: displayName,
            league: clanData.warLeague,
          };
        }
      );

      const clansToSave = [];
      for (const item of lookups) {
        results[item.index] = item;
        if (item.type === "add") {
          clansToSave.push({ tag: item.tag, name: item.name });
        }
      }

      if (existingClans.length + clansToSave.length > MAX_CLANS) {
        return `Cannot add ${clansToSave.length} clan(s): the list holds at most ${MAX_CLANS} clans (${existingClans.length}/${MAX_CLANS} used). Nothing was saved.`;
      }

      if (clansToSave.length > 0) {
        try {
          await store.addClans(clansToSave, userNo);
          logger.info(`Admin ${userNo} added ${clansToSave.length} CWL clan(s).`);
        } catch (err) {
          if (err instanceof StoreUnavailableError) {
            return "Nothing was saved: database is not available right now.";
          }
          throw err;
        }
      }

      return results
        .map((item) =>
          item.type === "add"
            ? `Added: ${item.name} (${item.league})`
            : `Skipped: ${item.tag} (${item.reason})`
        )
        .join("\n");
    });
  }

  const STARTED_USAGE = [
    "Usage: !cwlstarted <number or tag> [<number or tag> ...]",
    "Example: !cwlstarted 1 #2PYLQGRJ",
  ].join("\n");

  const NOT_STARTED_USAGE = [
    "Usage: !cwlnotstarted <number or tag> [<number or tag> ...]",
    "Example: !cwlnotstarted 1 #2PYLQGRJ",
  ].join("\n");

  const CWLTH_USAGE = [
    "Usage: !cwlth<level> or !cwlth <level> (whole number from 8 to 30)",
    "Example: !cwlth19",
  ].join("\n");

  async function resolveListedTargets(argsText, { usageText, limitVerb, failurePrefix }) {
    const tokens = tokenizeArgs(argsText);
    if (tokens.length === 0) return { error: usageText };
    if (tokens.length > MAX_TOKENS_PER_CMD) {
      return {
        error: `Cannot ${limitVerb} more than ${MAX_TOKENS_PER_CMD} clans at once. ${failurePrefix}`,
      };
    }

    let existingClans;
    try {
      existingClans = await store.listClans();
    } catch (err) {
      if (err instanceof StoreUnavailableError) {
        return { error: `${failurePrefix.replace(/\.$/, "")}: database is not available right now.` };
      }
      throw err;
    }

    const ordered = sortClansForDisplay(existingClans, getLeagueForTag);
    const byTag = new Map(ordered.map((clan) => [clan.tag, clan]));

    // Resolve every token before mutating anything so positions like "2 3" stay stable.
    const targets = [];
    const seenTags = new Set();
    for (const token of tokens) {
      let resolved = null;
      if (DIGITS_RE.test(token)) {
        const num = Number(token);
        if (Number.isSafeInteger(num) && num >= 1 && num <= ordered.length) {
          resolved = ordered[num - 1];
        } else {
          return { error: `Unknown clan number: ${token}. ${failurePrefix}` };
        }
      } else {
        const tag = extractTagInput(token);
        if (!tag || !byTag.has(tag)) {
          return {
            error: `Unknown clan: ${sanitizeDisplayName(token) || "invalid"}. ${failurePrefix}`,
          };
        }
        resolved = byTag.get(tag);
      }

      if (!seenTags.has(resolved.tag)) {
        seenTags.add(resolved.tag);
        targets.push(resolved);
      }
    }

    return { targets };
  }

  async function handleRemoveClan({ argsText, userNo }) {
    return withClanListLock(async () => {
      const resolved = await resolveListedTargets(argsText, {
        usageText: REMOVE_USAGE,
        limitVerb: "remove",
        failurePrefix: "Nothing was removed.",
      });
      if (resolved.error) return resolved.error;
      const { targets } = resolved;

      try {
        await store.removeClans(
          targets.map((c) => c.tag),
          userNo
        );
        logger.info(`Admin ${userNo} removed ${targets.length} CWL clan(s).`);
      } catch (err) {
        if (err instanceof StoreUnavailableError) {
          return "Nothing was removed: database is not available right now.";
        }
        throw err;
      }

      return targets
        .map((clan) => `Removed: ${sanitizeDisplayName(clan.name) || clan.tag}`)
        .join("\n");
    });
  }

  async function markClans(mark, { argsText, userNo }) {
    const isStarted = mark === "started";
    const resolved = await resolveListedTargets(argsText, {
      usageText: isStarted ? STARTED_USAGE : NOT_STARTED_USAGE,
      limitVerb: "mark",
      failurePrefix: "Nothing was saved.",
    });
    if (resolved.error) return resolved.error;
    const { targets } = resolved;

    const cwlMonth = getCwlMonth(nowFn());
    try {
      await store.setClanMarks(
        targets.map((c) => c.tag),
        cwlMonth,
        mark,
        userNo,
        nowFn()
      );
      logger.info(
        `Admin ${userNo} marked ${targets.length} CWL clan(s) as ${isStarted ? "started" : "not started"} for ${cwlMonth}.`
      );
    } catch (err) {
      if (err instanceof StoreUnavailableError) {
        return "Nothing was saved: database is not available right now.";
      }
      throw err;
    }

    const prefix = isStarted ? "Marked as started" : "Marked as not started";
    return targets
      .map((clan) => `${prefix}: ${sanitizeDisplayName(clan.name) || clan.tag}`)
      .join("\n");
  }

  async function handleCwlStarted(payload) {
    return markClans("started", payload);
  }

  async function handleCwlNotStarted(payload) {
    return markClans("not_started", payload);
  }

  async function handleCwlTh({ argsText, userNo }) {
    const rawArg = typeof argsText === "string" ? argsText.trim() : "";
    if (!DIGITS_RE.test(rawArg)) {
      return CWLTH_USAGE;
    }
    const level = Number(rawArg);
    if (!Number.isSafeInteger(level) || level < 8 || level > 30) {
      return CWLTH_USAGE;
    }

    try {
      await store.setSetting("master1_th", String(level), userNo, nowFn(), "set_master1_th");
      logger.info(`Admin ${userNo} set Unranked CWL min Town Hall level to TH${level}.`);
    } catch (err) {
      if (err instanceof StoreUnavailableError) {
        return "Nothing was saved: database is not available right now.";
      }
      throw err;
    }

    return `Unranked CWL clans now count only TH${level}+ accounts.`;
  }

  async function handleCwlClans() {
    let listedClans;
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

    const ordered = sortClansForDisplay(listedClans, getLeagueForTag);
    const cwlMonth = getCwlMonth(nowFn());
    const hasGetStates = typeof store.getClanStatesForMonth === "function";
    const hasSpotOverrides = typeof store.listClanSpotOverrides === "function";

    const [master1Th, statesResult, spotOverrides] = await Promise.all([
      getMaster1Th(),
      hasGetStates
        ? store.getClanStatesForMonth(cwlMonth).then(
            (states) => ({ ok: true, states }),
            (err) => ({ ok: false, err })
          )
        : Promise.resolve({ ok: true, states: [] }),
      hasSpotOverrides
        ? store.listClanSpotOverrides().catch((err) => {
            logger.warn(
              "Failed to load clan spot overrides; using league defaults:",
              err && err.message ? err.message : String(err)
            );
            return Object.create(null);
          })
        : Promise.resolve(Object.create(null)),
    ]);

    if (!statesResult.ok) {
      if (statesResult.err instanceof StoreUnavailableError) {
        return "The clan list is not available right now.";
      }
      throw statesResult.err;
    }

    const stateByTag = new Map();
    for (const stateRow of statesResult.states) {
      stateByTag.set(stateRow.tag, stateRow);
    }

    const lines = ["Nations CWL clans:"];
    let oldestFetchedAt = 0;

    for (let i = 0; i < ordered.length; i++) {
      if (i > 0) lines.push("");
      const listed = ordered[i];
      const cached = getCachedClan(listed.tag);
      const displayName =
        sanitizeDisplayName((cached && cached.clan && cached.clan.name) || listed.name) || listed.tag;
      const clanState = stateByTag.get(listed.tag) || null;

      if (!cached || !cached.clan) {
        const missingState = evaluateClanState(null, null, { cwlMonth, clanState });
        if (missingState === "CWL started") {
          const knownLeague = getLeagueForTag(listed.tag);
          const leagueSuffix = knownLeague ? ` (${formatLeagueLabel(knownLeague)})` : "";
          lines.push(
            `${i + 1}. ${displayName}${leagueSuffix}: CWL started. Join only for your attacks.`
          );
        } else {
          lines.push(`${i + 1}. ${displayName}: no data right now`);
        }
        continue;
      }

      if (cached.fetchedAt > 0 && (oldestFetchedAt === 0 || cached.fetchedAt < oldestFetchedAt)) {
        oldestFetchedAt = cached.fetchedAt;
      }

      const spotsOverride =
        spotOverrides && Object.prototype.hasOwnProperty.call(spotOverrides, listed.tag)
          ? spotOverrides[listed.tag]
          : null;
      const spotsInfo = calculateSpots(cached.clan, leagueSpots, master1Th, spotsOverride);
      const state = evaluateClanState(cached.clan, spotsInfo, {
        cwlGroup: cached.cwlGroup || null,
        cwlMonth,
        clanState,
      });

      if (state === "Open") {
        lines.push(
          `${i + 1}. ${displayName} (${spotsInfo.leagueLabel}): Open, ${spotsInfo.filled}/${spotsInfo.spots} filled, ${spotsInfo.open} spots open`
        );
        lines.push(
          `https://link.clashofclans.com/en?action=OpenClanProfile&tag=${listed.tag.replace(/^#/, "")}`
        );
      } else if (state === "CWL started") {
        lines.push(`${i + 1}. ${displayName} (${spotsInfo.leagueLabel}): CWL started. Join only for your attacks.`);
      } else {
        lines.push(`${i + 1}. ${displayName} (${spotsInfo.leagueLabel}): ${state}`);
      }
    }

    if (oldestFetchedAt > 0 && nowFn() - oldestFetchedAt > FIVE_MINUTES_MS) {
      lines.push("", `Data from ${formatIst(oldestFetchedAt)}`);
    }

    return lines.join("\n");
  }

  return {
    handleAddClan,
    handleRemoveClan,
    handleCwlStarted,
    handleCwlNotStarted,
    handleCwlTh,
    handleCwlClans,
  };
}

module.exports = {
  MAX_CLANS,
  FIVE_MINUTES_MS,
  extractTagInput,
  sanitizeDisplayName,
  sortClansForDisplay,
  createClansHandler,
};
