const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getLeagueSpots,
  formatLeagueLabel,
  getCountedMembers,
  calculateSpots,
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

test("calculateSpots matches owner Master 1 example (15 members: 2 leaders, 3 non-TH18 -> 10/15 filled, 5 open)", () => {
  const members = makeMembers([
    ["leader", 18],
    ["leader", 18],
    ["member", 17],
    ["admin", 16],
    ["member", 15],
    ...Array.from({ length: 10 }, () => ["member", 18]),
  ]);

  const result = calculateSpots(
    { warLeague: "Master League I", members },
    DEFAULT_LEAGUE_SPOTS,
    18
  );

  assert.equal(result.spots, 15);
  assert.equal(result.counted, 10);
  assert.equal(result.filled, 10);
  assert.equal(result.open, 5);
  assert.equal(result.isFull, false);
  assert.equal(result.leagueLabel, "Master 1");
});

test("calculateSpots excludes Co-Leader, counts lower THs in Master 2/3, caps filled at spots, and respects master1Th=19", () => {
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

  // Overflow: 18 counted members in a 15-spot Master 1 clan -> 15/15, 0 open, never negative
  const overflowMembers = makeMembers(Array.from({ length: 18 }, () => ["member", 18]));
  const overflow = calculateSpots(
    { warLeague: "Master League I", members: overflowMembers },
    DEFAULT_LEAGUE_SPOTS,
    18
  );
  assert.equal(overflow.spots, 15);
  assert.equal(overflow.counted, 18);
  assert.equal(overflow.filled, 15);
  assert.equal(overflow.open, 0);
  assert.equal(overflow.isFull, true);

  // After !cwlth19, only TH19 accounts count in Master 1
  const th19Clan = {
    warLeague: "Master League I",
    members: makeMembers([
      ["member", 18],
      ["member", 18],
      ["member", 19],
      ["admin", 19],
      ["coLeader", 19],
    ]),
  };
  assert.equal(getCountedMembers(th19Clan, 19).length, 2);
  const th19Spots = calculateSpots(th19Clan, DEFAULT_LEAGUE_SPOTS, 19);
  assert.equal(th19Spots.filled, 2);
  assert.equal(th19Spots.open, 13);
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
