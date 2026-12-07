"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const mongoose = require("mongoose");
const { openIntegrationRun } = require("../helpers/mongoIntegrationHarness");
const { serializeMatch } = require("../../services/matchSerializer");
const { classifyMatchResult } = require("../../utils/matchResultClassification");

const majority = { w: "majority", wtimeout: 15000 };

const responseRecorder = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const scoringRequest = (matchId, actionId, expectedVersion, body = {}) => ({
  params: { id: String(matchId) },
  body,
  get(name) {
    const key = String(name).toLowerCase();
    if (key === "idempotency-key") return actionId;
    if (key === "if-match-version") return String(expectedVersion);
    return null;
  },
});

const regulationInnings = (battingTeam, bowlingTeam, runs, balls = 12) => ({
  battingTeam,
  bowlingTeam,
  runs,
  balls,
  wickets: 2,
  extras: 0,
  isDone: true,
  batsmen: [],
  bowlers: [],
});

const legacySuperOverInnings = (battingTeam, bowlingTeam, runs) => ({
  battingTeam,
  bowlingTeam,
  runs,
  balls: 6,
  wickets: 0,
  extras: 0,
  isDone: true,
  batsmen: [],
  bowlers: [],
  events: [],
  historyBase: null,
  historyBoundaryReason: "",
  eventHistoryInitialized: false,
  redoStack: [],
  rulesVersion: 1,
});

const createCompletedMatch = (Match, tournamentId, fields) => Match.create({
  teamA: "Team A",
  teamB: "Team B",
  format: "T20",
  overs: 2,
  tournament: tournamentId,
  status: "completed",
  phase: "finished",
  innings1: regulationInnings("Team A", "Team B", 30),
  innings2: regulationInnings("Team B", "Team A", 30),
  statistics: { players: [] },
  ...fields,
});

const readMatch = (Match, id) => Match.findById(id)
  .readConcern("majority")
  .exec();

const completedSuperOverCase = async ({
  Match,
  liveScoringController,
  tournamentId,
  regulationWinnerId,
  regulationDecidedAt,
  tag,
  firstRuns,
  secondRuns,
  expectedKind,
  expectedWinner,
}) => {
  const originalRegulation = {
    type: "tie",
    method: "normal",
    winnerTeamNameSnapshot: "Team A",
    winnerTeamId: regulationWinnerId,
    decidedAt: regulationDecidedAt,
  };
  const regulationMatch = await createCompletedMatch(Match, tournamentId, {
    result: "Match tied",
    resultData: originalRegulation,
  });
  const beforeStart = await readMatch(Match, regulationMatch._id);
  assert.equal(beforeStart.status, "completed");
  assert.equal(beforeStart.resultData.type, "tie");
  assert.equal(beforeStart.resultData.winnerTeamId.toHexString(), regulationWinnerId.toHexString());

  const startResponse = responseRecorder();
  await liveScoringController.startSuperOver(scoringRequest(
    regulationMatch._id,
    `${tag}-start-${randomUUID()}`,
    beforeStart.__v,
  ), startResponse);
  assert.equal(startResponse.statusCode, 200, JSON.stringify(startResponse.body));
  assert.equal(startResponse.body.match.isSuperOver, true);
  assert.equal(startResponse.body.match.status, "live");
  await liveScoringController._test.waitForDerivedRebuilds();

  const started = await readMatch(Match, regulationMatch._id);
  assert.equal(started.isSuperOver, true);
  assert.equal(started.status, "live");
  assert.equal(started.phase, "firstInnings");
  assert.equal(started.result, "");
  assert.equal(started.resultData.type, "tie", "regulation outcome remains while the Super Over is in progress");
  assert.equal(started.resultData.method, "normal");
  assert.equal(started.resultData.regulationResultData, undefined);

  // Seed persisted, legacy-format completed over scores; finalization and result
  // synchronization below run through the production live-scoring controller.
  const scored = await readMatch(Match, regulationMatch._id);
  scored.superOverInnings1 = legacySuperOverInnings("Team B", "Team A", firstRuns);
  scored.superOverInnings2 = legacySuperOverInnings("Team A", "Team B", secondRuns);
  scored.currentInnings = 2;
  scored.markModified("superOverInnings1");
  scored.markModified("superOverInnings2");
  await scored.save();

  const beforeFinish = await readMatch(Match, regulationMatch._id);
  assert.equal(beforeFinish.status, "live");
  assert.equal(beforeFinish.superOverInnings1.runs, firstRuns);
  assert.equal(beforeFinish.superOverInnings2.runs, secondRuns);
  assert.equal(beforeFinish.resultData.type, "tie");

  const finishResponse = responseRecorder();
  await liveScoringController.setMatchStatus(scoringRequest(
    regulationMatch._id,
    `${tag}-finish-${randomUUID()}`,
    beforeFinish.__v,
    { status: "completed" },
  ), finishResponse);
  assert.equal(finishResponse.statusCode, 200, JSON.stringify(finishResponse.body));
  assert.equal(finishResponse.body.success, true);
  assert.equal(finishResponse.body.match.status, "completed");
  assert.equal(finishResponse.body.match.phase, "finished");
  await liveScoringController._test.waitForDerivedRebuilds();

  const persisted = await readMatch(Match, regulationMatch._id);
  const finalText = expectedWinner ? `${expectedWinner} won the Super Over` : "Super Over tied";
  assert.equal(persisted.status, "completed");
  assert.equal(persisted.phase, "finished");
  assert.equal(persisted.result, finalText);
  assert.equal(persisted.resultData.method, "super-over");
  assert.equal(persisted.resultData.type, expectedKind);
  assert.equal(persisted.resultData.winnerTeamNameSnapshot, expectedWinner);
  assert.equal(persisted.resultData.winnerTeamId, null);
  assert.equal(persisted.resultData.marginType, expectedWinner ? "super-over" : null);
  assert.equal(persisted.resultData.marginValue, 0);
  assert.equal(persisted.resultData.regulationResultData.type, "tie");
  assert.equal(persisted.resultData.regulationResultData.winnerTeamNameSnapshot, "Team A");
  assert.ok(persisted.resultData.regulationResultData.winnerTeamId instanceof mongoose.Types.ObjectId);
  assert.equal(persisted.resultData.regulationResultData.winnerTeamId.toHexString(), regulationWinnerId.toHexString());
  assert.ok(persisted.resultData.regulationResultData.decidedAt instanceof Date);
  assert.equal(persisted.resultData.regulationResultData.decidedAt.getTime(), regulationDecidedAt.getTime());
  assert.ok(persisted.resultData.decidedAt instanceof Date);

  const classification = classifyMatchResult(persisted);
  assert.equal(classification.kind, expectedKind);
  assert.equal(classification.winner, expectedWinner);

  const serialized = serializeMatch(persisted);
  assert.equal(serialized.resultData.type, expectedKind);
  assert.equal(serialized.resultData.winnerTeamNameSnapshot, expectedWinner);
  assert.equal(serialized.resultData.method, "super-over");
  assert.ok(serialized.resultData.regulationResultData.winnerTeamId instanceof mongoose.Types.ObjectId);
  assert.equal(serialized.resultData.regulationResultData.winnerTeamId.toHexString(), regulationWinnerId.toHexString());
  assert.equal(serialized.resultData.regulationResultData.decidedAt.getTime(), regulationDecidedAt.getTime());

  const decidedAt = persisted.resultData.decidedAt.getTime();
  const regulationId = persisted.resultData.regulationResultData.winnerTeamId.toHexString();
  const repeatedSync = await readMatch(Match, regulationMatch._id);
  liveScoringController._test.synchronizeMatch(repeatedSync);
  const synchronizedResult = repeatedSync.resultData;
  assert.equal(synchronizedResult.decidedAt.getTime(), decidedAt);
  assert.equal(synchronizedResult.winnerTeamNameSnapshot, expectedWinner);
  assert.equal(synchronizedResult.regulationResultData.winnerTeamId.toHexString(), regulationId);
  await repeatedSync.save();

  const afterRepeatedSync = await readMatch(Match, regulationMatch._id);
  assert.equal(afterRepeatedSync.resultData.decidedAt.getTime(), decidedAt);
  assert.equal(afterRepeatedSync.result, finalText);
  assert.equal(classifyMatchResult(afterRepeatedSync).kind, expectedKind);
  assert.equal(classifyMatchResult(afterRepeatedSync).winner, expectedWinner);

  const versionBeforeRepeat = afterRepeatedSync.__v;
  const repeatedCompletion = responseRecorder();
  await liveScoringController.setMatchStatus(scoringRequest(
    regulationMatch._id,
    `${tag}-repeat-${randomUUID()}`,
    versionBeforeRepeat,
    { status: "completed" },
  ), repeatedCompletion);
  assert.equal(repeatedCompletion.statusCode, 200, JSON.stringify(repeatedCompletion.body));
  assert.equal(repeatedCompletion.body.idempotent, true);
  const afterRepeatedCompletion = await readMatch(Match, regulationMatch._id);
  assert.equal(afterRepeatedCompletion.__v, versionBeforeRepeat, "idempotent completion must not save another mutation");
  assert.equal(afterRepeatedCompletion.resultData.decidedAt.getTime(), decidedAt);

  return {
    id: regulationMatch._id,
    regulation: originalRegulation,
    beforeStart,
    beforeFinish,
    persisted: afterRepeatedCompletion,
    serialized,
    classification,
    response: finishResponse,
  };
};

test("real MongoDB Super Over result persistence, repeated completion, and tournament standings", async (t) => {
  const run = await openIntegrationRun();
  let cleaned = false;
  let liveScoringController = null;

  try {
    run.markWriteAttempted();
    const Match = require("../../models/Match");
    const { Tournament } = require("../../models/other");
    liveScoringController = require("../../controllers/liveScoringController");
    const matchController = require("../../controllers/matchController");
    for (const model of [Match, Tournament]) model.schema.set("writeConcern", majority);
    await Promise.all([Match.init(), Tournament.init()]);

    const smokeId = new mongoose.Types.ObjectId();
    const smokeCollection = run.connection.db.collection("stage_2b6_majority_smoke");
    const smokeWrite = await smokeCollection.insertOne({ _id: smokeId, marker: "majority" }, { writeConcern: majority });
    assert.equal(smokeWrite.acknowledged, true);
    const smokeRead = await smokeCollection.findOne({ _id: smokeId }, { readConcern: { level: "majority" } });
    assert.equal(smokeRead.marker, "majority");
    await smokeCollection.deleteOne({ _id: smokeId }, { writeConcern: majority });
    t.diagnostic(`database=${run.databaseName}; harness validated replica membership; majority insert/read-back succeeded before Super Over tests`);

    const tournament = await Tournament.create({
      name: `Super Over Integration ${randomUUID()}`,
      teams: ["Team A", "Team B"],
    });
    const regulationWinnerId = new mongoose.Types.ObjectId();
    const regulationDecidedAt = new Date("2026-01-15T12:30:00.000Z");

    const superOverCases = [
      { tag: "team-a", firstRuns: 5, secondRuns: 6, expectedKind: "win", expectedWinner: "Team A" },
      { tag: "team-b", firstRuns: 6, secondRuns: 5, expectedKind: "win", expectedWinner: "Team B" },
      { tag: "tie", firstRuns: 5, secondRuns: 5, expectedKind: "tie", expectedWinner: null },
    ];
    const completedSuperOvers = [];
    for (const scenario of superOverCases) {
      const completed = await completedSuperOverCase({
        Match,
        liveScoringController,
        tournamentId: tournament._id,
        regulationWinnerId,
        regulationDecidedAt,
        ...scenario,
      });
      completedSuperOvers.push(completed);
      t.diagnostic(`${scenario.tag}: HTTP ${completed.response.statusCode}; persisted result=${completed.persisted.result}; resultData=${completed.persisted.resultData.type}/${completed.persisted.resultData.method}/${completed.persisted.resultData.winnerTeamNameSnapshot}; regulation winner ObjectId preserved=${completed.persisted.resultData.regulationResultData.winnerTeamId.toHexString()}; classification=${completed.classification.kind}:${completed.classification.winner || "tie"}`);
    }

    // G: legacy and ordinary result formats are read from persisted Match documents.
    const legacyMatches = await Match.create([
      {
        teamA: "Team A", teamB: "Team B", format: "T20", overs: 2, tournament: tournament._id,
        status: "completed", phase: "finished", result: "Team A won by 10 runs",
        resultData: { type: "win", method: "normal", winnerTeamNameSnapshot: "Team A" },
        innings1: regulationInnings("Team A", "Team B", 100), innings2: regulationInnings("Team B", "Team A", 90),
      },
      {
        teamA: "Team A", teamB: "Team B", format: "T20", overs: 2, tournament: tournament._id,
        status: "completed", phase: "finished", result: "Match tied",
        resultData: { type: "tie", method: "normal" },
        innings1: regulationInnings("Team A", "Team B", 50), innings2: regulationInnings("Team B", "Team A", 50),
      },
      {
        teamA: "Team A", teamB: "Team B", format: "T20", overs: 2, tournament: tournament._id,
        status: "completed", phase: "noResult", result: "NO: RESULT",
        resultData: { type: "no-result" },
        innings1: regulationInnings("Team A", "Team B", 90, 6), innings2: regulationInnings("Team B", "Team A", 10, 3),
      },
      {
        teamA: "Team A", teamB: "Team B", format: "T20", overs: 2, tournament: tournament._id,
        status: "completed", phase: "finished", result: "Team B won by 4 wickets",
        innings1: regulationInnings("Team A", "Team B", 80), innings2: regulationInnings("Team B", "Team A", 81),
      },
      {
        teamA: "Team A", teamB: "Team B", format: "T20", overs: 2, tournament: tournament._id,
        status: "completed", phase: "finished", result: "Match tied",
        innings1: regulationInnings("Team A", "Team B", 60), innings2: regulationInnings("Team B", "Team A", 60),
      },
    ]);
    const expectedLegacyKinds = ["win", "tie", "no-result", "win", "tie"];
    const expectedLegacyWinners = ["Team A", null, null, "Team B", null];
    for (let index = 0; index < legacyMatches.length; index += 1) {
      const persisted = await readMatch(Match, legacyMatches[index]._id);
      const classification = classifyMatchResult(persisted);
      assert.equal(classification.kind, expectedLegacyKinds[index]);
      assert.equal(classification.winner, expectedLegacyWinners[index]);
    }

    const persistedSuperOvers = await Promise.all(completedSuperOvers.map(({ id }) => readMatch(Match, id)));
    const superOverClassifications = persistedSuperOvers.map((match) => classifyMatchResult(match));
    assert.deepEqual(superOverClassifications.map(({ kind, winner }) => ({ kind, winner })), [
      { kind: "win", winner: "Team A" },
      { kind: "win", winner: "Team B" },
      { kind: "tie", winner: null },
    ]);

    const pointsTable = await matchController.rebuildPointsTable(String(tournament._id));
    const pointsByTeam = Object.fromEntries(pointsTable.map((row) => [row.team, row]));
    for (const team of ["Team A", "Team B"]) {
      assert.deepEqual({
        played: pointsByTeam[team].played,
        won: pointsByTeam[team].won,
        lost: pointsByTeam[team].lost,
        tied: pointsByTeam[team].tied,
        nr: pointsByTeam[team].nr,
        points: pointsByTeam[team].points,
      }, { played: 8, won: 2, lost: 2, tied: 3, nr: 1, points: 7 });
    }
    assert.equal(pointsByTeam["Team A"].points, pointsByTeam["Team B"].points);
    const leaderboardMatches = await matchController._leaderboardTest.loadTournamentMatches(
      await Tournament.findById(tournament._id).select("matches").lean(),
      matchController._leaderboardTest.dataProjection,
    );
    const loadedSuperOvers = new Map(leaderboardMatches.map((match) => [String(match._id), match]));
    for (let index = 0; index < completedSuperOvers.length; index += 1) {
      const match = loadedSuperOvers.get(String(completedSuperOvers[index].id));
      assert.ok(match, "persisted completed Super Over must remain in tournament source matches");
      assert.equal(match.status, "completed");
      assert.equal(match.resultData.type, superOverClassifications[index].kind);
      assert.equal(match.result, persistedSuperOvers[index].result);
    }
    t.diagnostic(`leaderboard/standings consumer: ${leaderboardMatches.length} completed matches loaded; Super Over outcomes classified from final resultData; standings A=${JSON.stringify(pointsByTeam["Team A"])}, B=${JSON.stringify(pointsByTeam["Team B"])}`);
  } finally {
    if (liveScoringController) await liveScoringController._test.waitForDerivedRebuilds().catch(() => {});
    cleaned = await run.cleanup();
    t.diagnostic(`cleanup dropped only this harness-owned database and verified absence: ${cleaned}`);
  }

  assert.equal(cleaned, true, "the current run's generated database must be absent after cleanup");
});
