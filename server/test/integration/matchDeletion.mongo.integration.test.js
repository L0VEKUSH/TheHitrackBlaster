"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const mongoose = require("mongoose");
const { openIntegrationRun } = require("../helpers/mongoIntegrationHarness");

const majority = { w: "majority", wtimeout: 15000 };
let Match;
let MatchOperation;
let Player;
let Tournament;
let matchController;
let playerController;
let createMatch;

const matchIdForOperation = (operationId) => new mongoose.Types.ObjectId(
  operationId.replace(/-/g, "").slice(0, 24),
);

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

const createThroughController = async (payload, operationId) => {
  const response = responseRecorder();
  await createMatch({ body: { ...payload, assignmentOperationId: operationId } }, response);
  return response;
};

const deleteThroughController = async (matchId) => {
  const response = responseRecorder();
  await matchController.deleteMatch({ params: { id: String(matchId) } }, response);
  return response;
};

const counts = async () => ({
  matches: await Match.countDocuments({}),
  operations: await MatchOperation.countDocuments({}),
  tournaments: await Tournament.countDocuments({}),
  players: await Player.countDocuments({}),
});

const innings = ({ battingTeam, bowlingTeam, batter, runs, balls, bowler, conceded, wickets }) => ({
  battingTeam,
  bowlingTeam,
  runs,
  wickets,
  balls,
  isDone: true,
  batsmen: [{
    name: batter.name,
    nameSnapshot: batter.name,
    playerId: String(batter._id),
    runs: batter.score,
    balls: batter.balls,
    fours: batter.fours || 0,
    sixes: batter.sixes || 0,
    isOut: false,
  }],
  bowlers: [{
    name: bowler.name,
    nameSnapshot: bowler.name,
    playerId: String(bowler._id),
    runs: conceded,
    wickets,
    balls,
  }],
});

const setCompletedResult = async (matchId, teamA, teamB, p1, p2, scores) => {
  const match = await Match.findById(matchId).select("+creationOperationId +creationRequestHash");
  assert.ok(match, "seed Match must be present before setting its completed score");
  match.status = "completed";
  match.phase = "finished";
  match.result = `${teamA} won by 1 run`;
  match.resultData = { type: "win", winnerTeamName: teamA, method: "normal" };
  match.innings1 = innings({
    battingTeam: teamA,
    bowlingTeam: teamB,
    batter: { _id: p1._id, name: p1.name, score: scores.p1Runs, balls: scores.p1Balls, fours: scores.p1Fours, sixes: scores.p1Sixes },
    runs: scores.innings1Runs,
    balls: scores.innings1Balls,
    bowler: p2,
    conceded: scores.p2Conceded,
    wickets: scores.p2Wickets,
  });
  match.innings2 = innings({
    battingTeam: teamB,
    bowlingTeam: teamA,
    batter: { _id: p2._id, name: p2.name, score: scores.p2Runs, balls: scores.p2Balls },
    runs: scores.innings2Runs,
    balls: scores.innings2Balls,
    bowler: p1,
    conceded: scores.p1Conceded,
    wickets: scores.p1Wickets,
  });
  await match.save();
  return match;
};

const readOperation = (operationId) => MatchOperation.findById(operationId)
  .select("+requestHash +compatibleRequestHashes +creationIdentityHashes +stateToken +stateAction +resumeStatus +terminalCode")
  .lean()
  .exec();

test("real MongoDB match deletion, tombstones, associations, player stats, and concurrent deletes", async (t) => {
  const run = await openIntegrationRun();
  t.diagnostic(`database=${run.databaseName}; deleteMatch and createMatch controllers use real Mongoose models`);

  let cleaned = false;
  try {
    // Import models only after the harness proves the generated database is empty;
    // Mongoose auto-indexing must not race the harness's pre-write isolation check.
    Match = require("../../models/Match");
    MatchOperation = require("../../models/MatchOperation");
    Player = require("../../models/Player");
    ({ Tournament } = require("../../models/other"));
    matchController = require("../../controllers/matchController");
    playerController = require("../../controllers/playerController");
    createMatch = require("../../controllers/matchCreateController");

    for (const model of [Match, MatchOperation, Player, Tournament]) {
      model.schema.set("writeConcern", majority);
    }
    run.markWriteAttempted();
    await Promise.all([Match.init(), MatchOperation.init(), Player.init(), Tournament.init()]);

    const [p1, p2] = await Player.create([
      { name: "Delete Integration Batter", role: "Batsman" },
      { name: "Delete Integration Bowler", role: "Bowler" },
    ]);
    const unrelatedPlayer = await Player.create({
      name: "Keep Integration Player",
      role: "All-Rounder",
      team: "Keep Club",
      bio: "Unrelated profile fixture",
    });
    const [currentTournament, staleTournament, unrelatedTournament] = await Tournament.create([
      { name: "Delete Integration Current", teams: ["Delete Alpha", "Delete Beta"] },
      { name: "Delete Integration Legacy", teams: ["Delete Alpha", "Delete Beta"] },
      { name: "Delete Integration Unrelated", teams: ["Keep Gamma", "Keep Delta"] },
    ]);

    const originalPayload = {
      teamA: "Delete Alpha",
      teamB: "Delete Beta",
      format: "T20",
      tournament: String(currentTournament._id),
    };
    const createOperationId = randomUUID();
    const createResponse = await createThroughController(originalPayload, createOperationId);
    assert.equal(createResponse.statusCode, 201, JSON.stringify(createResponse.body));
    const targetMatchId = matchIdForOperation(createOperationId);
    assert.equal(String(createResponse.body.match._id), String(targetMatchId));

    await setCompletedResult(targetMatchId, "Delete Alpha", "Delete Beta", p1, p2, {
      p1Runs: 40, p1Balls: 30, p1Fours: 4, p1Sixes: 1,
      p2Runs: 15, p2Balls: 10,
      innings1Runs: 40, innings1Balls: 30, innings2Runs: 16, innings2Balls: 10,
      p2Conceded: 45, p2Wickets: 1, p1Conceded: 14, p1Wickets: 2,
    });

    const unrelatedMatchId = new mongoose.Types.ObjectId();
    const unrelatedMatch = await Match.create({
      _id: unrelatedMatchId,
      teamA: "Keep Gamma",
      teamB: "Keep Delta",
      format: "T20",
      status: "completed",
      phase: "finished",
      result: "Keep Gamma won by 1 run",
      resultData: { type: "win", winnerTeamName: "Keep Gamma", method: "normal" },
      tournament: unrelatedTournament._id,
      innings1: innings({
        battingTeam: "Keep Gamma", bowlingTeam: "Keep Delta",
        batter: { _id: p1._id, name: p1.name, score: 7, balls: 6 }, runs: 7, balls: 6,
        bowler: p2, conceded: 5, wickets: 0,
      }),
      innings2: innings({
        battingTeam: "Keep Delta", bowlingTeam: "Keep Gamma",
        batter: { _id: p2._id, name: p2.name, score: 5, balls: 4 }, runs: 6, balls: 6,
        bowler: p1, conceded: 6, wickets: 0,
      }),
    });

    // Simulate supported old Tournament.matches data. The current reference is
    // singular; the legacy tournament deliberately contains a duplicate.
    await Tournament.updateOne(
      { _id: currentTournament._id },
      { $push: { matches: targetMatchId } },
      { writeConcern: majority },
    );
    await Tournament.updateOne(
      { _id: staleTournament._id },
      { $push: { matches: { $each: [targetMatchId, targetMatchId] } } },
      { writeConcern: majority },
    );
    await Tournament.updateOne(
      { _id: unrelatedTournament._id },
      { $push: { matches: unrelatedMatch._id } },
      { writeConcern: majority },
    );

    assert.equal(await playerController.rebuildAllPlayerStats(), true);
    const p1Before = await Player.findById(p1._id).lean();
    const p2Before = await Player.findById(p2._id).lean();
    const unrelatedPlayerBefore = await Player.findById(unrelatedPlayer._id).lean();
    assert.equal(p1Before.batting.runs, 47);
    assert.equal(p1Before.batting.matches, 2);
    assert.equal(p2Before.batting.runs, 20);
    assert.equal(p2Before.batting.matches, 2);
    const unrelatedPlayerSnapshot = {
      name: unrelatedPlayerBefore.name,
      role: unrelatedPlayerBefore.role,
      team: unrelatedPlayerBefore.team,
      bio: unrelatedPlayerBefore.bio,
      batting: unrelatedPlayerBefore.batting,
      bowling: unrelatedPlayerBefore.bowling,
    };

    const operationBefore = await readOperation(createOperationId);
    assert.ok(operationBefore);
    assert.equal(operationBefore.status, "completed");
    assert.equal(String(operationBefore.matchId), String(targetMatchId));
    assert.equal(operationBefore.claimStatus, "released");
    const immutableIdentity = {
      requestHash: operationBefore.requestHash,
      compatibleRequestHashes: operationBefore.compatibleRequestHashes,
      creationIdentityHashes: operationBefore.creationIdentityHashes,
    };
    assert.ok(immutableIdentity.creationIdentityHashes.includes(immutableIdentity.requestHash));

    const beforeDeletion = await counts();
    assert.deepEqual(beforeDeletion, { matches: 2, operations: 1, tournaments: 3, players: 3 });
    t.diagnostic(`A before deletion: ${JSON.stringify(beforeDeletion)}; target=${targetMatchId}; stale duplicate refs=2; unrelatedMatch=${unrelatedMatchId}`);

    const deleted = await deleteThroughController(targetMatchId);
    assert.ok([200, 202].includes(deleted.statusCode), JSON.stringify(deleted.body));
    assert.equal(deleted.body.success, true);
    assert.equal(deleted.body.deleted, true);
    assert.equal(deleted.body.associationStatus, "cleaned");
    assert.equal(deleted.body.affectedTournamentIdsComplete, true);
    assert.deepEqual(deleted.body.remainingTournamentIds, []);
    assert.equal(deleted.body.remainingTournamentIdsComplete, true);
    assert.deepEqual(new Set(deleted.body.affectedTournamentIds), new Set([
      String(currentTournament._id), String(staleTournament._id),
    ]));
    assert.equal(deleted.body.playerStatistics.status, "rebuilt");

    const [missingTarget, currentAfter, staleAfter, unrelatedTournamentAfter, unrelatedMatchAfter, operationAfter] = await Promise.all([
      Match.findById(targetMatchId).lean(),
      Tournament.findById(currentTournament._id).lean(),
      Tournament.findById(staleTournament._id).lean(),
      Tournament.findById(unrelatedTournament._id).lean(),
      Match.findById(unrelatedMatchId).lean(),
      readOperation(createOperationId),
    ]);
    assert.equal(missingTarget, null);
    assert.ok(currentAfter && staleAfter && unrelatedTournamentAfter);
    assert.ok(!currentAfter.matches.some((id) => String(id) === String(targetMatchId)));
    assert.ok(!staleAfter.matches.some((id) => String(id) === String(targetMatchId)));
    assert.equal(unrelatedTournamentAfter.matches.length, 1);
    assert.equal(String(unrelatedTournamentAfter.matches[0]), String(unrelatedMatchId));
    assert.ok(unrelatedMatchAfter);
    assert.equal(operationAfter.status, "deleted");
    assert.equal(operationAfter.terminalCode, "MATCH_DELETED");
    assert.equal(operationAfter.stateToken, undefined);
    assert.equal(operationAfter.stateAction, undefined);
    assert.deepEqual({
      requestHash: operationAfter.requestHash,
      compatibleRequestHashes: operationAfter.compatibleRequestHashes,
      creationIdentityHashes: operationAfter.creationIdentityHashes,
    }, immutableIdentity);
    assert.equal(await Tournament.countDocuments({ matches: targetMatchId }), 0);

    const [p1After, p2After] = await Promise.all([
      Player.findById(p1._id).lean(),
      Player.findById(p2._id).lean(),
    ]);
    const unrelatedPlayerAfter = await Player.findById(unrelatedPlayer._id).lean();
    assert.equal(p1After.batting.runs, 7);
    assert.equal(p1After.batting.matches, 1);
    assert.equal(p1After.bowling.runs, 6);
    assert.equal(p1After.bowling.matches, 1);
    assert.equal(p2After.batting.runs, 5);
    assert.equal(p2After.batting.matches, 1);
    assert.equal(p2After.bowling.runs, 5);
    assert.equal(p2After.bowling.matches, 1);
    assert.deepEqual({
      name: unrelatedPlayerAfter.name,
      role: unrelatedPlayerAfter.role,
      team: unrelatedPlayerAfter.team,
      bio: unrelatedPlayerAfter.bio,
      batting: unrelatedPlayerAfter.batting,
      bowling: unrelatedPlayerAfter.bowling,
    }, unrelatedPlayerSnapshot);

    const afterDeletion = await counts();
    assert.deepEqual(afterDeletion, { matches: 1, operations: 1, tournaments: 3, players: 3 });
    t.diagnostic(`A successful deletion: HTTP ${deleted.statusCode}; after=${JSON.stringify(afterDeletion)}; tombstone=${operationAfter.status}/${operationAfter.terminalCode}; refs remaining=0; player runs p1=${p1After.batting.runs}, p2=${p2After.batting.runs}`);

    const repeated = await deleteThroughController(targetMatchId);
    assert.equal(repeated.statusCode, 404);
    assert.equal(repeated.body.deleted, false);
    assert.equal(repeated.body.code, "MATCH_NOT_FOUND");
    assert.deepEqual(await counts(), afterDeletion);
    const afterRepeated = await readOperation(createOperationId);
    assert.equal(afterRepeated.status, "deleted");
    assert.deepEqual({
      requestHash: afterRepeated.requestHash,
      compatibleRequestHashes: afterRepeated.compatibleRequestHashes,
      creationIdentityHashes: afterRepeated.creationIdentityHashes,
    }, immutableIdentity);
    t.diagnostic(`B repeated deletion: HTTP ${repeated.statusCode}:${repeated.body.code}; counts unchanged=${JSON.stringify(await counts())}; tombstone identity unchanged`);

    const replayAfterDelete = await createThroughController(originalPayload, createOperationId);
    assert.equal(replayAfterDelete.statusCode, 410, JSON.stringify(replayAfterDelete.body));
    assert.equal(replayAfterDelete.body.code, "MATCH_CREATE_OPERATION_DELETED");
    assert.equal(await Match.findById(targetMatchId).lean(), null);
    assert.deepEqual(await counts(), afterDeletion);
    assert.equal((await readOperation(createOperationId)).status, "deleted");
    t.diagnostic(`D create replay after delete: HTTP ${replayAfterDelete.statusCode}:${replayAfterDelete.body.code}; no Match recreated; counts=${JSON.stringify(await counts())}`);

    const concurrentTournament = await Tournament.create({
      name: "Delete Integration Concurrent",
      teams: ["Concurrent Alpha", "Concurrent Beta"],
    });
    const concurrentPayload = {
      teamA: "Concurrent Alpha",
      teamB: "Concurrent Beta",
      format: "T20",
      tournament: String(concurrentTournament._id),
    };
    const concurrentOperationId = randomUUID();
    const concurrentCreate = await createThroughController(concurrentPayload, concurrentOperationId);
    assert.equal(concurrentCreate.statusCode, 201, JSON.stringify(concurrentCreate.body));
    const concurrentMatchId = matchIdForOperation(concurrentOperationId);
    await Tournament.updateOne(
      { _id: concurrentTournament._id },
      { $push: { matches: concurrentMatchId } },
      { writeConcern: majority },
    );
    const beforeConcurrentDeletes = await counts();
    assert.deepEqual(beforeConcurrentDeletes, { matches: 2, operations: 2, tournaments: 4, players: 3 });

    const concurrentDeletes = await Promise.all([
      deleteThroughController(concurrentMatchId),
      deleteThroughController(concurrentMatchId),
    ]);
    const confirmedDeletes = concurrentDeletes.filter((response) => response.body?.deleted === true);
    assert.equal(confirmedDeletes.length, 1, JSON.stringify(concurrentDeletes.map((response) => response.body)));
    const loser = concurrentDeletes.find((response) => response.body?.deleted !== true);
    assert.ok(loser && (
      loser.statusCode === 404 && loser.body.code === "MATCH_NOT_FOUND" ||
      loser.statusCode === 202 && loser.body.deleted === false && [
        "MATCH_CREATE_OPERATION_BUSY",
        "MATCH_OPERATION_TRANSITION_CONFLICT",
      ].includes(loser.body.code)
    ), JSON.stringify(concurrentDeletes.map((response) => ({ status: response.statusCode, body: response.body }))));
    assert.equal(await Match.findById(concurrentMatchId).lean(), null);
    const concurrentTombstone = await readOperation(concurrentOperationId);
    assert.equal(concurrentTombstone.status, "deleted");
    const concurrentTournamentAfter = await Tournament.findById(concurrentTournament._id).lean();
    assert.ok(!concurrentTournamentAfter.matches.some((id) => String(id) === String(concurrentMatchId)));
    assert.equal(await Tournament.countDocuments({ matches: concurrentMatchId }), 0);
    assert.deepEqual(await counts(), { matches: 1, operations: 2, tournaments: 4, players: 3 });
    assert.ok(await Match.findById(unrelatedMatchId).lean());
    assert.deepEqual((await Tournament.findById(unrelatedTournament._id).lean()).matches.map(String), [String(unrelatedMatchId)]);
    t.diagnostic(`C concurrent deletion: responses=${concurrentDeletes.map((response) => `${response.statusCode}:${response.body.code || "deleted"}`).join(",")}; before=${JSON.stringify(beforeConcurrentDeletes)} after=${JSON.stringify(await counts())}; one tombstone=${concurrentTombstone.status}; unrelated match/reference preserved`);
  } finally {
    cleaned = await run.cleanup();
    t.diagnostic(`cleanup dropped only the generated test database: ${cleaned}`);
  }

  assert.equal(cleaned, true, "the current run's database must be removed after verification");
});
