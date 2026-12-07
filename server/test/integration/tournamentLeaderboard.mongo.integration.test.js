"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const mongoose = require("mongoose");
const {
  makeMongoUri,
  openIntegrationRun,
  validateReplicaSetMembership,
  validateTarget,
} = require("../helpers/mongoIntegrationHarness");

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

const matchIdForOperation = (operationId) => new mongoose.Types.ObjectId(
  operationId.replace(/-/g, "").slice(0, 24),
);

const runCreate = async (createMatch, payload, operationId) => {
  const response = responseRecorder();
  await createMatch({ body: { ...payload, assignmentOperationId: operationId } }, response);
  return response;
};

const playerRow = (playerId, nameSnapshot, overrides = {}) => ({
  playerId,
  nameSnapshot,
  runs: 0,
  balls: 0,
  fours: 0,
  sixes: 0,
  wickets: 0,
  ballsBowled: 0,
  runsConceded: 0,
  maidens: 0,
  points: 0,
  outs: 0,
  ...overrides,
});

const innings = (battingTeam, bowlingTeam, runs, balls, isDone = true) => ({
  battingTeam,
  bowlingTeam,
  runs,
  balls,
  wickets: 0,
  extras: 0,
  isDone,
  batsmen: [],
  bowlers: [],
});

const completedMatch = ({
  teamA,
  teamB,
  tournament,
  result,
  resultData,
  phase = "finished",
  innings1Runs = 100,
  innings2Runs = 90,
  inningsDone = true,
  players = [],
}) => ({
  teamA,
  teamB,
  format: "T20",
  overs: 2,
  tournament,
  status: "completed",
  phase,
  result,
  resultData,
  innings1: innings(teamA, teamB, innings1Runs, 12, inningsDone),
  innings2: innings(teamB, teamA, innings2Runs, 12, inningsDone),
  statistics: { players },
});

const counts = async (Match, MatchOperation, Tournament) => ({
  matches: await Match.countDocuments({}),
  operations: await MatchOperation.countDocuments({}),
  tournaments: await Tournament.countDocuments({}),
});

const readTournament = (Tournament, id) => Tournament.findById(id)
  .select("matches playerLeaderboards +playerLeaderboardRevision +playerLeaderboardSourceHash +assignmentClaims")
  .lean()
  .exec();

const readOperation = (MatchOperation, operationId) => MatchOperation.findById(operationId)
  .select("+requestHash +creationIdentityHashes +terminalCode")
  .lean()
  .exec();

const findPlayer = (leaderboards, playerId) =>
  leaderboards?.overall?.find((player) => player.playerId === playerId) || null;

const apiLeaderboards = async (tournamentController, tournamentId) => {
  const response = responseRecorder();
  await tournamentController.getLeaderboards({ params: { id: String(tournamentId) } }, response);
  return response;
};

test("real MongoDB tournament leaderboard calculation, association, revision CAS, and persisted cache", async (t) => {
  const run = await openIntegrationRun();
  t.diagnostic(`database=${run.databaseName}; leaderboard source, projection, and revision are verified through real MongoDB`);

  let cleaned = false;
  let secondConnection = null;
  try {
    // Load the application models only after the harness proves this generated database is empty.
    const Match = require("../../models/Match");
    const MatchOperation = require("../../models/MatchOperation");
    const Player = require("../../models/Player");
    const { Tournament } = require("../../models/other");
    const matchController = require("../../controllers/matchController");
    const tournamentController = require("../../controllers/tournamentController");
    const createMatch = require("../../controllers/matchCreateController");
    const ledger = require("../../utils/matchOperationLedger");

    for (const model of [Match, MatchOperation, Player, Tournament]) {
      model.schema.set("writeConcern", majority);
    }
    run.markWriteAttempted();
    await Promise.all([Match.init(), MatchOperation.init(), Player.init(), Tournament.init()]);

    const matchIndexes = await Match.collection.indexes();
    assert.ok(matchIndexes.some((index) => index.key?.tournament === 1 && index.key?.status === 1),
      "the actual collection must have the tournament/status source-query index");
    const tournamentIndexes = await Tournament.collection.indexes();
    assert.ok(tournamentIndexes.some((index) => index.name === "_id_" && index.key?._id === 1),
      "Tournament publication uses the document _id plus revision CAS; no separate leaderboard unique index is required");

    const [tournament, otherTournament] = await Tournament.create([
      {
        name: "Leaderboard Integration Main",
        teams: ["Red Club", "Blue Club", "Green Club"],
        rulesConfig: { points: { win: 2, tie: 1, noResult: 0, loss: 0 } },
      },
      { name: "Leaderboard Integration Other", teams: ["Red Club", "Blue Club", "Green Club"] },
    ]);

    const baseMatches = await Match.create([
      completedMatch({
        teamA: "Red Club",
        teamB: "Blue Club",
        tournament: tournament._id,
        result: "Red Club won by 10 runs",
        resultData: { type: "win", winnerTeamName: "Red Club", method: "normal" },
        innings1Runs: 100,
        innings2Runs: 90,
        players: [
          playerRow("red-batter", "Red Batter", { runs: 40, balls: 24, fours: 4, sixes: 2, points: 40, outs: 1 }),
          playerRow("blue-batter", "Blue Batter", { runs: 30, balls: 24, fours: 3, sixes: 1, points: 30, outs: 1 }),
          playerRow("red-bowler", "Red Bowler", { wickets: 2, ballsBowled: 12, runsConceded: 15, points: 20 }),
          playerRow("blue-bowler", "Blue Bowler", { wickets: 1, ballsBowled: 12, runsConceded: 20, points: 15 }),
        ],
      }),
      completedMatch({
        teamA: "Blue Club",
        teamB: "Green Club",
        tournament: tournament._id,
        result: "Match tied",
        resultData: { type: "tie", method: "normal" },
        innings1Runs: 50,
        innings2Runs: 50,
        players: [
          playerRow("tie-blue", "Blue Tie Batter", { runs: 20, balls: 12, fours: 2, sixes: 1, points: 12, outs: 0 }),
          playerRow("tie-green", "Green Tie Batter", { runs: 20, balls: 12, fours: 1, sixes: 2, points: 14, outs: 0 }),
        ],
      }),
      completedMatch({
        teamA: "Green Club",
        teamB: "Red Club",
        tournament: tournament._id,
        result: "No Result",
        resultData: { type: "no-result" },
        phase: "noResult",
        innings1Runs: 91,
        innings2Runs: 12,
        inningsDone: false,
        players: [playerRow("no-result-ghost", "No Result Ghost", {
          runs: 999, balls: 1, sixes: 99, wickets: 10, ballsBowled: 60, runsConceded: 1, points: 999,
        })],
      }),
    ]);
    const [winMatch, tieMatch, noResultMatch] = baseMatches;
    const beforeLifecycle = await counts(Match, MatchOperation, Tournament);

    const reassignmentCreateOperationId = randomUUID();
    const reassignmentCreate = await runCreate(createMatch, {
      teamA: "Red Club",
      teamB: "Blue Club",
      format: "T20",
      tournament: String(tournament._id),
    }, reassignmentCreateOperationId);
    assert.equal(reassignmentCreate.statusCode, 201, JSON.stringify(reassignmentCreate.body));
    const reassignedMatchId = matchIdForOperation(reassignmentCreateOperationId);
    const reassignedMatch = await Match.findById(reassignedMatchId);
    reassignedMatch.status = "completed";
    reassignedMatch.phase = "finished";
    reassignedMatch.result = "Red Club won by 50 runs";
    reassignedMatch.resultData = { type: "win", winnerTeamName: "Red Club", method: "normal" };
    reassignedMatch.statistics = { players: [
      playerRow("reassigned-ghost", "Reassigned Player", { runs: 500, balls: 10, sixes: 20, points: 500 }),
    ] };
    await reassignedMatch.save();

    const deleteCreateOperationId = randomUUID();
    const deleteCreate = await runCreate(createMatch, {
      teamA: "Green Club",
      teamB: "Red Club",
      format: "T20",
      tournament: String(tournament._id),
    }, deleteCreateOperationId);
    assert.equal(deleteCreate.statusCode, 201, JSON.stringify(deleteCreate.body));
    const deletedMatchId = matchIdForOperation(deleteCreateOperationId);
    const deletionCandidate = await Match.findById(deletedMatchId);
    deletionCandidate.status = "completed";
    deletionCandidate.phase = "finished";
    deletionCandidate.result = "Green Club won by 700 runs";
    deletionCandidate.resultData = { type: "win", winnerTeamName: "Green Club", method: "normal" };
    deletionCandidate.statistics = { players: [
      playerRow("deleted-ghost", "Deleted Player", { runs: 700, balls: 10, points: 700 }),
    ] };
    await deletionCandidate.save();

    const legacyPush = await Tournament.updateOne({ _id: tournament._id }, {
      $push: { matches: { $each: [reassignedMatchId, deletedMatchId] } },
    }, { writeConcern: majority });
    assert.equal(legacyPush.acknowledged, true);
    assert.equal(legacyPush.matchedCount, 1);
    assert.equal(legacyPush.modifiedCount, 1);

    const beforeReassignment = await counts(Match, MatchOperation, Tournament);
    const assignmentOperationId = randomUUID();
    const updateResponse = responseRecorder();
    await matchController.updateMatch({
      params: { id: String(reassignedMatchId) },
      body: {
        tournament: String(otherTournament._id),
        assignmentOperationId,
        expectedStateVersion: reassignedMatch.__v,
      },
    }, updateResponse);
    assert.ok([200, 202].includes(updateResponse.statusCode), JSON.stringify(updateResponse.body));
    assert.equal(updateResponse.body.success, true);
    assert.equal(updateResponse.body.associationStatus, "authoritative");
    const [reassignedAfter, assignmentOperation, mainAfterReassignment, otherAfterReassignment] = await Promise.all([
      Match.findById(reassignedMatchId).select("+lastTournamentAssignmentOperationId +lastTournamentAssignmentSourceId +lastTournamentAssignmentDestinationId").lean(),
      readOperation(MatchOperation, assignmentOperationId),
      readTournament(Tournament, tournament._id),
      readTournament(Tournament, otherTournament._id),
    ]);
    assert.equal(String(reassignedAfter.tournament), String(otherTournament._id));
    assert.equal(reassignedAfter.lastTournamentAssignmentOperationId, assignmentOperationId);
    assert.equal(String(reassignedAfter.lastTournamentAssignmentSourceId), String(tournament._id));
    assert.equal(String(reassignedAfter.lastTournamentAssignmentDestinationId), String(otherTournament._id));
    assert.equal(assignmentOperation.status, "completed");
    assert.equal(assignmentOperation.claimStatus, "released");
    assert.ok(mainAfterReassignment.matches.some((id) => String(id) === String(reassignedMatchId)),
      "the old Tournament.matches entry remains as stale read-only legacy data");
    assert.ok(!otherAfterReassignment.matches.some((id) => String(id) === String(reassignedMatchId)),
      "reassignment does not append a destination legacy-array entry");
    assert.deepEqual(await counts(Match, MatchOperation, Tournament), {
      matches: beforeReassignment.matches,
      operations: beforeReassignment.operations + 1,
      tournaments: beforeReassignment.tournaments,
    });

    const beforeDelete = await counts(Match, MatchOperation, Tournament);
    const deleteResponse = responseRecorder();
    const matchControllerForDelete = matchController.deleteMatch;
    await matchControllerForDelete({ params: { id: String(deletedMatchId) } }, deleteResponse);
    assert.ok([200, 202].includes(deleteResponse.statusCode), JSON.stringify(deleteResponse.body));
    assert.equal(deleteResponse.body.success, true);
    assert.equal(deleteResponse.body.deleted, true);
    assert.equal(await Match.findById(deletedMatchId).lean(), null);
    const deleteTombstone = await readOperation(MatchOperation, deleteCreateOperationId);
    assert.equal(deleteTombstone.status, "deleted");
    const mainAfterDelete = await readTournament(Tournament, tournament._id);
    assert.ok(!mainAfterDelete.matches.some((id) => String(id) === String(deletedMatchId)));
    assert.deepEqual(await counts(Match, MatchOperation, Tournament), {
      matches: beforeDelete.matches - 1,
      operations: beforeDelete.operations,
      tournaments: beforeDelete.tournaments,
    });
    t.diagnostic(`B association lifecycle: before reassignment=${JSON.stringify(beforeReassignment)} after=${JSON.stringify(await counts(Match, MatchOperation, Tournament))}; reassigned Match.tournament=${reassignedAfter.tournament}, stale source reference retained and destination reference absent; delete HTTP ${deleteResponse.statusCode}, Match absent, tombstone=${deleteTombstone.status}, deleted reference cleaned`);

    const beforeInitialBuild = await counts(Match, MatchOperation, Tournament);
    const initialLeaderboard = await matchController.rebuildPlayerLeaderboards(String(tournament._id));
    assert.equal(initialLeaderboard.publication.status, "published", JSON.stringify(initialLeaderboard.publication));
    const persistedInitial = await readTournament(Tournament, tournament._id);
    assert.equal(persistedInitial.playerLeaderboardRevision, initialLeaderboard.publication.revision);
    assert.equal(persistedInitial.playerLeaderboardSourceHash, initialLeaderboard.publication.sourceHash);
    assert.match(persistedInitial.playerLeaderboardSourceHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(persistedInitial.playerLeaderboards).sort(), [
      "average", "bowlingAverage", "economy", "fours", "overall", "sixes", "strike",
    ]);
    const expectedOverallIds = ["blue-batter", "blue-bowler", "red-batter", "red-bowler", "tie-blue", "tie-green"].sort();
    assert.deepEqual(persistedInitial.playerLeaderboards.overall.map((player) => player.playerId).sort(), expectedOverallIds);
    assert.equal(findPlayer(persistedInitial.playerLeaderboards, "no-result-ghost"), null);
    assert.equal(findPlayer(persistedInitial.playerLeaderboards, "reassigned-ghost"), null);
    assert.equal(findPlayer(persistedInitial.playerLeaderboards, "deleted-ghost"), null);

    const redBatter = findPlayer(persistedInitial.playerLeaderboards, "red-batter");
    assert.equal(redBatter.runs, 40);
    assert.equal(redBatter.points, 40);
    assert.equal(redBatter.strikeRate, 167);
    assert.equal(redBatter.battingAverage, 40);
    assert.equal(persistedInitial.playerLeaderboards.sixes.find((player) => player.playerId === "red-batter").sixes, 2);
    const redBowler = persistedInitial.playerLeaderboards.bowlingAverage.find((player) => player.playerId === "red-bowler");
    assert.equal(redBowler.wickets, 2);
    assert.equal(redBowler.runsConceded, 15);
    assert.equal(redBowler.bowlingAverage, 7.5);
    assert.equal(persistedInitial.playerLeaderboards.economy.find((player) => player.playerId === "red-bowler").economy, 7.5);

    const pointsTable = await matchController.rebuildPointsTable(String(tournament._id));
    const pointsByTeam = Object.fromEntries(pointsTable.map((row) => [row.team, row]));
    assert.deepEqual({ played: pointsByTeam["Red Club"].played, won: pointsByTeam["Red Club"].won, lost: pointsByTeam["Red Club"].lost, tied: pointsByTeam["Red Club"].tied, nr: pointsByTeam["Red Club"].nr, points: pointsByTeam["Red Club"].points },
      { played: 2, won: 1, lost: 0, tied: 0, nr: 1, points: 2 });
    assert.deepEqual({ played: pointsByTeam["Blue Club"].played, won: pointsByTeam["Blue Club"].won, lost: pointsByTeam["Blue Club"].lost, tied: pointsByTeam["Blue Club"].tied, nr: pointsByTeam["Blue Club"].nr, points: pointsByTeam["Blue Club"].points },
      { played: 2, won: 0, lost: 1, tied: 1, nr: 0, points: 1 });
    assert.deepEqual({ played: pointsByTeam["Green Club"].played, won: pointsByTeam["Green Club"].won, lost: pointsByTeam["Green Club"].lost, tied: pointsByTeam["Green Club"].tied, nr: pointsByTeam["Green Club"].nr, points: pointsByTeam["Green Club"].points },
      { played: 2, won: 0, lost: 0, tied: 1, nr: 1, points: 1 });
    assert.deepEqual(await counts(Match, MatchOperation, Tournament), beforeInitialBuild,
      "calculating and publishing projections must not create or delete source documents");
    t.diagnostic(`A initial persisted calculation: source documents=${JSON.stringify(beforeInitialBuild)}; revision=${persistedInitial.playerLeaderboardRevision}, hash=${persistedInitial.playerLeaderboardSourceHash}; overall IDs=${JSON.stringify(expectedOverallIds)}; Red/Blue/Green points=${JSON.stringify(pointsByTeam)}`);

    const apiReadOne = await apiLeaderboards(tournamentController, tournament._id);
    assert.equal(apiReadOne.statusCode, 200, JSON.stringify(apiReadOne.body));
    assert.equal(apiReadOne.body.publication.status, "published");
    assert.equal(apiReadOne.body.publication.cached, true);
    const apiReadTwo = await apiLeaderboards(tournamentController, tournament._id);
    assert.equal(apiReadTwo.statusCode, 200, JSON.stringify(apiReadTwo.body));
    assert.equal(apiReadTwo.body.publication.cached, true);
    assert.equal(apiReadTwo.body.publication.revision, persistedInitial.playerLeaderboardRevision);
    assert.equal((await readTournament(Tournament, tournament._id)).playerLeaderboardRevision, persistedInitial.playerLeaderboardRevision,
      "unchanged reads must not cause an unnecessary projection publication");

    const integrationHarness = require("../helpers/mongoIntegrationHarness");
    const secondUri = makeMongoUri(run.databaseName);
    validateTarget(secondUri, run.databaseName);
    secondConnection = mongoose.createConnection(secondUri, {
      serverSelectionTimeoutMS: 8000,
      connectTimeoutMS: 5000,
    });
    await secondConnection.asPromise();
    assert.equal(secondConnection.name, run.databaseName);
    assert.equal(secondConnection.db.databaseName, run.databaseName);
    assert.equal(secondConnection.host, "127.0.0.1");
    assert.ok([27118, 27119, 27120].includes(Number(secondConnection.port)));
    const secondAdmin = secondConnection.db.admin();
    validateReplicaSetMembership(
      await secondAdmin.command({ hello: 1 }),
      await secondAdmin.command({ replSetGetConfig: 1 }),
    );
    const rawSecondContextSnapshot = await secondConnection.db
      .collection(Tournament.collection.collectionName)
      .findOne({ _id: tournament._id });
    const secondTournamentModel = secondConnection.model("Tournament", Tournament.schema);
    const secondContextSnapshot = await secondTournamentModel.findById(tournament._id)
      .select("playerLeaderboards +playerLeaderboardRevision +playerLeaderboardSourceHash")
      .lean()
      .exec();
    t.diagnostic(`second connection snapshot: collection=${Tournament.collection.collectionName}; rawRevision=${rawSecondContextSnapshot?.playerLeaderboardRevision}; modelRevision=${secondContextSnapshot?.playerLeaderboardRevision}; rawHashPresent=${Boolean(rawSecondContextSnapshot?.playerLeaderboardSourceHash)}; modelHashPresent=${Boolean(secondContextSnapshot?.playerLeaderboardSourceHash)}`);
    assert.ok(rawSecondContextSnapshot, "the independent connection must read the persisted Tournament document");
    assert.equal(rawSecondContextSnapshot.playerLeaderboardRevision, persistedInitial.playerLeaderboardRevision);
    assert.equal(rawSecondContextSnapshot.playerLeaderboardSourceHash, persistedInitial.playerLeaderboardSourceHash);
    assert.deepEqual(rawSecondContextSnapshot.playerLeaderboards, persistedInitial.playerLeaderboards);
    assert.equal(secondContextSnapshot.playerLeaderboardRevision, persistedInitial.playerLeaderboardRevision);
    assert.equal(secondContextSnapshot.playerLeaderboardSourceHash, persistedInitial.playerLeaderboardSourceHash);
    assert.deepEqual(secondContextSnapshot.playerLeaderboards, persistedInitial.playerLeaderboards);
    t.diagnostic(`E persisted cache across independent MongoDB connection: same revision=${secondContextSnapshot.playerLeaderboardRevision} and source hash visible in a second validated connection; no cross-process application cache was simulated`);

    const sourceMatchesBeforeMutation = await matchController._leaderboardTest.loadTournamentMatches(
      await Tournament.findById(tournament._id).select("matches +playerLeaderboardRevision").lean(),
      matchController._leaderboardTest.metadataProjection,
    );
    const sourceHashBeforeMutation = matchController._leaderboardTest.sourceHashForMatches(sourceMatchesBeforeMutation);
    assert.equal(sourceHashBeforeMutation, persistedInitial.playerLeaderboardSourceHash);
    const mutableWinMatch = await Match.findById(winMatch._id);
    mutableWinMatch.statistics.players[0].runs = 41;
    mutableWinMatch.statistics.players[0].points = 41;
    mutableWinMatch.markModified("statistics");
    await mutableWinMatch.save();
    const sourceMatchesAfterMutation = await matchController._leaderboardTest.loadTournamentMatches(
      await Tournament.findById(tournament._id).select("matches +playerLeaderboardRevision").lean(),
      matchController._leaderboardTest.metadataProjection,
    );
    const sourceHashAfterMutation = matchController._leaderboardTest.sourceHashForMatches(sourceMatchesAfterMutation);
    assert.notEqual(sourceHashAfterMutation, sourceHashBeforeMutation);
    assert.ok(sourceMatchesAfterMutation.find((match) => String(match._id) === String(winMatch._id)).__v >
      sourceMatchesBeforeMutation.find((match) => String(match._id) === String(winMatch._id)).__v);
    const beforeRefreshRevision = (await readTournament(Tournament, tournament._id)).playerLeaderboardRevision;
    const refreshedRead = await apiLeaderboards(tournamentController, tournament._id);
    assert.equal(refreshedRead.statusCode, 200, JSON.stringify(refreshedRead.body));
    assert.equal(refreshedRead.body.publication.status, "published");
    assert.notEqual(refreshedRead.body.publication.sourceHash, sourceHashBeforeMutation);
    assert.equal(refreshedRead.body.publication.sourceHash, sourceHashAfterMutation);
    assert.equal(refreshedRead.body.publication.revision, beforeRefreshRevision + 1);
    assert.equal(findPlayer(refreshedRead.body.leaderboards, "red-batter").runs, 41);
    assert.equal(refreshedRead.body.publication.cached, undefined,
      "a relevant source mutation must rebuild instead of using the persisted cache");
    const afterRefresh = await readTournament(Tournament, tournament._id);
    assert.equal(afterRefresh.playerLeaderboardRevision, beforeRefreshRevision + 1);
    assert.equal(afterRefresh.playerLeaderboardSourceHash, sourceHashAfterMutation);
    t.diagnostic(`C source mutation/cache refresh: source hash ${sourceHashBeforeMutation} -> ${sourceHashAfterMutation}; revision ${beforeRefreshRevision} -> ${afterRefresh.playerLeaderboardRevision}; API ${refreshedRead.statusCode}, red-batter runs=${findPlayer(refreshedRead.body.leaderboards, "red-batter").runs}`);

    const revisionBeforeRace = afterRefresh.playerLeaderboardRevision;
    const oldRuns = 41;
    const originalTournamentUpdateOne = Tournament.updateOne;
    let firstCasReachedResolve;
    let releaseFirstCas;
    let firstCasPaused = false;
    const firstCasReached = new Promise((resolve) => { firstCasReachedResolve = resolve; });
    const firstCasGate = new Promise((resolve) => { releaseFirstCas = resolve; });
    const casOutcomes = [];
    Tournament.updateOne = async function (filter, update, options) {
      const isPublicationCas = String(filter?._id || "") === String(tournament._id) &&
        Boolean(update?.$inc?.playerLeaderboardRevision);
      if (!isPublicationCas) return originalTournamentUpdateOne.apply(this, arguments);

      const candidateRuns = findPlayer(update.$set.playerLeaderboards, "red-batter")?.runs;
      if (!firstCasPaused) {
        firstCasPaused = true;
        firstCasReachedResolve({ expectedRevision: filter.playerLeaderboardRevision, candidateRuns });
        await firstCasGate;
      }
      const result = await originalTournamentUpdateOne.call(this, filter, update, options);
      casOutcomes.push({
        expectedRevision: filter.playerLeaderboardRevision,
        candidateRuns,
        acknowledged: result.acknowledged,
        matchedCount: result.matchedCount,
        modifiedCount: result.modifiedCount,
      });
      return result;
    };

    let stalePublisher;
    let pauseDetails;
    let newerPublisher;
    try {
      stalePublisher = matchController.rebuildPlayerLeaderboards(String(tournament._id));
      const timeout = new Promise((_, reject) => setTimeout(
        () => reject(new Error("First publication CAS did not reach the integration barrier")),
        15000,
      ));
      pauseDetails = await Promise.race([firstCasReached, timeout]);
      assert.equal(pauseDetails.expectedRevision, revisionBeforeRace);
      assert.equal(pauseDetails.candidateRuns, oldRuns);

      const changedAgain = await Match.findById(winMatch._id);
      changedAgain.statistics.players[0].runs = 42;
      changedAgain.statistics.players[0].points = 42;
      changedAgain.markModified("statistics");
      await changedAgain.save();
      const sourceForNewPublisher = await matchController._leaderboardTest.loadTournamentMatches(
        await Tournament.findById(tournament._id).select("matches +playerLeaderboardRevision").lean(),
        matchController._leaderboardTest.metadataProjection,
      );
      const hashForNewPublisher = matchController._leaderboardTest.sourceHashForMatches(sourceForNewPublisher);
      newerPublisher = await matchController.rebuildPlayerLeaderboards(String(tournament._id));
      assert.equal(newerPublisher.publication.status, "published", JSON.stringify(newerPublisher.publication));
      assert.equal(newerPublisher.publication.revision, revisionBeforeRace + 1);
      assert.equal(newerPublisher.publication.sourceHash, hashForNewPublisher);
      const betweenPublishers = await readTournament(Tournament, tournament._id);
      assert.equal(betweenPublishers.playerLeaderboardRevision, revisionBeforeRace + 1);
      assert.equal(betweenPublishers.playerLeaderboardSourceHash, hashForNewPublisher);
      assert.equal(findPlayer(betweenPublishers.playerLeaderboards, "red-batter").runs, 42);

      releaseFirstCas();
      const staleResult = await stalePublisher;
      assert.equal(staleResult.publication.status, "published", JSON.stringify(staleResult.publication));
      assert.equal(staleResult.publication.revision, revisionBeforeRace + 2);
      assert.equal(staleResult.publication.sourceHash, hashForNewPublisher);
    } finally {
      releaseFirstCas();
      Tournament.updateOne = originalTournamentUpdateOne;
    }

    const finalConcurrentSnapshot = await readTournament(Tournament, tournament._id);
    assert.equal(finalConcurrentSnapshot.playerLeaderboardRevision, revisionBeforeRace + 2);
    assert.equal(finalConcurrentSnapshot.playerLeaderboardSourceHash, newerPublisher.publication.sourceHash);
    assert.equal(findPlayer(finalConcurrentSnapshot.playerLeaderboards, "red-batter").runs, 42);
    const staleRejected = casOutcomes.find((outcome) => outcome.candidateRuns === oldRuns && outcome.matchedCount === 0);
    assert.ok(staleRejected, JSON.stringify(casOutcomes));
    assert.equal(staleRejected.acknowledged, true);
    assert.equal(staleRejected.modifiedCount, 0);
    assert.ok(casOutcomes.some((outcome) => outcome.candidateRuns === 42 && outcome.matchedCount === 1));
    t.diagnostic(`D same-process overlapping publication: revision before=${revisionBeforeRace}; newer source published rev=${newerPublisher.publication.revision}; stale CAS outcome=${JSON.stringify(staleRejected)}; final revision=${finalConcurrentSnapshot.playerLeaderboardRevision}, hash=${finalConcurrentSnapshot.playerLeaderboardSourceHash}, red-batter runs=${findPlayer(finalConcurrentSnapshot.playerLeaderboards, "red-batter").runs}; MongoDB conditional update prevented stale overwrite`);

    const boardInOtherTournament = await matchController.getPlayerLeaderboards(String(otherTournament._id));
    assert.equal(boardInOtherTournament.publication.status, "published");
    assert.equal(boardInOtherTournament.overall.filter((player) => player.playerId === "reassigned-ghost").length, 1);
    assert.equal((await readTournament(Tournament, otherTournament._id)).matches
      .some((id) => String(id) === String(reassignedMatchId)), false);
    assert.equal(findPlayer(finalConcurrentSnapshot.playerLeaderboards, "reassigned-ghost"), null);
    assert.equal((await Match.findById(noResultMatch._id).lean()).phase, "noResult");
    assert.equal(await Match.findById(deletedMatchId).lean(), null);
    assert.equal((await readOperation(MatchOperation, deleteCreateOperationId)).status, "deleted");
    t.diagnostic("B association and outcome check: reassigned source snapshot excludes the moved player while destination includes it once without a destination legacy-array entry; deleted Match is absent and tombstoned; No Result partial-score fixture remains excluded from player leaders.");
  } finally {
    if (secondConnection && secondConnection.readyState !== 0) await secondConnection.close().catch(() => {});
    cleaned = await run.cleanup();
    t.diagnostic(`cleanup dropped only this generated database: ${cleaned}`);
  }

  assert.equal(cleaned, true, "the current run's generated database must be absent after cleanup");
});
