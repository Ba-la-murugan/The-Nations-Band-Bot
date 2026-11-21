// Pure CWL rules: spot capacities, counted members, and league formatting (SPECS S5, FR-10).
// Pure functions only: never reads the system clock or performs network/database I/O.

const DEFAULT_MASTER1_TH = 18;
const DEFAULT_FALLBACK_SPOTS = 30;
const MASTER_LEAGUE_1 = "Master League I";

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

function evaluateBasicClanState(clanData, spotsInfo) {
  if (!clanData || !spotsInfo) return "no data right now";
  if (spotsInfo.isFull) return "Full";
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
  evaluateBasicClanState,
};
