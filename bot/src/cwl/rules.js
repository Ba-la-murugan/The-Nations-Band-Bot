// Pure CWL rules: spot capacities, CWL month, game state, and league formatting (SPECS S5-S7, FR-10, FR-12).
// Pure functions only: never reads the system clock or performs network/database I/O.

const DEFAULT_MASTER1_TH = 18;
const DEFAULT_FALLBACK_SPOTS = 30;
const MASTER_LEAGUE_1 = "Master League I";
const CWL_MONTH_OFFSET_DAYS = 5;
const PRUNE_RETENTION_DAYS = 60;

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

function getCountedMembers(clanData, master1Th = DEFAULT_MASTER1_TH) {
  if (!clanData || !Array.isArray(clanData.members)) return [];
  const isMaster1 = clanData.warLeague === MASTER_LEAGUE_1;

  return clanData.members.filter((member) => {
    if (!member || isLeadershipRole(member.role)) return false;
    if (isMaster1 && member.townHallLevel !== master1Th) return false;
    return true;
  });
}

function calculateSpots(clanData, leagueSpots = {}, master1Th = DEFAULT_MASTER1_TH) {
  const warLeague = clanData && typeof clanData.warLeague === "string" ? clanData.warLeague : "";
  const spots = getLeagueSpots(warLeague, leagueSpots);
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

function evaluateBasicClanState(clanData, spotsInfo, options = {}) {
  if (!clanData || !spotsInfo) return "no data right now";
  const cwlMonth = options && typeof options.cwlMonth === "string" ? options.cwlMonth : null;
  if (cwlMonth) {
    const gameState = evaluateGameCwlState(options.cwlGroup || null, cwlMonth);
    if (gameState) return gameState;
  }

  const stateMatchesMonth =
    options &&
    options.clanState &&
    (!options.clanState.cwlMonth || !cwlMonth || options.clanState.cwlMonth === cwlMonth);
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
  isLeadershipRole,
  getLeagueSpots,
  formatLeagueLabel,
  getCountedMembers,
  calculateSpots,
  getCwlMonth,
  getPruneCutoffMonth,
  evaluateGameCwlState,
  evaluateBasicClanState,
};
