const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Match = require("../models/Match");
const { Tournament, Team } = require("../models/other");
const matchController = require("../controllers/matchController");
const teamController = require("../controllers/teamController");

const tournamentId = new mongoose.Types.ObjectId();
const completedMatch = (overrides = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  tournament: tournamentId,
  teamA: "North",
  teamB: "South",
  teamAShort: "NOR",
  teamBShort: "SOU",
  status: "completed",
  phase: "finished",
  result: "",
  resultData: null,
  isSuperOver: false,
  overs: 20,
  innings1: { battingTeam: "North", runs: 100, balls: 120, wickets: 3, isDone: true },
  innings2: { battingTeam: "South", runs: 80, balls: 100, wickets: 4, isDone: true },
  ...overrides,
});

const readPath = (value, path) => path.split(".").reduce((current, key) => current?.[key], value);
const writePath = (target, path, value) => {
  const parts = path.split(".");
  const leaf = parts.pop();
  let cursor = target;
  for (const part of parts) cursor = cursor[part] ||= {};
  cursor[leaf] = value;
};
const applyProjection = (record, projection) => {
  const projected = { _id: record._id };
  for (const path of projection.split(/\s+/).filter((field) => field && !field.startsWith("-"))) {
    const value = readPath(record, path);
    if (value !== undefined) writePath(projected, path, value);
  }
  return projected;
};

const runProjections = async (matches) => {
  const originals = {
    matchFind: Match.find,
    tournamentFindById: Tournament.findById,
    teamFind: Team.find,
  };
  const tournament = {
    _id: tournamentId,
    teams: [...new Set(matches.flatMap((match) => [match.teamA, match.teamB]).filter(Boolean))],
    matches: [],
    async save() { return this; },
  };
  let teamRankingProjection = "";
  Match.find = (query = {}) => {
    let projection = "";
    return {
      select(fields) {
        projection = fields;
        if (query.format) teamRankingProjection = fields;
        return this;
      },
      async lean() {
        return projection ? matches.map((match) => applyProjection(match, projection)) : matches;
      },
    };
  };
  Tournament.findById = async () => tournament;
  Team.find = () => ({ lean: async () => [] });

  try {
    const pointsTable = await matchController.rebuildPointsTable(String(tournamentId));
    const response = { statusCode: 200, body: null, json(body) { this.body = body; } };
    await teamController.getTeamRankings({ query: { format: "T20I" } }, response);
    assert.equal(response.statusCode, 200);
    return { pointsTable, teamRankings: response.body.teams, teamRankingProjection };
  } finally {
    Match.find = originals.matchFind;
    Tournament.findById = originals.tournamentFindById;
    Team.find = originals.teamFind;
  }
};

const row = (rows, team) => rows.find((entry) => entry.team === team || entry.name === team);

test("standings and team rankings classify an ordinary completed win consistently", async () => {
  const { pointsTable, teamRankings } = await runProjections([completedMatch()]);
  assert.equal(row(pointsTable, "North").won, 1);
  assert.equal(row(pointsTable, "South").lost, 1);
  assert.equal(row(teamRankings, "North").wins, 1);
  assert.equal(row(teamRankings, "South").losses, 1);
  assert.equal(row(pointsTable, "North").points, 2);
  assert.equal(row(teamRankings, "North").points, 3);
});

test("valid structured wins take precedence over contradictory legacy No Result or tie text", async () => {
  for (const result of ["No Result", "Match tied"]) {
    const { pointsTable, teamRankings } = await runProjections([completedMatch({
      result,
      resultData: { type: "win", method: "normal", winnerTeamNameSnapshot: "South" },
    })]);
    assert.equal(row(pointsTable, "South").won, 1, result);
    assert.equal(row(pointsTable, "North").lost, 1, result);
    assert.equal(row(teamRankings, "South").wins, 1, result);
    assert.equal(row(teamRankings, "North").losses, 1, result);
  }
});

test("structured No Result and tie outcomes take precedence over contradictory win text", async () => {
  const cases = [
    { resultData: { type: "No_Result", method: "normal" }, result: "North won by 20 runs", expected: "no-result" },
    { resultData: { type: "tie", method: "normal" }, result: "North won by 20 runs", expected: "tie" },
  ];
  for (const entry of cases) {
    const { pointsTable, teamRankings } = await runProjections([completedMatch(entry)]);
    for (const team of ["North", "South"]) {
      const standings = row(pointsTable, team);
      const ranking = row(teamRankings, team);
      assert.equal(standings.won, 0, `${entry.expected} standings wins`);
      assert.equal(ranking.wins, 0, `${entry.expected} ranking wins`);
      if (entry.expected === "no-result") {
        assert.equal(standings.points, 0);
        assert.equal(ranking.points, 0);
        assert.equal(standings.nr, 1);
        assert.equal(ranking.noResults, 1);
      } else {
        assert.equal(standings.tied, 1);
        assert.equal(ranking.ties, 1);
        assert.equal(standings.points, 1);
        assert.equal(ranking.points, 1);
      }
    }
  }
});

test("unknown structured types do not override recognized legacy wins or ties", async () => {
  const cases = [
    { type: "experimental-no-result-pending", result: "South won by 20 runs", expected: "win", winner: "South", phase: "finished" },
    { type: "experimental-match-tied-pending", result: "South won by 20 runs", expected: "win", winner: "South", phase: "finished" },
    {
      type: "experimental-no-result-pending",
      result: "South won by 10 runs",
      expected: "win",
      winner: "South",
      phase: undefined,
      innings1: { battingTeam: "North", runs: 100, balls: 120 },
      innings2: { battingTeam: "South", runs: 90, balls: 120 },
    },
    { type: "experimental-no-result-pending", result: "Match tied", expected: "tie", winner: null, phase: "finished" },
    { type: "experimental-match-tied-pending", result: "Match tied", expected: "tie", winner: null, phase: "finished" },
  ];
  for (const entry of cases) {
    const { pointsTable, teamRankings } = await runProjections([completedMatch({
      phase: entry.phase,
      resultData: { type: entry.type },
      result: entry.result,
      ...(entry.innings1 ? { innings1: entry.innings1 } : {}),
      ...(entry.innings2 ? { innings2: entry.innings2 } : {}),
    })]);
    for (const team of ["North", "South"]) {
      const standings = row(pointsTable, team);
      const ranking = row(teamRankings, team);
      assert.equal(standings.won, team === entry.winner ? 1 : 0);
      assert.equal(ranking.wins, team === entry.winner ? 1 : 0);
      if (entry.expected === "tie") {
        assert.equal(standings.tied, 1);
        assert.equal(ranking.ties, 1);
        assert.equal(standings.points, 1);
        assert.equal(ranking.points, 1);
      } else {
        assert.equal(standings.points, team === entry.winner ? 2 : 0);
        assert.equal(ranking.points, team === entry.winner ? 3 : 0);
      }
    }
  }
});

test("unknown structured types without a usable legacy result block score inference", async () => {
  for (const type of ["experimental-no-result-pending", "experimental-match-tied-pending"]) {
    const { pointsTable, teamRankings } = await runProjections([completedMatch({
      phase: "finished",
      resultData: { type },
      result: "",
    })]);
    for (const team of ["North", "South"]) {
      assert.equal(row(pointsTable, team).played, 0);
      assert.equal(row(pointsTable, team).won, 0);
      assert.equal(row(teamRankings, team), undefined);
    }
  }
});

test("recognized structured No Result aliases retain No Result precedence", async () => {
  for (const type of ["No Result", "No-Result", "No_Result", "No.Result", "No/Result", "No: Result", "Abandoned", "Interrupted", "Canceled", "Cancelled"]) {
    const { pointsTable, teamRankings } = await runProjections([completedMatch({
      resultData: { type },
      result: "South won by 20 runs",
    })]);
    for (const team of ["North", "South"]) {
      assert.equal(row(pointsTable, team).won, 0, type);
      assert.equal(row(pointsTable, team).points, 0, type);
      assert.equal(row(pointsTable, team).nr, 1, type);
      assert.equal(row(teamRankings, team).wins, 0, type);
      assert.equal(row(teamRankings, team).points, 0, type);
      assert.equal(row(teamRankings, team).noResults, 1, type);
    }
  }
});

test("malformed or missing structured winners cannot fall back to unequal completed scores", async () => {
  for (const resultData of [
    { type: "win", method: "normal", winnerTeamNameSnapshot: "Unknown Team" },
    { type: "win", method: "normal" },
  ]) {
    const { pointsTable, teamRankings } = await runProjections([completedMatch({ resultData })]);
    for (const team of ["North", "South"]) {
      assert.equal(row(pointsTable, team).played, 0);
      assert.equal(row(pointsTable, team).points, 0);
      assert.equal(row(teamRankings, team), undefined);
    }
  }
});

test("a structured win does not complete a match whose phase is still in progress", async () => {
  const { pointsTable, teamRankings } = await runProjections([completedMatch({
    phase: "secondInnings",
    resultData: { type: "win", method: "normal", winnerTeamNameSnapshot: "North" },
    innings1: { battingTeam: "North", runs: 80, balls: 40, isDone: false },
    innings2: { battingTeam: "South", runs: 20, balls: 10, isDone: false },
  })]);
  for (const team of ["North", "South"]) {
    assert.equal(row(pointsTable, team).played, 0);
    assert.equal(row(pointsTable, team).won, 0);
    assert.equal(row(teamRankings, team), undefined);
  }
});

test("the team-ranking projection selects resultData.winnerTeamName and classifies that winner", async () => {
  const { teamRankings, teamRankingProjection } = await runProjections([completedMatch({
    resultData: { type: "win", method: "normal", winnerTeamName: "South" },
  })]);
  assert.match(teamRankingProjection, /(?:^|\s)resultData\.winnerTeamName(?:\s|$)/);
  assert.equal(row(teamRankings, "South").wins, 1);
  assert.equal(row(teamRankings, "North").losses, 1);
});

test("legacy completed matches without structured results still use completed scores", async () => {
  const { pointsTable, teamRankings } = await runProjections([completedMatch({ resultData: null })]);
  assert.equal(row(pointsTable, "North").won, 1);
  assert.equal(row(pointsTable, "South").lost, 1);
  assert.equal(row(teamRankings, "North").wins, 1);
  assert.equal(row(teamRankings, "South").losses, 1);
});

test("legacy completed winner without phase or innings completion flags feeds both projections", async () => {
  const { pointsTable, teamRankings } = await runProjections([completedMatch({
    phase: undefined,
    result: "North won by 10 runs",
    innings1: { battingTeam: "North", runs: 100, balls: 120, wickets: 5 },
    innings2: { battingTeam: "South", runs: 90, balls: 120, wickets: 6 },
  })]);
  assert.equal(row(pointsTable, "North").won, 1);
  assert.equal(row(pointsTable, "North").points, 2);
  assert.equal(row(pointsTable, "South").lost, 1);
  assert.equal(row(teamRankings, "North").wins, 1);
  assert.equal(row(teamRankings, "North").points, 3);
  assert.equal(row(teamRankings, "South").losses, 1);
});

test("missing-phase fallback rejects ambiguous team identities and malformed result text", async () => {
  const cases = [
    completedMatch({
      phase: undefined,
      teamA: "Red",
      teamAShort: "RED",
      teamB: "Blue",
      teamBShort: "RED",
      result: "RED won by 10 runs",
      innings1: { battingTeam: "Red", runs: 100 },
      innings2: { battingTeam: "Blue", runs: 90 },
    }),
    completedMatch({
      phase: undefined,
      result: "North won by many runs",
      innings1: { battingTeam: "North", runs: 100 },
      innings2: { battingTeam: "South", runs: 90 },
    }),
  ];
  for (const match of cases) {
    const { pointsTable, teamRankings } = await runProjections([match]);
    for (const team of [match.teamA, match.teamB]) {
      assert.equal(row(pointsTable, team).played, 0);
      assert.equal(row(pointsTable, team).won, 0);
      assert.equal(row(teamRankings, team), undefined);
    }
  }
});

test("an explicit nonterminal phase blocks the missing-phase legacy fallback", async () => {
  for (const phase of ["upcoming", "firstInnings", "secondInnings", "live"]) {
    const { pointsTable, teamRankings } = await runProjections([completedMatch({
      phase,
      result: "North won by 10 runs",
      innings1: { battingTeam: "North", runs: 100, balls: 120 },
      innings2: { battingTeam: "South", runs: 90, balls: 120 },
    })]);
    for (const team of ["North", "South"]) {
      assert.equal(row(pointsTable, team).played, 0, phase);
      assert.equal(row(pointsTable, team).won, 0, phase);
      assert.equal(row(teamRankings, team), undefined, phase);
    }
  }
});

test("completed ties award tie points to both teams without an ordinary win", async () => {
  const { pointsTable, teamRankings } = await runProjections([completedMatch({
    innings2: { battingTeam: "South", runs: 100, balls: 120, wickets: 5, isDone: true },
  })]);
  for (const team of ["North", "South"]) {
    assert.equal(row(pointsTable, team).won, 0);
    assert.equal(row(pointsTable, team).tied, 1);
    assert.equal(row(pointsTable, team).points, 1);
    assert.equal(row(teamRankings, team).wins, 0);
    assert.equal(row(teamRankings, team).ties, 1);
    assert.equal(row(teamRankings, team).points, 1);
  }
});

test("no-result with unequal partial scores gives zero wins and zero points in both projections", async () => {
  const { pointsTable, teamRankings } = await runProjections([completedMatch({
    phase: "noResult",
    result: "NO-RESULT",
    innings1: { battingTeam: "North", runs: 140, balls: 74, wickets: 1, isDone: false },
    innings2: { battingTeam: "South", runs: 35, balls: 18, wickets: 0, isDone: false },
  })]);
  for (const team of ["North", "South"]) {
    assert.equal(row(pointsTable, team).won, 0);
    assert.equal(row(pointsTable, team).points, 0);
    assert.equal(row(pointsTable, team).nr, 1);
    assert.equal(row(teamRankings, team).wins, 0);
    assert.equal(row(teamRankings, team).points, 0);
    assert.equal(row(teamRankings, team).noResults, 1);
  }
});

test("no-result text punctuation and case variants cannot turn partial scores into a winner", async () => {
  for (const result of [
    "No-Result", "No result", "No_Result", "No.Result", "No/Result", "No: Result",
    "NO RESULT", "no result", "  nO / . : rEsUlT  ",
  ]) {
    const { pointsTable, teamRankings } = await runProjections([completedMatch({
      phase: "secondInnings",
      result,
      innings1: { battingTeam: "North", runs: 80, balls: 40, isDone: false },
      innings2: { battingTeam: "South", runs: 20, balls: 10, isDone: false },
    })]);
    assert.equal(row(pointsTable, "North").won, 0, result);
    assert.equal(row(pointsTable, "North").points, 0, result);
    assert.equal(row(teamRankings, "North").wins, 0, result);
    assert.equal(row(teamRankings, "North").points, 0, result);
    assert.equal(row(pointsTable, "South").won, 0, result);
    assert.equal(row(pointsTable, "South").points, 0, result);
    assert.equal(row(teamRankings, "South").wins, 0, result);
    assert.equal(row(teamRankings, "South").points, 0, result);
  }
});

test("structured no-result with unequal partial scores receives no wins or points", async () => {
  const { pointsTable, teamRankings } = await runProjections([completedMatch({
    phase: "secondInnings",
    resultData: { type: "No_Result" },
    innings1: { battingTeam: "North", runs: 120, balls: 60, isDone: false },
    innings2: { battingTeam: "South", runs: 30, balls: 15, isDone: false },
  })]);
  for (const team of ["North", "South"]) {
    assert.equal(row(pointsTable, team).won, 0);
    assert.equal(row(pointsTable, team).points, 0);
    assert.equal(row(teamRankings, team).wins, 0);
    assert.equal(row(teamRankings, team).points, 0);
  }
});

test("abandoned and interrupted results cannot award a partial-score winner", async () => {
  for (const result of ["Abandoned", "Match interrupted"] ) {
    const { pointsTable, teamRankings } = await runProjections([completedMatch({
      result,
      phase: "secondInnings",
      innings1: { battingTeam: "North", runs: 90, balls: 45, isDone: false },
      innings2: { battingTeam: "South", runs: 15, balls: 8, isDone: false },
    })]);
    assert.equal(row(pointsTable, "North").won, 0);
    assert.equal(row(pointsTable, "North").points, 0);
    assert.equal(row(teamRankings, "North").wins, 0);
    assert.equal(row(teamRankings, "North").points, 0);
  }
});

test("terminal abandoned or interrupted phases override any apparent score result", async () => {
  for (const phase of ["abandoned", "interrupted"]) {
    const { pointsTable, teamRankings } = await runProjections([completedMatch({
      phase,
      result: "North won by 60 runs",
      innings1: { battingTeam: "North", runs: 80, balls: 40, isDone: false },
      innings2: { battingTeam: "South", runs: 20, balls: 10, isDone: false },
    })]);
    for (const team of ["North", "South"]) {
      assert.equal(row(pointsTable, team).won, 0, phase);
      assert.equal(row(pointsTable, team).points, 0, phase);
      assert.equal(row(teamRankings, team).wins, 0, phase);
      assert.equal(row(teamRankings, team).points, 0, phase);
    }
  }
});

test("completed status with an unfinished innings and no terminal result is excluded", async () => {
  const { pointsTable, teamRankings } = await runProjections([completedMatch({
    phase: "secondInnings",
    innings1: { battingTeam: "North", runs: 70, balls: 30, isDone: false },
    innings2: { battingTeam: "South", runs: 10, balls: 5, isDone: false },
  })]);
  for (const team of ["North", "South"]) {
    assert.equal(row(pointsTable, team).played, 0);
    assert.equal(row(pointsTable, team).points, 0);
    assert.equal(row(teamRankings, team), undefined);
  }
});

test("structured DLS winner is respected instead of comparing ordinary innings scores", async () => {
  const { pointsTable, teamRankings } = await runProjections([completedMatch({
    resultData: { type: "win", method: "DLS", winnerTeamNameSnapshot: "South" },
    innings1: { battingTeam: "North", runs: 150, balls: 90, isDone: true },
    innings2: { battingTeam: "South", runs: 90, balls: 60, isDone: true },
  })]);
  assert.equal(row(pointsTable, "South").won, 1);
  assert.equal(row(pointsTable, "North").won, 0);
  assert.equal(row(teamRankings, "South").wins, 1);
  assert.equal(row(teamRankings, "North").wins, 0);
  assert.equal(row(teamRankings, "South").points, 3);
});

test("DLS metadata suppresses team-ranking bonuses from ordinary innings margins", async () => {
  const { pointsTable, teamRankings } = await runProjections([completedMatch({
    result: "South won by 5 wickets",
    resultData: { method: "DLS" },
    innings1: { battingTeam: "North", runs: 100, balls: 120, wickets: 3, isDone: true },
    innings2: { battingTeam: "South", runs: 250, balls: 100, wickets: 4, isDone: true },
  })]);
  assert.equal(row(pointsTable, "South").won, 1);
  assert.equal(row(pointsTable, "South").points, 2);
  assert.equal(row(teamRankings, "South").wins, 1);
  assert.equal(row(teamRankings, "South").points, 3);
});
