"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { computeMatchStatistics } = require("../controllers/matchController");

const makeMatch = ({ batsmen = [], bowlers = [], existingMoM = null } = {}) => ({
  teamA: "Blue Tigers",
  teamB: "Red Lions",
  innings1: {
    battingTeam: "Blue Tigers",
    bowlingTeam: "Red Lions",
    batsmen,
    bowlers,
  },
  innings2: null,
  statistics: existingMoM ? { manOfTheMatch: existingMoM } : {},
});

describe("computeMatchStatistics: Man of the Match (BUG-HT-02)", () => {
  test("returns null when all players have zero points", () => {
    const match = makeMatch({
      batsmen: [
        { playerId: "p1", name: "Batter Zero", runs: 0, balls: 3, fours: 0, sixes: 0, isOut: false },
      ],
      bowlers: [
        { playerId: "p2", name: "Bowler Zero", balls: 6, maidens: 0, runs: 8, wickets: 0 },
      ],
    });

    const stats = computeMatchStatistics(match);
    assert.equal(stats.manOfTheMatch, null);
  });

  test("returns null when players have undefined or null stats/points", () => {
    const match = makeMatch({
      batsmen: [
        { playerId: "p1", name: "Legacy Batter", runs: undefined, balls: null, fours: undefined, sixes: null, isOut: false },
      ],
      bowlers: [
        { playerId: "p2", name: "Legacy Bowler", balls: null, maidens: undefined, runs: 0, wickets: undefined },
      ],
    });

    const stats = computeMatchStatistics(match);
    assert.equal(stats.manOfTheMatch, null);
  });

  test("selects the highest-point eligible player when positive points exist", () => {
    const match = makeMatch({
      batsmen: [
        { playerId: "p1", name: "Low Scorer", runs: 10, balls: 10, fours: 1, sixes: 0, isOut: true },
        { playerId: "p2", name: "Star Batter", runs: 54, balls: 25, fours: 6, sixes: 3, isOut: false },
      ],
    });

    const stats = computeMatchStatistics(match);
    assert.ok(stats.manOfTheMatch);
    assert.equal(stats.manOfTheMatch.playerId, "p2");
    assert.equal(stats.manOfTheMatch.name, "Star Batter");
    assert.ok(stats.manOfTheMatch.points > 0);
  });

  test("preserves explicit administrator-selected Man of the Match even with zero points", () => {
    const match = makeMatch({
      batsmen: [
        { playerId: "p1", name: "Batter Zero", runs: 0, balls: 2, fours: 0, sixes: 0, isOut: false },
      ],
      existingMoM: {
        playerId: "p1",
        name: "Batter Zero",
        nameSnapshot: "Batter Zero",
        selectedByAdmin: true,
        reason: "Selected by admin",
      },
    });

    const stats = computeMatchStatistics(match);
    assert.ok(stats.manOfTheMatch);
    assert.equal(stats.manOfTheMatch.selectedByAdmin, true);
    assert.equal(stats.manOfTheMatch.playerId, "p1");
    assert.equal(stats.manOfTheMatch.points, 0);
  });

  test("preserves tie-breaking by wickets then runs when positive points are equal", () => {
    // 1 wicket + economy 8.0 (16 runs / 2 overs, no economy bonus) = 25 pts;
    // 25 runs off 25 balls (SR 100, no SR/milestone bonus) = 25 pts.
    const match = makeMatch({
      batsmen: [
        { playerId: "p1", name: "Batter 25", runs: 25, balls: 25, fours: 0, sixes: 0, isOut: false },
      ],
      bowlers: [
        { playerId: "p2", name: "Bowler 1W", balls: 12, maidens: 0, runs: 16, wickets: 1 },
      ],
    });

    const stats = computeMatchStatistics(match);
    assert.ok(stats.manOfTheMatch);
    assert.equal(stats.manOfTheMatch.points, 25);
    assert.equal(stats.manOfTheMatch.playerId, "p2");
    assert.equal(stats.manOfTheMatch.name, "Bowler 1W");
  });
});
