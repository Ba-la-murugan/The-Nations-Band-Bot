const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getLeagueSpots,
  formatLeagueLabel,
  getCountedMembers,
  calculateSpots,
  getCwlMonth,
  getPruneCutoffMonth,
  evaluateGameCwlState,
  hasDescriptionStarted,
  evaluateClanState,
  evaluateBasicClanState,
} = require("../src/cwl/rules");
const { loadCommandsFile } = require("../src/config");

const DEFAULT_LEAGUE_SPOTS = loadCommandsFile().leagueSpots;

function makeMembers(entries) {
  return entries.map(([role, townHallLevel], idx) => ({
    tag: `#2PYL${idx}`,
    name: `Player ${idx}`,
    role,
    townHallLevel,
  }));
}

test("calculateSpots counts all non-leaders in ranked clans (30 spots, including Master 1) and applies 15-spot TH filter to Unranked", () => {
  const members = makeMembers([
    ["leader", 18],
    ["coLeader", 18],
    ["member", 17],
    ["admin", 16],
    ["member", 15],
    ...Array.from({ length: 10 }, () => ["member", 18]),
  ]);

  const m1 = calculateSpots(
    { warLeague: "Master League I", members },
    DEFAULT_LEAGUE_SPOTS,
    18
  );

  assert.equal(m1.spots, 30);
  assert.equal(m1.counted, 13);
  assert.equal(m1.filled, 13);
  assert.equal(m1.open, 17);
  assert.equal(m1.isFull, false);
  assert.equal(m1.leagueLabel, "Master 1");

  const unranked = calculateSpots(
    { warLeague: "Unranked", members },
    DEFAULT_LEAGUE_SPOTS,
    18
  );
  assert.equal(unranked.spots, 15);
  assert.equal(unranked.counted, 10);
  assert.equal(unranked.filled, 10);
  assert.equal(unranked.open, 5);
  assert.equal(unranked.isFull, false);
});

test("calculateSpots excludes Co-Leader, counts lower THs in Master 2/3, caps overflow, respects !cwlth on Unranked, and applies manual spot overrides", () => {
  // Co-Leader excluded; TH12 counted in Master 2 and Master 3
  const m2Members = makeMembers([
    ["leader", 18],
    ["coLeader", 18],
    ["admin", 12],
    ["member", 12],
    ["member", 16],
  ]);
  const m2 = calculateSpots(
    { warLeague: "Master League II", members: m2Members },
    DEFAULT_LEAGUE_SPOTS,
    18
  );
  assert.equal(m2.spots, 30);
  assert.equal(m2.filled, 3);
  assert.equal(m2.open, 27);
  assert.equal(m2.leagueLabel, "Master 2");

  const m3 = calculateSpots(
    { warLeague: "Master League III", members: m2Members },
    DEFAULT_LEAGUE_SPOTS,
    18
  );
  assert.equal(m3.spots, 30);
  assert.equal(m3.filled, 3);
  assert.equal(m3.open, 27);
  assert.equal(m3.leagueLabel, "Master 3");

  // Overflow: 18 counted members in a 15-spot Unranked clan -> 15/15, 0 open, never negative
  const overflowMembers = makeMembers(Array.from({ length: 18 }, () => ["member", 18]));
  const overflow = calculateSpots(
    { warLeague: "Unranked", members: overflowMembers },
    DEFAULT_LEAGUE_SPOTS,
    18
  );
  assert.equal(overflow.spots, 15);
  assert.equal(overflow.counted, 18);
  assert.equal(overflow.filled, 15);
  assert.equal(overflow.open, 0);
  assert.equal(overflow.isFull, true);

  // After !cwlth19, Unranked counts only TH >= 19 accounts (excluding leaders/co-leaders)
  const unrankedClan = {
    warLeague: "Unranked",
    members: makeMembers([
      ["leader", 19],
      ["coLeader", 19],
      ["member", 18],
      ["member", 19],
      ["admin", 19],
    ]),
  };
  assert.equal(getCountedMembers(unrankedClan, 19).length, 2);
  const unrankedSpots = calculateSpots(unrankedClan, DEFAULT_LEAGUE_SPOTS, 19);
  assert.equal(unrankedSpots.spots, 15);
  assert.equal(unrankedSpots.filled, 2);
  assert.equal(unrankedSpots.open, 13);

  // Manual website spot override (1..50) applies to any clan; invalid overrides fall back cleanly
  const overriddenM2 = calculateSpots(
    { warLeague: "Master League II", members: m2Members },
    DEFAULT_LEAGUE_SPOTS,
    18,
    20
  );
  assert.equal(overriddenM2.spots, 20);
  assert.equal(overriddenM2.filled, 3);
  assert.equal(overriddenM2.open, 17);

  const overriddenUnranked = calculateSpots(unrankedClan, DEFAULT_LEAGUE_SPOTS, 19, 30);
  assert.equal(overriddenUnranked.spots, 30);
  assert.equal(overriddenUnranked.open, 28);

  for (const invalid of [0, -5, 51, 15.5, NaN, "20", null, undefined]) {
    const fallback = calculateSpots(
      { warLeague: "Master League II", members: m2Members },
      DEFAULT_LEAGUE_SPOTS,
      18,
      invalid
    );
    assert.equal(fallback.spots, 30);
  }
});

test("getLeagueSpots uses default 30 for other leagues and protects Object prototype keys", () => {
  assert.equal(getLeagueSpots("Crystal League I", DEFAULT_LEAGUE_SPOTS), 30);
  assert.equal(getLeagueSpots("toString", DEFAULT_LEAGUE_SPOTS), 30);
  assert.equal(formatLeagueLabel("Crystal League I"), "Crystal League I");

  const otherClan = calculateSpots(
    { warLeague: "Crystal League I", members: makeMembers([["member", 13], ["coLeader", 18]]) },
    DEFAULT_LEAGUE_SPOTS
  );
  assert.equal(otherClan.spots, 30);
  assert.equal(otherClan.filled, 1);
  assert.equal(otherClan.open, 29);
});

test("getCwlMonth shifts UTC calendar date by 5 days across month, year, and leap boundaries", () => {
  assert.equal(getCwlMonth(Date.UTC(2026, 9, 31, 0, 0, 0)), "2026-11");
  assert.equal(getCwlMonth(Date.UTC(2026, 10, 1, 12, 0, 0)), "2026-11");
  assert.equal(getCwlMonth(Date.UTC(2026, 10, 25, 23, 59, 59)), "2026-11");
  assert.equal(getCwlMonth(Date.UTC(2026, 10, 26, 0, 0, 0)), "2026-12");
  assert.equal(getCwlMonth(Date.UTC(2026, 11, 27, 18, 0, 0)), "2027-01");
  assert.equal(getCwlMonth(Date.UTC(2024, 1, 24, 12, 0, 0)), "2024-02");
  assert.equal(getCwlMonth(Date.UTC(2026, 1, 24, 12, 0, 0)), "2026-03");
  assert.throws(() => getCwlMonth(NaN), TypeError);
  assert.throws(() => getCwlMonth("2026-11-01"), TypeError);
});

test("evaluateGameCwlState and evaluateBasicClanState handle CWL group states and season mismatches", () => {
  assert.equal(evaluateGameCwlState({ state: "preparation", season: "2026-11" }, "2026-11"), "CWL started");
  assert.equal(evaluateGameCwlState({ state: "inWar", season: "2026-11" }, "2026-11"), "CWL started");
  assert.equal(evaluateGameCwlState({ state: "ended", season: "2026-11" }, "2026-11"), "CWL finished");
  assert.equal(evaluateGameCwlState({ state: "inWar", season: "2026-10" }, "2026-11"), null);
  assert.equal(evaluateGameCwlState({ state: "notInWar", season: "2026-11" }, "2026-11"), null);
  assert.equal(evaluateGameCwlState(null, "2026-11"), null);

  // Matching season game CWL state overrides Full / Not open yet; missing clan data stays no data right now
  assert.equal(
    evaluateBasicClanState(
      { type: "closed" },
      { isFull: true },
      { cwlGroup: { state: "inWar", season: "2026-11" }, cwlMonth: "2026-11" }
    ),
    "CWL started"
  );
  assert.equal(
    evaluateBasicClanState(
      { type: "open" },
      { isFull: false },
      { cwlGroup: { state: "ended", season: "2026-11" }, cwlMonth: "2026-11" }
    ),
    "CWL finished"
  );
  assert.equal(
    evaluateBasicClanState(null, null, {
      cwlGroup: { state: "inWar", season: "2026-11" },
      cwlMonth: "2026-11",
    }),
    "no data right now"
  );
});

test("evaluateBasicClanState respects monthly lock when members leave and clears on next CWL month", () => {
  const lockedState = { tag: "#2PYLQGRJ", cwlMonth: "2026-11", lockedAt: Date.UTC(2026, 9, 31, 12, 0) };

  // Locked on Oct 31 still counts on Nov 5 ("2026-11") even with 3 open members left
  const nov5Month = getCwlMonth(Date.UTC(2026, 10, 5, 12, 0));
  assert.equal(nov5Month, "2026-11");
  assert.equal(
    evaluateBasicClanState(
      { type: "open" },
      { isFull: false },
      { cwlMonth: nov5Month, clanState: lockedState }
    ),
    "Full"
  );

  // Also beats Not open yet, while game CWL started/finished still wins, and missing data stays no data right now
  assert.equal(
    evaluateBasicClanState(
      { type: "closed" },
      { isFull: false },
      { cwlMonth: nov5Month, clanState: lockedState }
    ),
    "Full"
  );
  assert.equal(
    evaluateBasicClanState(
      { type: "open" },
      { isFull: false },
      {
        cwlMonth: nov5Month,
        clanState: lockedState,
        cwlGroup: { state: "inWar", season: "2026-11" },
      }
    ),
    "CWL started"
  );
  assert.equal(
    evaluateBasicClanState(null, null, { cwlMonth: nov5Month, clanState: lockedState }),
    "no data right now"
  );

  // On Nov 27 ("2026-12"), the November lock no longer applies
  const nov27Month = getCwlMonth(Date.UTC(2026, 10, 27, 12, 0));
  assert.equal(nov27Month, "2026-12");
  assert.equal(
    evaluateBasicClanState(
      { type: "open" },
      { isFull: false },
      { cwlMonth: nov27Month, clanState: lockedState }
    ),
    "Open"
  );

  // Prune cutoff removes CWL months >60 days after ending
  assert.equal(getPruneCutoffMonth(Date.UTC(2027, 0, 29, 0, 0)), "2026-11");
  assert.equal(getPruneCutoffMonth(Date.UTC(2027, 0, 30, 0, 0)), "2026-12");
});

test("hasDescriptionStarted and evaluateClanState enforce full SPECS S7 priority order", () => {
  // Description rule edge cases
  assert.equal(hasDescriptionStarted({ description: "Nations CWL ... started" }), true);
  assert.equal(hasDescriptionStarted({ description: "NOT STARTED yet" }), false);
  assert.equal(hasDescriptionStarted({ description: "" }), false);
  assert.equal(hasDescriptionStarted({}), false);

  const month = "2026-11";

  // 1. Admin "started" beats everything, even missing clan data and "not started" description
  assert.equal(
    evaluateClanState(null, null, {
      cwlMonth: month,
      clanState: { cwlMonth: month, adminMark: "started" },
    }),
    "CWL started"
  );

  // Admin "not_started" skips both game CWL group (step 2) and description (step 3), falling to lock/Full/Open
  assert.equal(
    evaluateClanState(
      { type: "open", description: "Nations CWL started!" },
      { isFull: false },
      {
        cwlMonth: month,
        clanState: { cwlMonth: month, adminMark: "not_started" },
        cwlGroup: { state: "inWar", season: month },
      }
    ),
    "Open"
  );
  assert.equal(
    evaluateClanState(
      { type: "closed", description: "Nations CWL started!" },
      { isFull: true },
      {
        cwlMonth: month,
        clanState: { cwlMonth: month, adminMark: "not_started" },
        cwlGroup: { state: "ended", season: month },
      }
    ),
    "Full"
  );
  assert.equal(
    evaluateClanState(null, null, {
      cwlMonth: month,
      clanState: { cwlMonth: month, adminMark: "not_started" },
    }),
    "no data right now"
  );

  // 2. Game "CWL finished" beats description with "started"
  assert.equal(
    evaluateClanState(
      { type: "open", description: "Nations CWL started" },
      { isFull: false },
      { cwlMonth: month, cwlGroup: { state: "ended", season: month } }
    ),
    "CWL finished"
  );

  // 3. Description "started" beats Full lock and Not open yet, while "NOT STARTED yet" does not
  assert.equal(
    evaluateClanState(
      { type: "closed", description: "Nations CWL started" },
      { isFull: true },
      { cwlMonth: month, clanState: { cwlMonth: month, lockedAt: 1000 } }
    ),
    "CWL started"
  );
  assert.equal(
    evaluateClanState(
      { type: "closed", description: "NOT STARTED yet" },
      { isFull: false },
      { cwlMonth: month }
    ),
    "Not open yet"
  );

  // 4-6. Full beats Not open yet; another season's mark/group is ignored
  assert.equal(
    evaluateClanState({ type: "closed" }, { isFull: true }, { cwlMonth: month }),
    "Full"
  );
  assert.equal(
    evaluateClanState(
      { type: "open" },
      { isFull: false },
      {
        cwlMonth: month,
        clanState: { cwlMonth: "2026-10", adminMark: "started" },
        cwlGroup: { state: "inWar", season: "2026-10" },
      }
    ),
    "Open"
  );
});
