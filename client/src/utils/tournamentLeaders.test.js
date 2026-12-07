import test from "node:test";
import assert from "node:assert/strict";
import { computeTournamentLeaders } from "./tournamentLeaders.js";
import serverMatchController from "../../../server/controllers/matchController.js";

const battingRow = (playerId, name, values = {}) => ({
  playerId,
  name,
  runs: 0,
  balls: 0,
  fours: 0,
  sixes: 0,
  isOut: false,
  ...values,
});

const bowlingRow = (playerId, name, values = {}) => ({
  playerId,
  name,
  wickets: 0,
  balls: 0,
  runs: 0,
  maidens: 0,
  ...values,
});

const makeMatch = (id, { legacyStatistics = false } = {}) => ({
  _id: id,
  status: "completed",
  result: "Team A won",
  phase: "completed",
  teamA: "Team A",
  teamB: "Team B",
  innings1: {
    battingTeam: "Team A",
    runs: 80,
    balls: 30,
    batsmen: [
      battingRow("player-a", "Alex", { runs: 24, balls: 12, fours: 2, sixes: 1, isOut: true }),
      battingRow("player-b", "Alex", { runs: 12, balls: 6, fours: 1, isOut: false }),
      battingRow("player-blank", " ", { runs: 99, balls: 20, fours: 5, sixes: 5 }),
      { _id: "generated-batter-row", name: "Legacy Rae", runs: 50, balls: 20, fours: 4, sixes: 2, isOut: true },
    ],
    bowlers: [
      bowlingRow("player-b", "Alex", { wickets: 2, balls: 10, runs: 18 }),
      bowlingRow("player-a", "Alex", { wickets: 1, balls: 6, runs: 9 }),
      bowlingRow("player-blank-bowler", " ", { wickets: 5, balls: 12, runs: 5 }),
      { _id: "generated-bowler-row", name: "Legacy Bowler", wickets: 5, balls: 12, runs: 5 },
    ],
    commentary: [
      { batterId: "player-a", batterName: "Alex", batsmanRuns: 1, runs: 2, extraType: "noBall" },
      { batterId: "player-a", batterName: "Alex", runs: 1, extraType: "wide" },
      { batterId: "player-a", batterName: "Alex", batsmanRuns: 4, runs: 4 },
    ],
  },
  innings2: {
    battingTeam: "Team B",
    runs: 65,
    balls: 24,
    batsmen: [
      battingRow("player-a", "Alex", { runs: 20, balls: 10, fours: 2, sixes: 1, isOut: false }),
      battingRow("player-b", "Alex", { runs: 21, balls: 10, fours: 2, sixes: 1, isOut: true }),
    ],
    bowlers: [
      bowlingRow("player-a", "Alex", { wickets: 1, balls: 6, runs: 14 }),
      bowlingRow("player-b", "Alex", { wickets: 2, balls: 12, runs: 20 }),
    ],
  },
  statistics: { players: legacyStatistics ? [] : undefined },
});

const categoryValues = (players, valueField) => Object.fromEntries(
  players.map((player) => [player.playerId, player[valueField]]).sort(([left], [right]) => left.localeCompare(right)),
);

test("page-derived numeric batting and bowling leaderboards match persisted results for equivalent scorecards", () => {
  const normalMatch = makeMatch("normal-match");
  const computedStatistics = serverMatchController.computeMatchStatistics(normalMatch).players
    .filter((player) => ["player-a", "player-b"].includes(player.playerId));
  normalMatch.statistics = { players: computedStatistics };

  const legacyMatch = makeMatch("legacy-match", { legacyStatistics: true });
  legacyMatch.innings1.batsmen.push({
    _id: "generated-legacy-row",
    name: "Legacy Sam",
    runs: 80,
    balls: 30,
    fours: 8,
    sixes: 4,
    isOut: true,
  });

  // This scorecard records a no-ball as a batter ball faced and a wide as
  // neither a batter ball nor a legal bowler ball; the bowler runs include extras.
  assert.equal(normalMatch.innings1.batsmen[0].balls, 12);
  assert.equal(normalMatch.innings1.bowlers[0].balls, 10);
  assert.equal(normalMatch.innings1.bowlers[0].runs, 18);

  const persisted = serverMatchController._leaderboardTest.calculatePlayerLeaderboards([normalMatch, legacyMatch]);
  const pageDerived = computeTournamentLeaders([normalMatch, legacyMatch]);
  const persistedOverall = new Map(persisted.overall.map((player) => [player.playerId, player]));
  const pageBatters = new Map(pageDerived.mostRuns.map((player) => [player.playerId, player]));
  const pageBowlers = new Map(pageDerived.mostWickets.map((player) => [player.playerId, player]));

  assert.deepEqual([...persistedOverall.keys()].sort(), ["player-a", "player-b"]);
  assert.deepEqual([...pageBatters.keys()].sort(), ["player-a", "player-b"]);
  assert.deepEqual([...pageBowlers.keys()].sort(), ["player-a", "player-b"]);
  for (const playerId of ["player-a", "player-b"]) {
    const stored = persistedOverall.get(playerId);
    const batter = pageBatters.get(playerId);
    const bowler = pageBowlers.get(playerId);
    assert.equal(batter.runs, stored.runs);
    assert.equal(batter.balls, stored.balls);
    assert.equal(batter.fours, stored.fours);
    assert.equal(batter.sixes, stored.sixes);
    assert.equal(batter.average, stored.battingAverage);
    assert.equal(Math.round(batter.strikeRate), stored.strikeRate);
    assert.equal(bowler.wickets, stored.wickets);
    assert.equal(bowler.balls, stored.ballsBowled);
    assert.equal(bowler.runs, stored.runsConceded);
    assert.equal(bowler.economy, stored.economy);
    assert.equal(bowler.average, stored.bowlingAverage);
  }

  assert.deepEqual(categoryValues(pageDerived.mostSixes, "sixes"), categoryValues(persisted.sixes, "sixes"));
  assert.deepEqual(categoryValues(pageDerived.mostFours, "fours"), categoryValues(persisted.fours, "fours"));
  assert.deepEqual(categoryValues(pageDerived.bestBattingAverage, "average"), categoryValues(persisted.average, "average"));
  assert.deepEqual(categoryValues(pageDerived.bestEconomy, "economy"), categoryValues(persisted.economy, "economy"));
  assert.deepEqual(categoryValues(pageDerived.bestBowlingAverage, "average"), categoryValues(persisted.bowlingAverage, "bowlingAverage"));
  assert.deepEqual(categoryValues(pageDerived.bestStrikeRate.map((player) => ({
    ...player,
    strikeRate: Math.round(player.strikeRate),
  })), "strikeRate"), categoryValues(persisted.strike, "strikeRate"));
});
