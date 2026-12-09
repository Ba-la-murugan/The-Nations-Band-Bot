// Pure CWL rules: spot capacities, CWL month, game state, and league formatting (SPECS S5-S7, FR-10, FR-12).
// Pure functions only: never reads the system clock or performs network/database I/O.

const DEFAULT_MASTER1_TH = 18;
const DEFAULT_FALLBACK_SPOTS = 30;
const DEFAULT_UNRANKED_SPOTS = 15;
const MASTER_LEAGUE_1 = "Master League I";
const UNRANKED_LEAGUE = "Unranked";
const CWL_MONTH_OFFSET_DAYS = 5;
const PRUNE_RETENTION_DAYS = 60;
const CONTROL_CHARS_RE = /[\r\n\u0000-\u001f\u007f]/g;

function sanitizeClanDisplayName(name) {
  if (typeof name !== "string") return "";
  return name.replace(CONTROL_CHARS_RE, " ").trim().slice(0, 40).trim();
}

const SHORT_LEAGUE_LABELS = Object.freeze({
  "Master League I": "Master 1",
  "Master League II": "Master 2",
  "Master League III": "Master 3",
});

function isLeadershipRole(role) {
  if (typeof role !== "string") return false;
  const normalized = role.trim().toLowerCase();
  return normalized === "leader" || normalized === "coleader";
}

function getLeagueSpots(warLeague, leagueSpots = {}) {
  if (
    leagueSpots &&
    typeof warLeague === "string" &&
    Object.prototype.hasOwnProperty.call(leagueSpots, warLeague)
  ) {
    return leagueSpots[warLeague];
  }
  if (!warLeague || warLeague === UNRANKED_LEAGUE) {
    return DEFAULT_UNRANKED_SPOTS;
  }
  if (leagueSpots && Object.prototype.hasOwnProperty.call(leagueSpots, "default")) {
    return leagueSpots.default;
  }
  return DEFAULT_FALLBACK_SPOTS;
}

function formatLeagueLabel(warLeague) {
  if (typeof warLeague !== "string" || !warLeague.trim()) return "Unknown";
  const trimmed = warLeague.trim();
  return Object.prototype.hasOwnProperty.call(SHORT_LEAGUE_LABELS, trimmed)
    ? SHORT_LEAGUE_LABELS[trimmed]
    : trimmed;
}

const MIN_SPOTS_OVERRIDE = 1;
const MAX_SPOTS_OVERRIDE = 50;

function isValidSpotsOverride(value) {
  return Number.isInteger(value) && value >= MIN_SPOTS_OVERRIDE && value <= MAX_SPOTS_OVERRIDE;
}

function getCountedMembers(clanData, master1Th = DEFAULT_MASTER1_TH) {
  if (!clanData || !Array.isArray(clanData.members)) return [];
  const isUnranked = !clanData.warLeague || clanData.warLeague === UNRANKED_LEAGUE;

  return clanData.members.filter((member) => {
    if (!member || isLeadershipRole(member.role)) return false;
    if (isUnranked && (typeof member.townHallLevel !== "number" || member.townHallLevel < master1Th)) {
      return false;
    }
    return true;
  });
}

function calculateSpots(
  clanData,
  leagueSpots = {},
  master1Th = DEFAULT_MASTER1_TH,
  spotsOverride = null
) {
  const warLeague = clanData && typeof clanData.warLeague === "string" ? clanData.warLeague : "";
  const spots = isValidSpotsOverride(spotsOverride)
    ? spotsOverride
    : getLeagueSpots(warLeague, leagueSpots);
  const counted = getCountedMembers(clanData, master1Th).length;
  const filled = Math.min(counted, spots);
  const open = Math.max(0, spots - filled);

  return {
    league: warLeague,
    leagueLabel: formatLeagueLabel(warLeague),
    spots,
    counted,
    filled,
    open,
    isFull: counted >= spots,
  };
}

function formatShiftedUtcMonth(nowMs, dayOffset) {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new TypeError("nowMs must be a finite timestamp in milliseconds.");
  }
  const base = new Date(nowMs);
  const shifted = new Date(
    Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + dayOffset)
  );
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

/** Returns the CWL season month ("YYYY-MM") for the UTC calendar date 5 days after nowMs (SPECS S6, DEC-08). */
function getCwlMonth(nowMs) {
  return formatShiftedUtcMonth(nowMs, CWL_MONTH_OFFSET_DAYS);
}

/** Returns the cutoff CWL month ("YYYY-MM") 60 UTC days before nowMs for pruning old clan_state rows (SPECS S12). */
function getPruneCutoffMonth(nowMs) {
  return formatShiftedUtcMonth(nowMs, -PRUNE_RETENTION_DAYS);
}

/** Evaluates a clan's CWL group for the given CWL month ("CWL started", "CWL finished", or null). */
function evaluateGameCwlState(cwlGroup, cwlMonth) {
  if (!cwlGroup || typeof cwlGroup !== "object") return null;
  if (typeof cwlMonth !== "string" || !cwlMonth) return null;
  const season = typeof cwlGroup.season === "string" ? cwlGroup.season.trim() : "";
  if (season !== cwlMonth) return null;

  const rawState = typeof cwlGroup.state === "string" ? cwlGroup.state.trim().toLowerCase() : "";
  if (rawState === "preparation" || rawState === "inwar") return "CWL started";
  if (rawState === "ended") return "CWL finished";
  return null;
}

/** Returns true when clan description indicates CWL started (and not "not started"). */
function hasDescriptionStarted(clanData) {
  if (!clanData || typeof clanData.description !== "string") return false;
  const desc = clanData.description.toLowerCase();
  return desc.includes("started") && !desc.includes("not started");
}

/**
 * Evaluates the full CWL state order for a clan (SPECS S7):
 * 1. Admin mark for this CWL month ("started" -> "CWL started"; "not_started" skips steps 2 and 3)
 * 2. Game CWL group for this CWL month ("CWL started" / "CWL finished")
 * 3. Clan description ("started" without "not started" -> "CWL started")
 * 4. Monthly lock or counted members >= spots ("Full")
 * 5. Closed / Invite only ("Not open yet")
 * 6. Otherwise ("Open")
 * Missing game data returns "no data right now" unless step 1 gives "CWL started".
 */
function evaluateClanState(clanData, spotsInfo, options = {}) {
  const cwlMonth = options && typeof options.cwlMonth === "string" ? options.cwlMonth : null;
  const stateMatchesMonth =
    options &&
    options.clanState &&
    (!options.clanState.cwlMonth || !cwlMonth || options.clanState.cwlMonth === cwlMonth);
  const adminMark = stateMatchesMonth ? options.clanState.adminMark : null;

  if (adminMark === "started") {
    return "CWL started";
  }

  if (!clanData || !spotsInfo) {
    return "no data right now";
  }

  if (adminMark !== "not_started") {
    if (cwlMonth) {
      const gameState = evaluateGameCwlState(options.cwlGroup || null, cwlMonth);
      if (gameState) return gameState;
    }
    if (hasDescriptionStarted(clanData)) {
      return "CWL started";
    }
  }

  const locked = Boolean(
    (stateMatchesMonth && options.clanState.lockedAt > 0) || (options && options.isLocked)
  );
  if (locked || spotsInfo.isFull) return "Full";

  const type = typeof clanData.type === "string" ? clanData.type.trim().toLowerCase() : "";
  if (type === "closed" || type === "inviteonly") return "Not open yet";
  return "Open";
}

module.exports = {
  DEFAULT_MASTER1_TH,
  MASTER_LEAGUE_1,
  sanitizeClanDisplayName,
  isLeadershipRole,
  getLeagueSpots,
  formatLeagueLabel,
  getCountedMembers,
  calculateSpots,
  getCwlMonth,
  getPruneCutoffMonth,
  evaluateGameCwlState,
  hasDescriptionStarted,
  evaluateClanState,
  evaluateBasicClanState: evaluateClanState,
};
