"use strict";

const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const test = require("node:test");
const mongoose = require("mongoose");
const { openIntegrationRun } = require("../helpers/mongoIntegrationHarness");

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

const runReassignment = async (matchController, matchId, destinationId, operationId, expectedStateVersion) => {
  const response = responseRecorder();
  await matchController.updateMatch({
    params: { id: String(matchId) },
    body: {
      tournament: String(destinationId),
      assignmentOperationId: operationId,
      expectedStateVersion,
    },
  }, response);
  return response;
};

const readOperation = (MatchOperation, operationId) => MatchOperation.findById(operationId)
  .select("+requestHash +compatibleRequestHashes +stateToken +stateAction +resumeStatus +terminalCode")
  .lean()
  .exec();

const readMatch = (Match, matchId) => Match.findById(matchId)
  .select("+lastTournamentAssignmentOperationId +lastTournamentAssignmentRequestHash +lastTournamentAssignmentSourceId +lastTournamentAssignmentDestinationId")
  .lean()
  .exec();

const counts = async (Match, MatchOperation, Tournament) => ({
  matches: await Match.countDocuments({}),
  operations: await MatchOperation.countDocuments({}),
  tournaments: await Tournament.countDocuments({}),
});

const countClaims = async (Tournament) => {
  const tournaments = await Tournament.find({}).select("_id +assignmentClaims").lean();
  return tournaments.reduce((count, tournament) => count + (tournament.assignmentClaims || []).length, 0);
};

const readTournament = (Tournament, tournamentId) => Tournament.findById(tournamentId)
  .select("+assignmentClaims +assignmentLifecycle +activeMatchAssignmentClaims")
  .lean()
  .exec();

const runTournamentMatchList = async (matchController, tournamentId) => {
  const response = responseRecorder();
  await matchController.getMatches({ query: { tournament: String(tournamentId), limit: "100" } }, response);
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(response.body.success, true);
  return response.body.matches;
};

const pushLegacyReference = async (Tournament, tournamentId, matchId, duplicateCount = 1) => {
  const references = Array.from({ length: duplicateCount }, () => matchId);
  const result = await Tournament.updateOne(
    { _id: tournamentId },
    { $push: { matches: { $each: references } } },
    { writeConcern: majority },
  );
  assert.equal(result.acknowledged, true);
  assert.equal(result.matchedCount, 1);
  assert.equal(result.modifiedCount, 1);
};

test("real MongoDB match reassignment, optimistic concurrency, assignment claims, and legacy ownership", async (t) => {
  const run = await openIntegrationRun();
  t.diagnostic(`database=${run.databaseName}; Match.tournament is authoritative; MongoDB target validated by the shared harness`);

  let cleaned = false;
  try {
    // Load application models/controllers only after the harness proves this generated database is empty.
    const Match = require("../../models/Match");
    const MatchOperation = require("../../models/MatchOperation");
    const { Tournament } = require("../../models/other");
    const matchController = require("../../controllers/matchController");
    const createMatch = require("../../controllers/matchCreateController");
    const ledger = require("../../utils/matchOperationLedger");
    const claims = require("../../utils/tournamentAssignmentClaims");

    for (const model of [Match, MatchOperation, Tournament]) {
      model.schema.set("writeConcern", majority);
    }
    run.markWriteAttempted();
    await Promise.all([Match.init(), MatchOperation.init(), Tournament.init()]);

    const [source, destinationB, destinationC, unrelatedTournament] = await Tournament.create([
      { name: "Reassignment Integration Source", teams: ["Assign Alpha", "Assign Beta"] },
      { name: "Reassignment Integration Destination B", teams: ["Assign Alpha", "Assign Beta"] },
      { name: "Reassignment Integration Destination C", teams: ["Assign Alpha", "Assign Beta"] },
      { name: "Reassignment Integration Unrelated", teams: ["Keep Gamma", "Keep Delta"] },
    ]);

    const unrelatedCreateOperationId = randomUUID();
    const unrelatedCreate = await runCreate(createMatch, {
      teamA: "Keep Gamma",
      teamB: "Keep Delta",
      format: "T20",
      tournament: String(unrelatedTournament._id),
    }, unrelatedCreateOperationId);
    assert.equal(unrelatedCreate.statusCode, 201, JSON.stringify(unrelatedCreate.body));
    const unrelatedMatchId = matchIdForOperation(unrelatedCreateOperationId);
    const unrelatedMatchBefore = await readMatch(Match, unrelatedMatchId);
    assert.equal(String(unrelatedMatchBefore.tournament), String(unrelatedTournament._id));
    assert.equal((await readTournament(Tournament, unrelatedTournament._id)).matches
      .some((id) => String(id) === String(unrelatedMatchId)), false,
    "production creation does not append the legacy Tournament.matches index");

    const firstCreateOperationId = randomUUID();
    const firstCreate = await runCreate(createMatch, {
      teamA: "Assign Alpha",
      teamB: "Assign Beta",
      format: "T20",
      tournament: String(source._id),
    }, firstCreateOperationId);
    assert.equal(firstCreate.statusCode, 201, JSON.stringify(firstCreate.body));
    const firstMatchId = matchIdForOperation(firstCreateOperationId);
    assert.equal(String(firstCreate.body.match._id), String(firstMatchId));
    assert.equal(String((await readMatch(Match, firstMatchId)).tournament), String(source._id));

    // Model a legacy source index entry. Reassignment intentionally does not write either Tournament.matches array.
    await pushLegacyReference(Tournament, source._id, firstMatchId);
    const firstAssignmentOperationId = randomUUID();
    const beforeFirstReassignment = await counts(Match, MatchOperation, Tournament);
    const firstReassignment = await runReassignment(
      matchController, firstMatchId, destinationB._id, firstAssignmentOperationId, 0,
    );
    assert.equal(firstReassignment.statusCode, 200, JSON.stringify(firstReassignment.body));
    assert.equal(firstReassignment.body.associationStatus, "authoritative");

    const [firstMatchAfter, firstOperation, sourceAfterFirst, destinationBAfterFirst] = await Promise.all([
      readMatch(Match, firstMatchId),
      readOperation(MatchOperation, firstAssignmentOperationId),
      readTournament(Tournament, source._id),
      readTournament(Tournament, destinationB._id),
    ]);
    assert.equal(String(firstMatchAfter.tournament), String(destinationB._id));
    assert.equal(firstMatchAfter.__v, 1);
    assert.equal(firstMatchAfter.lastTournamentAssignmentOperationId, firstAssignmentOperationId);
    assert.equal(String(firstMatchAfter.lastTournamentAssignmentSourceId), String(source._id));
    assert.equal(String(firstMatchAfter.lastTournamentAssignmentDestinationId), String(destinationB._id));
    assert.equal(firstOperation.status, "completed");
    assert.equal(firstOperation.operationType, "match-reassign");
    assert.equal(firstOperation.claimStatus, "released");
    assert.equal(String(firstOperation.matchId), String(firstMatchId));
    assert.equal(String(firstOperation.sourceTournamentId), String(source._id));
    assert.equal(String(firstOperation.destinationTournamentId), String(destinationB._id));
    assert.ok(sourceAfterFirst.matches.some((id) => String(id) === String(firstMatchId)));
    assert.ok(!destinationBAfterFirst.matches.some((id) => String(id) === String(firstMatchId)));
    assert.equal((sourceAfterFirst.assignmentClaims || []).some((claim) => claim.operationId === firstAssignmentOperationId), false);
    assert.equal((destinationBAfterFirst.assignmentClaims || []).some((claim) => claim.operationId === firstAssignmentOperationId), false);
    const afterFirstReassignment = await counts(Match, MatchOperation, Tournament);
    assert.deepEqual(afterFirstReassignment, {
      matches: beforeFirstReassignment.matches,
      operations: beforeFirstReassignment.operations + 1,
      tournaments: beforeFirstReassignment.tournaments,
    });
    t.diagnostic(`A successful reassignment: before=${JSON.stringify(beforeFirstReassignment)} after=${JSON.stringify(afterFirstReassignment)}; Match.tournament=${firstMatchAfter.tournament}; version=${firstMatchAfter.__v}; ledger=${firstOperation.status}/${firstOperation.claimStatus}; stale source ref retained=${sourceAfterFirst.matches.some((id) => String(id) === String(firstMatchId))}; destination array unchanged`);

    const beforeRepeatedReassignment = await counts(Match, MatchOperation, Tournament);
    const repeatedReassignment = await runReassignment(
      matchController, firstMatchId, destinationB._id, firstAssignmentOperationId, 0,
    );
    assert.equal(repeatedReassignment.statusCode, 200, JSON.stringify(repeatedReassignment.body));
    assert.equal(String(repeatedReassignment.body.match._id), String(firstMatchId));
    const firstMatchAfterReplay = await readMatch(Match, firstMatchId);
    assert.equal(String(firstMatchAfterReplay.tournament), String(destinationB._id));
    assert.equal(firstMatchAfterReplay.__v, firstMatchAfter.__v);
    assert.equal(firstMatchAfterReplay.lastTournamentAssignmentOperationId, firstAssignmentOperationId);
    assert.deepEqual(await counts(Match, MatchOperation, Tournament), beforeRepeatedReassignment);
    assert.equal((await readOperation(MatchOperation, firstAssignmentOperationId)).status, "completed");
    assert.equal((await claims.findAssignmentOperationClaims(firstAssignmentOperationId)).length, 0);
    t.diagnostic(`B repeated reassignment: HTTP ${repeatedReassignment.statusCode}; before/after=${JSON.stringify(beforeRepeatedReassignment)}; version unchanged=${firstMatchAfterReplay.__v}; one ledger row and no claims`);

    const beforeConcurrentCreate = await counts(Match, MatchOperation, Tournament);
    const concurrentCreateOperationId = randomUUID();
    const concurrentCreate = await runCreate(createMatch, {
      teamA: "Assign Alpha",
      teamB: "Assign Beta",
      format: "ODI",
      tournament: String(source._id),
    }, concurrentCreateOperationId);
    assert.equal(concurrentCreate.statusCode, 201, JSON.stringify(concurrentCreate.body));
    const concurrentMatchId = matchIdForOperation(concurrentCreateOperationId);
    await pushLegacyReference(Tournament, source._id, concurrentMatchId);

    const concurrentOperationIds = [randomUUID(), randomUUID()];
    const originalSave = Match.prototype.save;
    let saveArrivals = 0;
    let releaseSaveBarrier;
    let announceSaveBarrier;
    const saveBarrier = new Promise((resolve) => { releaseSaveBarrier = resolve; });
    const bothSavesReached = new Promise((resolve) => { announceSaveBarrier = resolve; });
    const barrierTimeout = setTimeout(() => {
      announceSaveBarrier();
      releaseSaveBarrier();
    }, 10000);
    Match.prototype.save = async function (...args) {
      if (String(this._id) === String(concurrentMatchId)) {
        saveArrivals += 1;
        if (saveArrivals === 2) announceSaveBarrier();
        await saveBarrier;
      }
      return originalSave.apply(this, args);
    };

    let conflictingReassignments;
    try {
      const updates = Promise.all([
        runReassignment(matchController, concurrentMatchId, destinationB._id, concurrentOperationIds[0], 0),
        runReassignment(matchController, concurrentMatchId, destinationC._id, concurrentOperationIds[1], 0),
      ]);
      await bothSavesReached;

      const [sourceWithConcurrentClaims, destinationBWithConcurrentClaims, destinationCWithConcurrentClaims] = await Promise.all([
        readTournament(Tournament, source._id),
        readTournament(Tournament, destinationB._id),
        readTournament(Tournament, destinationC._id),
      ]);
      assert.equal(saveArrivals, 2, "both controller requests must reach the real Match.save before either write proceeds");
      for (const operationId of concurrentOperationIds) {
        assert.ok(sourceWithConcurrentClaims.assignmentClaims.some((claim) => claim.operationId === operationId));
      }
      assert.ok(destinationBWithConcurrentClaims.assignmentClaims.some((claim) => claim.operationId === concurrentOperationIds[0]));
      assert.ok(destinationCWithConcurrentClaims.assignmentClaims.some((claim) => claim.operationId === concurrentOperationIds[1]));

      releaseSaveBarrier();
      conflictingReassignments = await updates;
    } finally {
      releaseSaveBarrier();
      clearTimeout(barrierTimeout);
      Match.prototype.save = originalSave;
    }

    assert.equal(conflictingReassignments.filter((response) => response.statusCode === 200).length, 1,
      JSON.stringify(conflictingReassignments.map((response) => ({ status: response.statusCode, body: response.body }))));
    assert.equal(conflictingReassignments.filter((response) => response.statusCode === 409).length, 1,
      JSON.stringify(conflictingReassignments.map((response) => ({ status: response.statusCode, body: response.body }))));
    const winningResponse = conflictingReassignments.find((response) => response.statusCode === 200);
    const losingResponse = conflictingReassignments.find((response) => response.statusCode === 409);
    const winningOperationId = winningResponse.body.operation.operationId;
    const losingOperationId = concurrentOperationIds.find((operationId) => operationId !== winningOperationId);
    const winningDestinationId = winningResponse.body.match.tournament;
    const beforeConcurrentReassignmentWrites = {
      ...beforeConcurrentCreate,
      matches: beforeConcurrentCreate.matches + 1,
      operations: beforeConcurrentCreate.operations + 1,
    };
    const afterConcurrentReassignment = await counts(Match, MatchOperation, Tournament);
    const concurrentMatchAfter = await readMatch(Match, concurrentMatchId);
    const [winningOperation, losingOperation, sourceAfterConcurrent, destinationBAfterConcurrent, destinationCAfterConcurrent] = await Promise.all([
      readOperation(MatchOperation, winningOperationId),
      readOperation(MatchOperation, losingOperationId),
      readTournament(Tournament, source._id),
      readTournament(Tournament, destinationB._id),
      readTournament(Tournament, destinationC._id),
    ]);
    assert.equal(String(concurrentMatchAfter.tournament), String(winningDestinationId));
    assert.equal(concurrentMatchAfter.lastTournamentAssignmentOperationId, winningOperationId);
    assert.equal(concurrentMatchAfter.__v, 1);
    assert.equal(winningOperation.status, "completed");
    assert.equal(winningOperation.claimStatus, "released");
    assert.equal(losingOperation.status, "failed");
    assert.equal(losingOperation.claimStatus, "released");
    assert.equal(losingOperation.terminalCode, "VersionError");
    assert.equal(losingResponse.body.message, "Match changed while it was being edited");
    for (const tournament of [sourceAfterConcurrent, destinationBAfterConcurrent, destinationCAfterConcurrent]) {
      assert.equal((tournament.assignmentClaims || []).some((claim) => concurrentOperationIds.includes(claim.operationId)), false);
    }
    assert.ok(sourceAfterConcurrent.matches.some((id) => String(id) === String(concurrentMatchId)),
      "legacy source reference remains read-only after authoritative reassignment");
    assert.ok(!destinationBAfterConcurrent.matches.some((id) => String(id) === String(concurrentMatchId)));
    assert.ok(!destinationCAfterConcurrent.matches.some((id) => String(id) === String(concurrentMatchId)));
    assert.deepEqual(afterConcurrentReassignment, {
      matches: beforeConcurrentReassignmentWrites.matches,
      operations: beforeConcurrentReassignmentWrites.operations + 2,
      tournaments: beforeConcurrentReassignmentWrites.tournaments,
    });
    assert.equal(await countClaims(Tournament), 0);
    t.diagnostic(`C overlapping conflicting reassignments: both held source/destination claims before save; responses=${conflictingReassignments.map((response) => `${response.statusCode}:${response.body.operation?.status || response.body.message}`).join(",")}; before=${JSON.stringify(beforeConcurrentReassignmentWrites)} after=${JSON.stringify(afterConcurrentReassignment)}; winner=${winningOperationId}->${winningDestinationId}; loser=${losingOperationId}/${losingOperation.status}/${losingOperation.terminalCode}; claims released; same-process barrier exercised actual MongoDB saves and optimistic version conflict`);

    const beforeClaimRaceCounts = await counts(Match, MatchOperation, Tournament);
    const beforeClaimRaceClaimCount = await countClaims(Tournament);
    const claimRaceOperationId = randomUUID();
    const claimRaceMatchId = new mongoose.Types.ObjectId();
    const claimInput = {
      operationId: claimRaceOperationId,
      operationType: "create",
      matchId: String(claimRaceMatchId),
      destinationTournamentId: String(unrelatedTournament._id),
    };
    const claimRace = await Promise.allSettled([
      claims.acquireTournamentAssignmentClaims(claimInput),
      claims.acquireTournamentAssignmentClaims(claimInput),
    ]);
    const acquiredRace = claimRace.filter((result) => result.status === "fulfilled");
    const rejectedRace = claimRace.filter((result) => result.status === "rejected");
    assert.equal(acquiredRace.length, 1, JSON.stringify(claimRace.map((result) => result.status)));
    assert.equal(rejectedRace.length, 1, JSON.stringify(claimRace.map((result) => result.status)));
    assert.equal(rejectedRace[0].reason.code, "TOURNAMENT_ASSIGNMENT_OPERATION_IN_PROGRESS");
    const persistedClaimOwner = await readTournament(Tournament, unrelatedTournament._id);
    assert.equal(persistedClaimOwner.assignmentClaims.length, 1);
    assert.equal(persistedClaimOwner.assignmentClaims[0].operationId, claimRaceOperationId);
    assert.equal(persistedClaimOwner.assignmentClaims[0].state, "acquired");
    assert.equal(persistedClaimOwner.assignmentClaims[0].ownerInstanceId, claims.processInstanceId);
    assert.equal(persistedClaimOwner.assignmentClaims[0].ownerProcessId, process.pid);
    assert.equal((await claims.findAssignmentOperationClaims(claimRaceOperationId)).length, 1,
      "the losing same-ID attempt must not remove the winner's persisted claim");

    const secondClaimOperationId = randomUUID();
    const secondClaimLease = await claims.acquireTournamentAssignmentClaims({
      operationId: secondClaimOperationId,
      operationType: "create",
      matchId: String(new mongoose.Types.ObjectId()),
      destinationTournamentId: String(unrelatedTournament._id),
    });
    await acquiredRace[0].value.release();
    const afterFirstOwnerRelease = await readTournament(Tournament, unrelatedTournament._id);
    assert.deepEqual(afterFirstOwnerRelease.assignmentClaims.map((claim) => claim.operationId), [secondClaimOperationId]);
    await secondClaimLease.release();
    assert.equal((await readTournament(Tournament, unrelatedTournament._id)).assignmentClaims.length, 0);
    const afterClaimRaceCounts = await counts(Match, MatchOperation, Tournament);
    const afterClaimRaceClaimCount = await countClaims(Tournament);
    assert.deepEqual(afterClaimRaceCounts, beforeClaimRaceCounts);
    assert.equal(beforeClaimRaceClaimCount, 0);
    assert.equal(afterClaimRaceClaimCount, 0);
    t.diagnostic(`D concurrent claim acquisition: documents before/after=${JSON.stringify(beforeClaimRaceCounts)}/${JSON.stringify(afterClaimRaceCounts)}; claims before/after=${beforeClaimRaceClaimCount}/${afterClaimRaceClaimCount}; one fulfilled/one ${rejectedRace[0].reason.code}; persisted owner=${claimRaceOperationId}/${persistedClaimOwner.assignmentClaims[0].ownerInstanceId}/${persistedClaimOwner.assignmentClaims[0].ownerProcessId}; losing request left claim intact; releasing owner 1 preserved distinct owner 2`);

    const pendingCreateOperationId = randomUUID();
    const pendingCreate = await runCreate(createMatch, {
      teamA: "Assign Alpha",
      teamB: "Assign Beta",
      format: "T20I",
      tournament: String(source._id),
    }, pendingCreateOperationId);
    assert.equal(pendingCreate.statusCode, 201, JSON.stringify(pendingCreate.body));
    const pendingMatchId = matchIdForOperation(pendingCreateOperationId);
    const pendingExpectedVersion = 0;
    const pendingRequestHash = createHash("sha256").update(JSON.stringify({
      updateData: { tournament: String(destinationB._id) },
      expectedStateVersion: pendingExpectedVersion,
    })).digest("hex");
    const pendingAssignmentOperationId = randomUUID();
    const pendingReservation = await ledger.reserveMatchOperation({
      operationId: pendingAssignmentOperationId,
      operationType: "match-reassign",
      requestHash: pendingRequestHash,
      matchId: pendingMatchId,
      sourceTournamentId: source._id,
      destinationTournamentId: destinationB._id,
      claimStatus: "pending",
    });
    assert.equal(pendingReservation.created, true);
    const pendingAssignmentLease = await claims.acquireTournamentAssignmentClaims({
      operationId: pendingAssignmentOperationId,
      operationType: "reassign",
      matchId: String(pendingMatchId),
      sourceTournamentId: String(source._id),
      destinationTournamentId: String(destinationB._id),
    });
    const pendingMatchBeforeRetry = await readMatch(Match, pendingMatchId);
    const pendingOperationBeforeRetry = await readOperation(MatchOperation, pendingAssignmentOperationId);
    const pendingCountsBeforeRetry = await counts(Match, MatchOperation, Tournament);
    const pendingClaimsBeforeRetry = await claims.findAssignmentOperationClaims(pendingAssignmentOperationId);
    const pendingRetry = await runReassignment(
      matchController, pendingMatchId, destinationB._id, pendingAssignmentOperationId, pendingExpectedVersion,
    );
    assert.equal(pendingRetry.statusCode, 202, JSON.stringify(pendingRetry.body));
    assert.equal(pendingRetry.body.assignmentCoordination.status, "write-outcome-unknown");
    const [pendingMatchAfterRetry, pendingOperationAfterRetry, pendingClaimsAfterRetry] = await Promise.all([
      readMatch(Match, pendingMatchId),
      readOperation(MatchOperation, pendingAssignmentOperationId),
      claims.findAssignmentOperationClaims(pendingAssignmentOperationId),
    ]);
    assert.equal(String(pendingMatchAfterRetry.tournament), String(source._id));
    assert.equal(pendingMatchAfterRetry.__v, pendingMatchBeforeRetry.__v);
    assert.equal(pendingOperationBeforeRetry.status, "pending");
    assert.equal(pendingOperationAfterRetry.status, "pending");
    assert.equal(pendingOperationAfterRetry.claimStatus, "pending");
    assert.equal(pendingClaimsAfterRetry.length, 2);
    assert.deepEqual(await counts(Match, MatchOperation, Tournament), pendingCountsBeforeRetry,
      "retry against a pending operation must not create another document");
    assert.equal(pendingClaimsBeforeRetry.length, 2);
    assert.deepEqual(pendingClaimsAfterRetry.map((claim) => claim.state), ["acquired", "acquired"]);
    t.diagnostic(`E persisted intermediate state: before/after retry counts=${JSON.stringify(pendingCountsBeforeRetry)}/${JSON.stringify(await counts(Match, MatchOperation, Tournament))}; claims before/after=${pendingClaimsBeforeRetry.length}/${pendingClaimsAfterRetry.length}; actual updateMatch retry HTTP ${pendingRetry.statusCode}; Match.tournament=${pendingMatchAfterRetry.tournament}, version=${pendingMatchAfterRetry.__v}; ledger=${pendingOperationAfterRetry.status}/${pendingOperationAfterRetry.claimStatus}; fail-closed retry is not automatic recovery (no production claim-recovery path found)`);

    // This is test-owned cleanup of the synthetic pending operation, not an application recovery path.
    await pendingAssignmentLease.markState("write-failed");
    await pendingAssignmentLease.release();
    await ledger.markOperationFailed(pendingAssignmentOperationId, "INTEGRATION_FIXTURE_CLEANUP", "released");

    const beforeLegacyFixtures = await counts(Match, MatchOperation, Tournament);
    const uniqueLegacyMatch = await Match.create({
      teamA: "Legacy Unique Alpha",
      teamB: "Legacy Unique Beta",
      format: "T20",
    });
    const ambiguousLegacyMatch = await Match.create({
      teamA: "Legacy Ambiguous Alpha",
      teamB: "Legacy Ambiguous Beta",
      format: "ODI",
    });
    const explicitlyNullMatch = await Match.create({
      teamA: "Legacy Null Alpha",
      teamB: "Legacy Null Beta",
      format: "T10",
      tournament: null,
    });
    for (const legacyMatch of [uniqueLegacyMatch, ambiguousLegacyMatch]) {
      const raw = await Match.collection.findOne({ _id: legacyMatch._id });
      assert.equal(Object.prototype.hasOwnProperty.call(raw, "tournament"), false,
        "legacy fixture must have a genuinely absent tournament field");
    }
    const rawNullMatch = await Match.collection.findOne({ _id: explicitlyNullMatch._id });
    assert.equal(Object.prototype.hasOwnProperty.call(rawNullMatch, "tournament"), true);
    assert.equal(rawNullMatch.tournament, null);

    await pushLegacyReference(Tournament, source._id, uniqueLegacyMatch._id, 2);
    await pushLegacyReference(Tournament, source._id, ambiguousLegacyMatch._id);
    await pushLegacyReference(Tournament, destinationC._id, ambiguousLegacyMatch._id);
    await pushLegacyReference(Tournament, source._id, explicitlyNullMatch._id);

    const sourceMatches = await runTournamentMatchList(matchController, source._id);
    const destinationBMatches = await runTournamentMatchList(matchController, destinationB._id);
    const destinationCMatches = await runTournamentMatchList(matchController, destinationC._id);
    const unrelatedMatches = await runTournamentMatchList(matchController, unrelatedTournament._id);
    const sourceMatchIds = sourceMatches.map((match) => String(match._id));
    const destinationBMatchIds = destinationBMatches.map((match) => String(match._id));
    const destinationCMatchIds = destinationCMatches.map((match) => String(match._id));
    assert.ok(sourceMatchIds.includes(String(pendingMatchId)), "a currently assigned Match is listed without any legacy array entry");
    assert.ok(sourceMatchIds.includes(String(uniqueLegacyMatch._id)), "a missing-field Match with one distinct legacy owner is included");
    assert.equal(sourceMatchIds.filter((id) => id === String(uniqueLegacyMatch._id)).length, 1,
      "duplicate references within one Tournament do not duplicate the listing");
    assert.ok(!sourceMatchIds.includes(String(firstMatchId)), "stale source reference cannot override explicit destination ownership");
    assert.ok(!sourceMatchIds.includes(String(concurrentMatchId)), "stale source reference cannot override the winning explicit destination");
    assert.ok(!sourceMatchIds.includes(String(ambiguousLegacyMatch._id)), "ambiguous missing-field ownership is excluded");
    assert.ok(!sourceMatchIds.includes(String(explicitlyNullMatch._id)), "explicit null is not treated as a missing field");
    assert.ok(destinationBMatchIds.includes(String(firstMatchId)), "explicitly assigned Match is found without a destination array entry");
    if (String(concurrentMatchAfter.tournament) === String(destinationB._id)) {
      assert.ok(destinationBMatchIds.includes(String(concurrentMatchId)));
      assert.ok(!destinationCMatchIds.includes(String(concurrentMatchId)));
    } else {
      assert.ok(destinationCMatchIds.includes(String(concurrentMatchId)));
      assert.ok(!destinationBMatchIds.includes(String(concurrentMatchId)));
    }
    assert.ok(!destinationCMatchIds.includes(String(ambiguousLegacyMatch._id)));
    assert.deepEqual(unrelatedMatches.map((match) => String(match._id)), [String(unrelatedMatchId)]);
    const unrelatedAfter = await readMatch(Match, unrelatedMatchId);
    assert.equal(String(unrelatedAfter.tournament), String(unrelatedTournament._id));
    assert.equal(unrelatedAfter.__v, unrelatedMatchBefore.__v);
    assert.equal(unrelatedAfter.lastTournamentAssignmentOperationId, unrelatedMatchBefore.lastTournamentAssignmentOperationId);
    assert.ok((await readTournament(Tournament, source._id)).matches.some((id) => String(id) === String(firstMatchId)));
    assert.ok((await readTournament(Tournament, source._id)).matches.some((id) => String(id) === String(concurrentMatchId)));
    const afterLegacyFixtures = await counts(Match, MatchOperation, Tournament);
    assert.deepEqual(afterLegacyFixtures, {
      matches: beforeLegacyFixtures.matches + 3,
      operations: beforeLegacyFixtures.operations,
      tournaments: beforeLegacyFixtures.tournaments,
    });
    t.diagnostic(`F legacy ownership: fixture counts before/after=${JSON.stringify(beforeLegacyFixtures)}/${JSON.stringify(afterLegacyFixtures)}; source list=${JSON.stringify(sourceMatchIds)}; B list=${JSON.stringify(destinationBMatchIds)}; C list=${JSON.stringify(destinationCMatchIds)}; explicit null and ambiguous legacy excluded; unique duplicate legacy included once; source stale references retained without taking ownership; unrelated match ${unrelatedAfter._id} remained assigned to ${unrelatedAfter.tournament}, version=${unrelatedAfter.__v}`);

    const finalCounts = await counts(Match, MatchOperation, Tournament);
    assert.equal(finalCounts.tournaments, 4);
    assert.ok(finalCounts.matches >= 6);
    assert.equal((await claims.findAssignmentOperationClaims(pendingAssignmentOperationId)).length, 0);
  } finally {
    cleaned = await run.cleanup();
    t.diagnostic(`cleanup dropped only this generated database: ${cleaned}`);
  }

  assert.equal(cleaned, true, "the current run's generated database must be removed after verification");
});
