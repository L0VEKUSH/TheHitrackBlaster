"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const mongoose = require("mongoose");
const Match = require("../../models/Match");
const MatchOperation = require("../../models/MatchOperation");
const createMatch = require("../../controllers/matchCreateController");
const ledger = require("../../utils/matchOperationLedger");
const { openIntegrationRun } = require("../helpers/mongoIntegrationHarness");

const matchIdForOperation = (operationId) => new mongoose.Types.ObjectId(
  operationId.replace(/-/g, "").slice(0, 24),
);

const makeResponse = () => ({
  statusCode: null,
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

const submitCreate = async (payload, operationId) => {
  const response = makeResponse();
  await createMatch({ body: { ...payload, assignmentOperationId: operationId } }, response);
  return response;
};

const countsFor = async (operationId) => ({
  matches: await Match.countDocuments({ creationOperationId: operationId }),
  operations: await MatchOperation.countDocuments({ _id: operationId }),
});

const readPersistedPair = async (operationId) => {
  const matchId = matchIdForOperation(operationId);
  const [match, operation] = await Promise.all([
    Match.findById(matchId).select("+creationOperationId +creationRequestHash").lean().exec(),
    MatchOperation.findById(operationId)
      .select("+requestHash +compatibleRequestHashes +creationIdentityHashes +stateToken +stateAction")
      .lean()
      .exec(),
  ]);
  return { match, operation };
};

const assertCompletedPair = async (operationId, expectedTeams) => {
  const { match, operation } = await readPersistedPair(operationId);
  assert.ok(match, "Match must be readable from MongoDB");
  assert.ok(operation, "operation-ledger record must be readable from MongoDB");
  assert.equal(String(match._id), String(matchIdForOperation(operationId)));
  assert.equal(match.creationOperationId, operationId);
  assert.match(match.creationRequestHash, /^[a-f0-9]{64}$/);
  assert.equal(match.teamA, expectedTeams.teamA);
  assert.equal(match.teamB, expectedTeams.teamB);
  assert.equal(operation._id, operationId);
  assert.equal(operation.operationType, "match-create");
  assert.equal(String(operation.matchId), String(match._id));
  assert.equal(operation.requestHash, match.creationRequestHash);
  assert.ok(operation.creationIdentityHashes.includes(operation.requestHash));
  assert.equal(operation.status, "completed");
  assert.equal(operation.claimStatus, "not-required");
  assert.equal(operation.stateToken || "", "");
  assert.equal(operation.stateAction || "", "");
  assert.deepEqual(await countsFor(operationId), { matches: 1, operations: 1 });
  return { match, operation };
};

test("real MongoDB match creation, duplicate protection, payload conflict, and pending recovery", async (t) => {
  const run = await openIntegrationRun();
  t.diagnostic(`database=${run.databaseName}; controller=createMatch; MongoDB target is validated by the shared harness`);

  let cleaned = false;
  try {
    // The production createMatch handler calls Match.create without per-call options.
    // Apply majority write concern to this isolated test model schema so the actual
    // controller write is explicitly acknowledged by a replica-set majority.
    Match.schema.set("writeConcern", { w: "majority", wtimeout: 15000 });
    run.markWriteAttempted();
    await Promise.all([Match.init(), MatchOperation.init()]);

    const matchIndexes = await Match.collection.indexes();
    const creationIndex = matchIndexes.find((index) => index.key?.creationOperationId === 1);
    assert.ok(creationIndex, "MongoDB must have the Match creation-operation index");
    assert.equal(creationIndex.unique, true);
    assert.equal(creationIndex.sparse, true);
    const ledgerIndexes = await MatchOperation.collection.indexes();
    assert.ok(ledgerIndexes.some((index) => index.name === "_id_" && index.key?._id === 1),
      "MongoDB must expose the ledger's built-in _id index");

    const payloadA = { teamA: "Integration North A", teamB: "Integration South A", format: "T20" };
    const operationA = randomUUID();
    const beforeA = await countsFor(operationA);
    assert.deepEqual(beforeA, { matches: 0, operations: 0 });
    const firstA = await submitCreate(payloadA, operationA);
    assert.equal(firstA.statusCode, 201, JSON.stringify(firstA.body));
    assert.equal(firstA.body.success, true);
    const preparedA = await ledger.prepareMatchCreatePayload(
      { ...payloadA, status: "upcoming", phase: "upcoming" },
      ledger.MATCH_CREATE_HASH_FIELDS,
    );
    const pairA = await assertCompletedPair(operationA, payloadA);
    assert.equal(pairA.match.creationRequestHash, preparedA.requestHash);
    assert.equal(pairA.operation.requestHash, preparedA.requestHash);
    t.diagnostic(`A successful create: before=${JSON.stringify(beforeA)} after=${JSON.stringify(await countsFor(operationA))} status=${firstA.statusCode} ledger=${pairA.operation.status}`);

    const payloadB = { teamA: "Integration North B", teamB: "Integration South B", format: "ODI" };
    const operationB = randomUUID();
    const firstB = await submitCreate(payloadB, operationB);
    assert.equal(firstB.statusCode, 201, JSON.stringify(firstB.body));
    const beforeReplayB = await countsFor(operationB);
    const replayB = await submitCreate(payloadB, operationB);
    assert.equal(replayB.statusCode, 201, JSON.stringify(replayB.body));
    assert.equal(replayB.body.idempotentReplay, true);
    assert.deepEqual(await countsFor(operationB), beforeReplayB);
    const pairB = await assertCompletedPair(operationB, payloadB);

    let duplicateKeyCode = null;
    await assert.rejects(
      MatchOperation.collection.insertOne({
        _id: operationB,
        operationType: "match-create",
        requestHash: "deliberate-duplicate-probe",
        matchId: new mongoose.Types.ObjectId(),
        status: "pending",
        claimStatus: "not-required",
      }, { writeConcern: { w: "majority", wtimeout: 15000 } }),
      (error) => {
        duplicateKeyCode = error.code;
        return error.code === 11000;
      },
    );
    assert.equal(duplicateKeyCode, 11000, "the actual MongoDB unique ledger _id index must reject a duplicate");
    assert.deepEqual(await countsFor(operationB), { matches: 1, operations: 1 });
    t.diagnostic(`B sequential replay: first=${firstB.statusCode} replay=${replayB.statusCode} replayFlag=${replayB.body.idempotentReplay} counts=${JSON.stringify(await countsFor(operationB))}; direct duplicate ledger insert MongoDB code=${duplicateKeyCode}; ledger=${pairB.operation.status}`);

    const payloadC = { teamA: "Integration North C", teamB: "Integration South C", format: "T10" };
    const operationC = randomUUID();
    const beforeC = await countsFor(operationC);
    const concurrentC = await Promise.all([
      submitCreate(payloadC, operationC),
      submitCreate(payloadC, operationC),
    ]);
    assert.ok(concurrentC.every((response) => [201, 202].includes(response.statusCode)),
      `equivalent concurrent requests should complete or report pending: ${concurrentC.map((r) => r.statusCode).join(",")}`);
    assert.ok(concurrentC.some((response) => response.statusCode === 201), "one request must confirm the created Match");
    const pairC = await assertCompletedPair(operationC, payloadC);
    const concurrentCountsC = await countsFor(operationC);
    assert.deepEqual(concurrentCountsC, { matches: 1, operations: 1 });
    t.diagnostic(`C concurrent equivalent creates: before=${JSON.stringify(beforeC)} responses=${concurrentC.map((r) => `${r.statusCode}:${r.body.code || (r.body.idempotentReplay ? "replay" : "created")}`).join(",")} after=${JSON.stringify(concurrentCountsC)} ledger=${pairC.operation.status}`);

    const changedPayloadB = { ...payloadB, teamA: "Different Integration North B" };
    const beforeConflictB = await countsFor(operationB);
    const conflictB = await submitCreate(changedPayloadB, operationB);
    assert.equal(conflictB.statusCode, 409, JSON.stringify(conflictB.body));
    assert.equal(conflictB.body.code, "ASSIGNMENT_OPERATION_PAYLOAD_CONFLICT");
    assert.deepEqual(await countsFor(operationB), beforeConflictB);
    const unchangedPairB = await assertCompletedPair(operationB, payloadB);
    t.diagnostic(`D same key/different payload: status=${conflictB.statusCode} code=${conflictB.body.code} counts=${JSON.stringify(await countsFor(operationB))} originalTeamA=${unchangedPairB.match.teamA}`);

    const payloadE = { teamA: "Integration North E", teamB: "Integration South E", format: "T20I" };
    const operationE = randomUUID();
    const preparedE = await ledger.prepareMatchCreatePayload(
      { ...payloadE, status: "upcoming", phase: "upcoming" },
      ledger.MATCH_CREATE_HASH_FIELDS,
    );
    const matchIdE = matchIdForOperation(operationE);
    const reservedE = await ledger.reserveMatchOperation({
      operationId: operationE,
      operationType: "match-create",
      requestHash: preparedE.requestHash,
      compatibleRequestHashes: [],
      matchId: matchIdE,
      sourceTournamentId: null,
      destinationTournamentId: null,
      claimStatus: "not-required",
    });
    assert.equal(reservedE.created, true);
    const leaseE = await ledger.beginCreateWrite(operationE);
    assert.equal(leaseE.acquired, true);
    assert.equal(leaseE.record.status, "creating");
    const beforePersistedIntermediateE = await countsFor(operationE);
    await Match.create({
      ...preparedE.data,
      _id: matchIdE,
      creationOperationId: operationE,
      creationRequestHash: preparedE.requestHash,
    });
    assert.deepEqual(await countsFor(operationE), { matches: 1, operations: 1 });
    const pendingBeforeRecoveryE = await MatchOperation.findById(operationE)
      .select("+requestHash +creationIdentityHashes +stateToken +stateAction")
      .lean()
      .exec();
    assert.equal(pendingBeforeRecoveryE.status, "creating");
    assert.equal(pendingBeforeRecoveryE.stateAction, "create-write");
    assert.ok(pendingBeforeRecoveryE.stateToken);

    const recoveredE = await ledger.reconcileCreateOperation(operationE);
    assert.equal(recoveredE.kind, "completed");
    const retryE = await submitCreate(payloadE, operationE);
    assert.equal(retryE.statusCode, 201, JSON.stringify(retryE.body));
    assert.equal(retryE.body.idempotentReplay, true);
    const pairE = await assertCompletedPair(operationE, payloadE);
    t.diagnostic(`E persisted creating state recovery: beforeMatch=${JSON.stringify(beforePersistedIntermediateE)} preRecovery=${pendingBeforeRecoveryE.status}/${pendingBeforeRecoveryE.stateAction} recovery=${recoveredE.kind} replay=${retryE.statusCode}:${retryE.body.idempotentReplay} after=${JSON.stringify(await countsFor(operationE))} ledger=${pairE.operation.status}`);

    assert.equal(await Match.countDocuments({}), 4, "the test run should leave exactly four scenario Matches before cleanup");
    assert.equal(await MatchOperation.countDocuments({}), 4, "the test run should leave exactly four logical create operations before cleanup");
  } finally {
    cleaned = await run.cleanup();
    t.diagnostic(`cleanup dropped only the generated test database: ${cleaned}`);
  }

  assert.equal(cleaned, true, "the current run's database must be removed after verification");
});
