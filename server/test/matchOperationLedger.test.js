"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Match = require("../models/Match");
const MatchOperation = require("../models/MatchOperation");
const { Tournament } = require("../models/other");
const createMatch = require("../controllers/matchCreateController");
const matchController = require("../controllers/matchController");
const matchOperationController = require("../controllers/matchOperationController");
const playerController = require("../controllers/playerController");
const claims = require("../utils/tournamentAssignmentClaims");
const ledger = require("../utils/matchOperationLedger");
const { serializeMatch } = require("../services/matchSerializer");
const { installInMemoryMatchOperationLedger } = require("./helpers/inMemoryMatchOperationLedger");

const newId = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const tournamentA = "00000000000000000000000a";
const tournamentB = "00000000000000000000000b";
const responseRecorder = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const fixture = () => {
  const operationFixture = installInMemoryMatchOperationLedger();
  const originals = {
    matchFindById: Match.findById,
    matchFindOne: Match.findOne,
    matchCreate: Match.create,
    matchFindByIdAndDelete: Match.findByIdAndDelete,
    tournamentFind: Tournament.find,
    tournamentFindById: Tournament.findById,
    tournamentUpdateMany: Tournament.updateMany,
    acquire: claims.acquireTournamentAssignmentClaims,
    findClaims: claims.findAssignmentOperationClaims,
  };
  const matches = new Map();
  const activeClaims = new Map();
  let createCount = 0;
  let releaseFails = false;
  let afterCreate = null;

  Match.findById = (id) => ({
    select() { return this; },
    lean: async () => matches.get(String(id)) || null,
  });
  Match.findOne = (query = {}) => ({
    select() { return this; },
    lean: async () => {
      const clauses = Array.isArray(query?.$or) ? query.$or : [query];
      for (const m of matches.values()) {
        for (const clause of clauses) {
          if (clause._id && String(m._id) === String(clause._id)) return m;
          if (clause.creationOperationId && m.creationOperationId === clause.creationOperationId) return m;
        }
      }
      return null;
    },
  });
  Match.create = async (data) => {
    createCount += 1;
    if (afterCreate) await afterCreate(data);
    if (matches.has(String(data._id))) {
      const error = new Error("duplicate Match ID");
      error.code = 11000;
      throw error;
    }
    const row = { ...data, _id: data._id };
    matches.set(String(data._id), row);
    return row;
  };
  Match.findByIdAndDelete = async (id) => matches.get(String(id)) || null;
  Tournament.find = () => ({
    select() { return this; },
    sort() { return this; },
    lean: async () => [],
  });
  Tournament.findById = (id) => {
    const doc = { _id: id, format: "T20", allowMixedFormats: true };
    return {
      select() { return Promise.resolve(doc); },
      lean: async () => doc,
      then(resolve, reject) { return Promise.resolve(doc).then(resolve, reject); },
    };
  };
  Tournament.updateMany = async () => ({ acknowledged: true, matchedCount: 0, modifiedCount: 0 });
  claims.acquireTournamentAssignmentClaims = async (operation) => {
    const ids = [...new Set([operation.sourceTournamentId, operation.destinationTournamentId].filter(Boolean))].sort();
    for (const id of ids) {
      const items = activeClaims.get(id) || [];
      if (items.some((item) => item.operationId === operation.operationId)) {
        const error = new Error("operation already owns claim");
        error.code = "TOURNAMENT_ASSIGNMENT_OPERATION_IN_PROGRESS";
        error.uncertain = true;
        throw error;
      }
      items.push({ ...operation, tournamentId: id, state: "acquired" });
      activeClaims.set(id, items);
    }
    return {
      operation,
      markState: async (state) => {
        for (const id of ids) for (const item of activeClaims.get(id) || []) {
          if (item.operationId === operation.operationId) item.state = state;
        }
      },
      release: async () => {
        if (releaseFails) throw new Error("mock claim release failure");
        for (const id of ids) activeClaims.set(id, (activeClaims.get(id) || []).filter((item) => item.operationId !== operation.operationId));
      },
    };
  };
  claims.findAssignmentOperationClaims = async (operationId) => [...activeClaims.values()]
    .flat()
    .filter((item) => item.operationId === operationId);

  return {
    matches,
    activeClaims,
    operations: operationFixture.records,
    setReleaseFails(value) { releaseFails = value; },
    setAfterCreate(callback) { afterCreate = callback; },
    get createCount() { return createCount; },
    restore() {
      operationFixture.restore();
      Match.findById = originals.matchFindById;
      Match.findOne = originals.matchFindOne;
      Match.create = originals.matchCreate;
      Match.findByIdAndDelete = originals.matchFindByIdAndDelete;
      Tournament.find = originals.tournamentFind;
      Tournament.findById = originals.tournamentFindById;
      Tournament.updateMany = originals.tournamentUpdateMany;
      claims.acquireTournamentAssignmentClaims = originals.acquire;
      claims.findAssignmentOperationClaims = originals.findClaims;
    },
  };
};

const deleteThroughMatchController = async (f, matchId) => {
  const original = {
    findById: Match.findById,
    findByIdAndDelete: Match.findByIdAndDelete,
    rebuildPointsTable: matchController.rebuildPointsTable,
    rebuildPlayerLeaderboards: matchController.rebuildPlayerLeaderboards,
    rebuildPlayerStats: playerController.rebuildAllPlayerStats,
  };
  Match.findById = (id) => ({
    select() { return this; },
    lean: async () => f.matches.get(String(id)) || null,
    then(resolve, reject) {
      return Promise.resolve(f.matches.get(String(id)) || null).then(resolve, reject);
    },
  });
  Match.findByIdAndDelete = async (id) => {
    const key = String(id);
    const match = f.matches.get(key) || null;
    f.matches.delete(key);
    return match;
  };
  matchController.rebuildPointsTable = async () => {};
  matchController.rebuildPlayerLeaderboards = async () => ({ publication: { status: "published" } });
  playerController.rebuildAllPlayerStats = async () => true;
  try {
    const response = responseRecorder();
    await matchController.deleteMatch({ params: { id: String(matchId) } }, response);
    return response;
  } finally {
    Match.findById = original.findById;
    Match.findByIdAndDelete = original.findByIdAndDelete;
    matchController.rebuildPointsTable = original.rebuildPointsTable;
    matchController.rebuildPlayerLeaderboards = original.rebuildPlayerLeaderboards;
    playerController.rebuildAllPlayerStats = original.rebuildPlayerStats;
  }
};

test("same operation requests converge before a delayed duplicate insert can acquire a second claim", async () => {
  const f = fixture();
  let allowFirstInsert;
  let firstAtInsert;
  const firstWaiting = new Promise((resolve) => { firstAtInsert = resolve; });
  const insertGate = new Promise((resolve) => { allowFirstInsert = resolve; });
  f.setAfterCreate(async () => { firstAtInsert(); await insertGate; });
  try {
    const body = { teamA: "A", teamB: "B", tournament: tournamentA, assignmentOperationId: newId(1) };
    const first = responseRecorder();
    const firstRequest = createMatch({ body }, first);
    await firstWaiting;

    const second = responseRecorder();
    await createMatch({ body }, second);
    assert.equal(second.statusCode, 202);
    assert.equal(second.body.operation.status, "creating");
    assert.equal(f.activeClaims.get(tournamentA).length, 1);

    allowFirstInsert();
    await firstRequest;
    assert.equal(first.statusCode, 201);
    assert.equal(f.createCount, 1);
    assert.equal((f.activeClaims.get(tournamentA) || []).length, 0);
    assert.equal(f.operations.get(newId(1)).status, "completed");
  } finally {
    f.restore();
  }
});

test("a delayed same-ID request arriving after create completion replays without acquiring a second claim", async () => {
  const f = fixture();
  let allowFirstInsert;
  let firstAtInsert;
  const firstWaiting = new Promise((resolve) => { firstAtInsert = resolve; });
  const insertGate = new Promise((resolve) => { allowFirstInsert = resolve; });
  let allowSecondReservation;
  let secondAtReservation;
  const secondWaiting = new Promise((resolve) => { secondAtReservation = resolve; });
  const secondGate = new Promise((resolve) => { allowSecondReservation = resolve; });
  const originalReserve = ledger.reserveMatchOperation;
  let reservations = 0;
  ledger.reserveMatchOperation = async (...args) => {
    reservations += 1;
    if (reservations === 2) {
      secondAtReservation();
      await secondGate;
    }
    return originalReserve(...args);
  };
  f.setAfterCreate(async () => { firstAtInsert(); await insertGate; });
  try {
    const body = { teamA: "A", teamB: "B", tournament: tournamentA, assignmentOperationId: newId(11) };
    const first = responseRecorder();
    const firstRequest = createMatch({ body }, first);
    await firstWaiting;

    const second = responseRecorder();
    const secondRequest = createMatch({ body }, second);
    await secondWaiting;
    allowFirstInsert();
    await firstRequest;
    allowSecondReservation();
    await secondRequest;

    assert.equal(first.statusCode, 201);
    assert.equal(second.statusCode, 201);
    assert.equal(second.body.idempotentReplay, true);
    assert.equal(f.createCount, 1);
    assert.equal((f.activeClaims.get(tournamentA) || []).length, 0);
  } finally {
    ledger.reserveMatchOperation = originalReserve;
    f.restore();
  }
});

test("duplicate-key recovery releases the current request's own claim before returning replay success", async () => {
  const f = fixture();
  const operationId = newId(2);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const requestData = { teamA: "A", teamB: "B", tournament: tournamentA, status: "upcoming", phase: "upcoming" };
  const prepared = await ledger.prepareMatchCreatePayload(requestData, ledger.MATCH_CREATE_HASH_FIELDS);
  const existing = {
    ...requestData,
    _id: matchId,
    tournament: tournamentA,
    creationOperationId: operationId,
    creationRequestHash: prepared.requestHash,
  };
  let findCount = 0;
  Match.findById = (id) => ({
    select() { return this; },
    lean: async () => (++findCount === 1 ? null : existing),
  });
  Match.create = async () => {
    const error = new Error("duplicate Match ID");
    error.code = 11000;
    throw error;
  };
  try {
    const response = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", tournament: tournamentA, assignmentOperationId: operationId } }, response);
    assert.equal(response.statusCode, 201);
    assert.equal(response.body.idempotentReplay, true);
    assert.equal(response.body.assignmentCoordination.status, "released");
    assert.equal((f.activeClaims.get(tournamentA) || []).length, 0);
    assert.equal(f.operations.get(operationId).status, "completed");
  } finally {
    f.restore();
  }
});

test("duplicate-key recovery reports pending when its own claim release cannot be confirmed", async () => {
  const f = fixture();
  const operationId = newId(3);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const requestData = { teamA: "A", teamB: "B", tournament: tournamentA, status: "upcoming", phase: "upcoming" };
  const prepared = await ledger.prepareMatchCreatePayload(requestData, ledger.MATCH_CREATE_HASH_FIELDS);
  const existing = {
    ...requestData,
    _id: matchId,
    tournament: tournamentA,
    creationOperationId: operationId,
    creationRequestHash: prepared.requestHash,
  };
  let findCount = 0;
  Match.findById = (id) => ({
    select() { return this; },
    lean: async () => (++findCount === 1 ? null : existing),
  });
  Match.create = async () => {
    const error = new Error("duplicate Match ID");
    error.code = 11000;
    throw error;
  };
  f.setReleaseFails(true);
  try {
    const response = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", tournament: tournamentA, assignmentOperationId: operationId } }, response);
    assert.equal(response.statusCode, 202);
    assert.notEqual(response.body.assignmentCoordination.status, "released");
    assert.equal((f.activeClaims.get(tournamentA) || []).length, 1);
  } finally {
    f.restore();
  }
});

test("a deleted Match leaves a permanent create tombstone and changed payload reuse conflicts", async () => {
  const f = fixture();
  const operationId = newId(4);
  try {
    const first = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", assignmentOperationId: operationId } }, first);
    assert.equal(first.statusCode, 201);
    const matchId = String(first.body.match._id);
    f.matches.delete(matchId);

    const replay = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", assignmentOperationId: operationId } }, replay);
    assert.equal(replay.statusCode, 410);
    assert.equal(replay.body.operation.status, "deleted");
    assert.equal(f.createCount, 1);

    const changed = responseRecorder();
    await createMatch({ body: { teamA: "Changed", teamB: "B", assignmentOperationId: operationId } }, changed);
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.body.code, "MATCH_OPERATION_ID_CONFLICT");
    assert.equal(f.createCount, 1);
  } finally {
    f.restore();
  }
});

test("a pre-1.27 tombstone without identity provenance does not trust stored deletion aliases", async () => {
  const f = fixture();
  const operationId = newId(46);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const original = await ledger.prepareMatchCreatePayload({ teamA: "A", teamB: "B" }, ledger.MATCH_CREATE_HASH_FIELDS);
  const changed = await ledger.prepareMatchCreatePayload({ teamA: "Changed", teamB: "B" }, ledger.MATCH_CREATE_HASH_FIELDS);
  try {
    await ledger.reserveMatchOperation({
      operationId,
      operationType: "match-create",
      requestHash: original.requestHash,
      compatibleRequestHashes: [changed.requestHash],
      matchId,
      initialStatus: "deleted",
      claimStatus: "not-required",
      terminalCode: "MATCH_DELETED",
    });
    // Model a legacy tombstone created before immutable identity provenance was stored.
    delete f.operations.get(operationId).creationIdentityHashes;

    const changedReplay = responseRecorder();
    await createMatch({ body: { teamA: "Changed", teamB: "B", assignmentOperationId: operationId } }, changedReplay);
    assert.equal(changedReplay.statusCode, 409);
    assert.equal(changedReplay.body.code, "MATCH_OPERATION_ID_CONFLICT");

    const originalReplay = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", assignmentOperationId: operationId } }, originalReplay);
    assert.equal(originalReplay.statusCode, 410);
    assert.equal(originalReplay.body.operation.status, "deleted");
    assert.equal(f.createCount, 0);
  } finally {
    f.restore();
  }
});

test("a pre-1.27 tombstone retains a supported original canonical alias", async () => {
  const f = fixture();
  const operationId = newId(47);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const original = await ledger.prepareMatchCreatePayload({ teamA: "A", teamB: "B" }, ledger.MATCH_CREATE_HASH_FIELDS);
  const originalCanonicalAlias = ledger.canonicalMatchCreateRequestHash(original.data);
  try {
    await ledger.reserveMatchOperation({
      operationId,
      operationType: "match-create",
      requestHash: "legacy-primary-hash",
      compatibleRequestHashes: [originalCanonicalAlias],
      matchId,
      initialStatus: "deleted",
      claimStatus: "not-required",
      terminalCode: "MATCH_DELETED",
    });
    delete f.operations.get(operationId).creationIdentityHashes;

    const originalReplay = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", assignmentOperationId: operationId } }, originalReplay);
    assert.equal(originalReplay.statusCode, 410);
    assert.equal(originalReplay.body.operation.status, "deleted");

    const changedReplay = responseRecorder();
    await createMatch({ body: { teamA: "Changed", teamB: "B", assignmentOperationId: operationId } }, changedReplay);
    assert.equal(changedReplay.statusCode, 409);
    assert.equal(f.createCount, 0);
  } finally {
    f.restore();
  }
});

test("a tournament edit cannot become a create hash during deletion; changed replay conflicts", async () => {
  const f = fixture();
  const operationId = newId(40);
  const originalPayload = { teamA: "A", teamB: "B", tournament: tournamentA };
  const changedPayload = { ...originalPayload, tournament: tournamentB };
  try {
    const created = responseRecorder();
    await createMatch({ body: { ...originalPayload, assignmentOperationId: operationId } }, created);
    assert.equal(created.statusCode, 201);
    const matchId = String(created.body.match._id);
    const row = f.matches.get(matchId);
    const record = f.operations.get(operationId);
    const immutableIdentity = {
      requestHash: record.requestHash,
      compatibleRequestHashes: [...(record.compatibleRequestHashes || [])],
      creationIdentityHashes: [...record.creationIdentityHashes],
    };

    row.tournament = new mongoose.Types.ObjectId(tournamentB);
    const deletion = await deleteThroughMatchController(f, matchId);
    assert.equal(deletion.statusCode, 200);
    assert.equal(deletion.body.deleted, true);
    assert.equal(f.operations.get(operationId).status, "deleted");
    assert.equal(f.operations.get(operationId).requestHash, immutableIdentity.requestHash);
    assert.deepEqual(f.operations.get(operationId).compatibleRequestHashes || [], immutableIdentity.compatibleRequestHashes);
    assert.deepEqual(f.operations.get(operationId).creationIdentityHashes, immutableIdentity.creationIdentityHashes);

    const changedReplay = responseRecorder();
    await createMatch({ body: { ...changedPayload, assignmentOperationId: operationId } }, changedReplay);
    assert.equal(changedReplay.statusCode, 409);
    assert.equal(changedReplay.body.code, "MATCH_OPERATION_ID_CONFLICT");
    assert.equal(f.matches.size, 0);
    assert.equal(f.operations.get(operationId).requestHash, immutableIdentity.requestHash);
    assert.deepEqual(f.operations.get(operationId).compatibleRequestHashes || [], immutableIdentity.compatibleRequestHashes);
    assert.deepEqual(f.operations.get(operationId).creationIdentityHashes, immutableIdentity.creationIdentityHashes);
  } finally {
    f.restore();
  }
});

test("the original create payload still resolves to deleted after a tournament edit and repeated deletion", async () => {
  const f = fixture();
  const operationId = newId(41);
  const originalPayload = { teamA: "A", teamB: "B", tournament: tournamentA };
  try {
    const created = responseRecorder();
    await createMatch({ body: { ...originalPayload, assignmentOperationId: operationId } }, created);
    const matchId = String(created.body.match._id);
    const row = f.matches.get(matchId);
    const record = f.operations.get(operationId);
    const immutableIdentity = {
      requestHash: record.requestHash,
      compatibleRequestHashes: [...(record.compatibleRequestHashes || [])],
      creationIdentityHashes: [...record.creationIdentityHashes],
    };

    row.tournament = new mongoose.Types.ObjectId(tournamentB);
    const deletion = await deleteThroughMatchController(f, matchId);
    assert.equal(deletion.body.deleted, true);

    const replay = responseRecorder();
    await createMatch({ body: { ...originalPayload, assignmentOperationId: operationId } }, replay);
    assert.equal(replay.statusCode, 410);
    assert.equal(replay.body.operation.status, "deleted");

    const repeatedDeletion = await deleteThroughMatchController(f, matchId);
    assert.equal(repeatedDeletion.statusCode, 404);
    assert.equal(f.operations.get(operationId).requestHash, immutableIdentity.requestHash);
    assert.deepEqual(f.operations.get(operationId).compatibleRequestHashes || [], immutableIdentity.compatibleRequestHashes);
    assert.deepEqual(f.operations.get(operationId).creationIdentityHashes, immutableIdentity.creationIdentityHashes);
    assert.equal(f.matches.size, 0);
  } finally {
    f.restore();
  }
});

test("legacy deletion adopts only the persisted create hash and does not infer aliases from edited Match state", async () => {
  const f = fixture();
  const operationId = newId(42);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const originalPayload = { teamA: "A", teamB: "B", tournament: tournamentA, status: "upcoming", phase: "upcoming" };
  const prepared = await ledger.prepareMatchCreatePayload(originalPayload, ledger.MATCH_CREATE_HASH_FIELDS);
  const legacyCanonicalHash = ledger.canonicalMatchCreateRequestHash(prepared.data);
  const legacyMatch = new Match({
    ...prepared.data,
    _id: matchId,
    creationOperationId: operationId,
    creationRequestHash: legacyCanonicalHash,
  });
  legacyMatch.tournament = new mongoose.Types.ObjectId(tournamentB);
  f.matches.set(String(matchId), legacyMatch);
  try {
    assert.equal(f.operations.has(operationId), false);
    const deletion = await deleteThroughMatchController(f, matchId);
    assert.equal(deletion.body.deleted, true);

    const adopted = f.operations.get(operationId);
    assert.equal(adopted.status, "deleted");
    assert.equal(adopted.requestHash, legacyCanonicalHash);
    assert.deepEqual(adopted.compatibleRequestHashes || [], []);
    assert.deepEqual(adopted.creationIdentityHashes, [legacyCanonicalHash]);

    const changedReplay = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", tournament: tournamentB, assignmentOperationId: operationId } }, changedReplay);
    assert.equal(changedReplay.statusCode, 409);
    assert.equal(f.matches.size, 0);

    const originalReplay = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", tournament: tournamentA, assignmentOperationId: operationId } }, originalReplay);
    assert.equal(originalReplay.statusCode, 410);
    assert.equal(originalReplay.body.operation.status, "deleted");
    assert.deepEqual(f.operations.get(operationId).compatibleRequestHashes || [], []);
    assert.deepEqual(f.operations.get(operationId).creationIdentityHashes, [legacyCanonicalHash]);
  } finally {
    f.restore();
  }
});

test("a legacy deletion tombstone recognizes the original payload but rejects a changed replay", async () => {
  const f = fixture();
  const operationId = newId(15);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const legacyHash = require("crypto").createHash("sha256")
    .update(JSON.stringify({ teamA: "A", teamB: "B", status: "upcoming", phase: "upcoming" }))
    .digest("hex");
  try {
    await ledger.reserveMatchOperation({
      operationId,
      operationType: "match-create",
      requestHash: legacyHash,
      matchId,
      initialStatus: "deleted",
      claimStatus: "not-required",
      terminalCode: "MATCH_DELETED",
    });
    const replay = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", assignmentOperationId: operationId } }, replay);
    assert.equal(replay.statusCode, 410);
    assert.equal(f.createCount, 0);

    const changed = responseRecorder();
    await createMatch({ body: { teamA: "Changed", teamB: "B", assignmentOperationId: operationId } }, changed);
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.body.code, "MATCH_OPERATION_ID_CONFLICT");
    assert.equal(f.createCount, 0);
  } finally {
    f.restore();
  }
});

test("a Phase 1.23 canonical-subset tombstone remains compatible with full-schema hashing", async () => {
  const f = fixture();
  const operationId = newId(27);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const prepared = await ledger.prepareMatchCreatePayload({ teamA: "A", teamB: "B" }, ledger.MATCH_CREATE_HASH_FIELDS);
  const previousCanonicalHash = ledger.canonicalMatchCreateRequestHash(prepared.data);
  try {
    await ledger.reserveMatchOperation({
      operationId,
      operationType: "match-create",
      requestHash: previousCanonicalHash,
      matchId,
      initialStatus: "deleted",
      claimStatus: "not-required",
      terminalCode: "MATCH_DELETED",
    });
    const response = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", assignmentOperationId: operationId } }, response);
    assert.equal(response.statusCode, 410);
    assert.equal(response.body.operation.status, "deleted");
    assert.equal(f.createCount, 0);
  } finally {
    f.restore();
  }
});

test("a failed create completion is reconciled from its saved Match and releases the create claim", async () => {
  const f = fixture();
  const operationId = newId(14);
  const originalFinish = ledger.finishCreateWrite;
  let failOnce = true;
  ledger.finishCreateWrite = async (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("ledger completion acknowledgement was lost");
    }
    return originalFinish(...args);
  };
  try {
    const response = responseRecorder();
    await createMatch({
      body: { teamA: "A", teamB: "B", assignmentOperationId: operationId },
    }, response);
    assert.equal(response.statusCode, 201, JSON.stringify(response.body));
    assert.equal(response.body.operation.status, "completed");
    assert.equal(f.matches.size, 1);
    assert.equal(f.operations.get(operationId).stateToken || "", "");
  } finally {
    ledger.finishCreateWrite = originalFinish;
    f.restore();
  }
});

test("a legacy create operation is tombstoned before deletion and a late retry cannot recreate it", async () => {
  const f = fixture();
  const operationId = newId(21);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const request = { teamA: "A", teamB: "B", status: "upcoming", phase: "upcoming" };
  const prepared = await ledger.prepareMatchCreatePayload(request, ledger.MATCH_CREATE_HASH_FIELDS);
  const legacyHash = require("crypto").createHash("sha256").update(JSON.stringify(request)).digest("hex");
  f.matches.set(String(matchId), {
    ...prepared.data,
    _id: matchId,
    creationOperationId: operationId,
    creationRequestHash: legacyHash,
  });
  try {
    const deletion = await ledger.beginCreateOperationDeletion({
      operationId,
      matchId,
      requestHash: legacyHash,
    });
    assert.equal(deletion.acquired, true);
    assert.equal(f.operations.get(operationId).status, "deleting");
    assert.deepEqual(f.operations.get(operationId).compatibleRequestHashes || [], []);
    assert.deepEqual(f.operations.get(operationId).creationIdentityHashes, [legacyHash]);

    // The fence is durable before the Match removal, matching the controller's order.
    f.matches.delete(String(matchId));
    await ledger.finishCreateOperationDeletion(operationId, deletion.token, "deleted");

    const response = responseRecorder();
    await createMatch({ body: { ...request, assignmentOperationId: operationId } }, response);
    assert.equal(response.statusCode, 410);
    assert.equal(response.body.operation.status, "deleted");
    assert.equal(f.matches.has(String(matchId)), false);
    assert.equal(f.createCount, 0);
  } finally {
    f.restore();
  }
});

test("deletion winning after reservation prevents create from acquiring the persistence lease", async () => {
  const f = fixture();
  const operationId = newId(22);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const prepared = await ledger.prepareMatchCreatePayload({ teamA: "A", teamB: "B" }, ledger.MATCH_CREATE_HASH_FIELDS);
  try {
    await ledger.reserveMatchOperation({
      operationId, operationType: "match-create", requestHash: prepared.requestHash,
      matchId, claimStatus: "not-required",
    });
    const deletion = await ledger.beginCreateOperationDeletion({
      operationId, matchId, requestHash: prepared.requestHash,
    });
    assert.equal(deletion.acquired, true);

    const lease = await ledger.beginCreateWrite(operationId);
    assert.equal(lease.acquired, false);
    assert.equal(f.matches.has(String(matchId)), false);
    assert.equal(f.operations.get(operationId).status, "deleting");

    await ledger.finishCreateOperationDeletion(operationId, deletion.token, "deleted");
    const retry = await ledger.beginCreateWrite(operationId);
    assert.equal(retry.acquired, false);
    assert.equal(f.operations.get(operationId).status, "deleted");
  } finally {
    f.restore();
  }
});

test("a create persistence lease makes concurrent deletion wait until the Match write is terminal", async () => {
  const f = fixture();
  const operationId = newId(23);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const prepared = await ledger.prepareMatchCreatePayload({ teamA: "A", teamB: "B" }, ledger.MATCH_CREATE_HASH_FIELDS);
  try {
    await ledger.reserveMatchOperation({
      operationId, operationType: "match-create", requestHash: prepared.requestHash,
      matchId, claimStatus: "not-required",
    });
    const lease = await ledger.beginCreateWrite(operationId);
    assert.equal(lease.acquired, true);

    const deletion = await ledger.beginCreateOperationDeletion({
      operationId, matchId, requestHash: prepared.requestHash,
    });
    assert.equal(deletion.acquired, false);
    assert.equal(deletion.busy, true);
    assert.equal(f.operations.get(operationId).status, "creating");

    f.matches.set(String(matchId), { ...prepared.data, _id: matchId, creationOperationId: operationId, creationRequestHash: prepared.requestHash });
    await ledger.finishCreateWrite(operationId, lease.token, "completed", "not-required");

    const retryDeletion = await ledger.beginCreateOperationDeletion({
      operationId, matchId, requestHash: prepared.requestHash,
    });
    assert.equal(retryDeletion.acquired, true);
    f.matches.delete(String(matchId));
    await ledger.finishCreateOperationDeletion(operationId, retryDeletion.token, "deleted");
    assert.equal(f.matches.has(String(matchId)), false);
    assert.equal(f.operations.get(operationId).status, "deleted");
  } finally {
    f.restore();
  }
});

test("a write acknowledgement error stays uncertain even if the Match may have persisted", async () => {
  const f = fixture();
  const operationId = newId(24);
  const originalCreate = Match.create;
  Match.create = async (data) => {
    await originalCreate(data);
    throw new Error("connection closed after server write");
  };
  try {
    const response = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", assignmentOperationId: operationId } }, response);
    assert.equal(response.statusCode, 202);
    assert.equal(response.body.operation.status, "uncertain");
    assert.ok(response.body.operation.operationId);
    assert.equal(f.matches.size, 1);
    assert.equal(f.operations.get(operationId).status, "uncertain");
    assert.ok(f.operations.get(operationId).stateToken);

    const reconciled = await ledger.reconcileCreateOperation(operationId);
    assert.equal(reconciled.kind, "completed");
    assert.equal(f.operations.get(operationId).status, "completed");
    assert.equal(f.matches.size, 1);
  } finally {
    Match.create = originalCreate;
    f.restore();
  }
});

test("status reconciliation exposes rather than hides a Match that contradicts a deleted tombstone", async () => {
  const f = fixture();
  const operationId = newId(25);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const prepared = await ledger.prepareMatchCreatePayload({ teamA: "A", teamB: "B" }, ledger.MATCH_CREATE_HASH_FIELDS);
  try {
    await ledger.reserveMatchOperation({
      operationId, operationType: "match-create", requestHash: prepared.requestHash,
      matchId, initialStatus: "deleted", claimStatus: "not-required", terminalCode: "MATCH_DELETED",
    });
    f.matches.set(String(matchId), {
      ...prepared.data, _id: matchId, creationOperationId: operationId, creationRequestHash: prepared.requestHash,
    });
    const response = responseRecorder();
    await matchOperationController.getMatchOperation({ params: { operationId } }, response);
    assert.equal(response.statusCode, 409);
    assert.equal(response.body.code, "MATCH_OPERATION_CONFLICT");
    assert.equal(f.operations.get(operationId).status, "deleted");
    assert.equal(f.matches.has(String(matchId)), true);
  } finally {
    f.restore();
  }
});

test("repeated tombstone completion and create replay converge on deleted without a Match", async () => {
  const f = fixture();
  const operationId = newId(26);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const prepared = await ledger.prepareMatchCreatePayload({ teamA: "A", teamB: "B" }, ledger.MATCH_CREATE_HASH_FIELDS);
  try {
    const first = await ledger.beginCreateOperationDeletion({ operationId, matchId, requestHash: prepared.requestHash });
    assert.equal(first.acquired, true);
    await ledger.finishCreateOperationDeletion(operationId, first.token, "deleted");
    const second = await ledger.beginCreateOperationDeletion({ operationId, matchId, requestHash: prepared.requestHash });
    assert.equal(second.acquired, true);
    await ledger.finishCreateOperationDeletion(operationId, second.token, "deleted");

    const response = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", assignmentOperationId: operationId } }, response);
    assert.equal(response.statusCode, 410);
    assert.equal(f.operations.get(operationId).status, "deleted");
    assert.equal(f.matches.size, 0);
    assert.equal(f.createCount, 0);
  } finally {
    f.restore();
  }
});

test("an existing insertion-order create hash is adopted as a private compatibility alias", async () => {
  const f = fixture();
  const operationId = newId(12);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const requestData = { teamA: "A", teamB: "B", tournament: tournamentA, status: "upcoming", phase: "upcoming" };
  const legacyMatch = {
    ...requestData,
    _id: matchId,
    creationOperationId: operationId,
    creationRequestHash: require("crypto").createHash("sha256").update(JSON.stringify(requestData)).digest("hex"),
  };
  f.matches.set(String(matchId), legacyMatch);
  try {
    const response = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "B", tournament: tournamentA, assignmentOperationId: operationId } }, response);
    const stored = f.operations.get(operationId);
    assert.equal(response.statusCode, 201);
    assert.equal(response.body.idempotentReplay, true);
    assert.equal(stored.compatibleRequestHashes.includes(legacyMatch.creationRequestHash), true);
    assert.equal(stored.compatibleRequestHashes.length, 2);
    assert.equal(Object.hasOwn(response.body.operation, "requestHash"), false);
    assert.equal(f.createCount, 0);
  } finally {
    f.restore();
  }
});

test("a live Match with the supported legacy canonical hash replays without another insert", async () => {
  const f = fixture();
  const operationId = newId(43);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const request = { teamA: "A", teamB: "B" };
  const prepared = await ledger.prepareMatchCreatePayload(request, ledger.MATCH_CREATE_HASH_FIELDS);
  const legacyCanonicalHash = ledger.canonicalMatchCreateRequestHash(prepared.data);
  const prior = new Match({
    ...prepared.data,
    _id: matchId,
    creationOperationId: operationId,
    creationRequestHash: legacyCanonicalHash,
  });
  f.matches.set(String(matchId), prior);
  try {
    const response = responseRecorder();
    await createMatch({ body: { ...request, assignmentOperationId: operationId } }, response);
    const stored = f.operations.get(operationId);
    assert.equal(response.statusCode, 201);
    assert.equal(response.body.idempotentReplay, true);
    assert.equal(stored.status, "completed");
    assert.equal(stored.compatibleRequestHashes.includes(legacyCanonicalHash), true);
    assert.equal(f.createCount, 0);
  } finally {
    f.restore();
  }
});

test("a live Match with the current full canonical hash still replays", async () => {
  const f = fixture();
  const operationId = newId(44);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const request = { teamA: "A", teamB: "B" };
  const prepared = await ledger.prepareMatchCreatePayload(request, ledger.MATCH_CREATE_HASH_FIELDS);
  const prior = new Match({
    ...prepared.data,
    _id: matchId,
    creationOperationId: operationId,
    creationRequestHash: prepared.requestHash,
  });
  f.matches.set(String(matchId), prior);
  try {
    const response = responseRecorder();
    await createMatch({ body: { ...request, assignmentOperationId: operationId } }, response);
    assert.equal(response.statusCode, 201);
    assert.equal(response.body.idempotentReplay, true);
    assert.equal(f.createCount, 0);
  } finally {
    f.restore();
  }
});

test("a changed payload still conflicts with a live Match carrying a legacy canonical hash", async () => {
  const f = fixture();
  const operationId = newId(45);
  const matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  const original = { teamA: "A", teamB: "B" };
  const prepared = await ledger.prepareMatchCreatePayload(original, ledger.MATCH_CREATE_HASH_FIELDS);
  const prior = new Match({
    ...prepared.data,
    _id: matchId,
    creationOperationId: operationId,
    creationRequestHash: ledger.canonicalMatchCreateRequestHash(prepared.data),
  });
  f.matches.set(String(matchId), prior);
  try {
    const response = responseRecorder();
    await createMatch({ body: { teamA: "Changed", teamB: "B", assignmentOperationId: operationId } }, response);
    assert.equal(response.statusCode, 409);
    assert.equal(response.body.code, "ASSIGNMENT_OPERATION_PAYLOAD_CONFLICT");
    assert.equal(f.operations.has(operationId), false);
    assert.equal(f.createCount, 0);
  } finally {
    f.restore();
  }
});

test("invalid team input is rejected before reserving an operation", async () => {
  const f = fixture();
  const operationId = newId(13);
  try {
    const response = responseRecorder();
    await createMatch({ body: { teamA: "A", teamB: "A", assignmentOperationId: operationId } }, response);
    assert.equal(response.statusCode, 400);
    assert.equal(response.body.message.includes("different"), true);
    assert.equal(f.operations.has(operationId), false);
    assert.equal(f.createCount, 0);
  } finally {
    f.restore();
  }
});

test("operation IDs are globally unique across create and reassignment descriptors", async () => {
  const f = fixture();
  const operationId = newId(5);
  try {
    await ledger.reserveMatchOperation({
      operationId,
      operationType: "match-reassign",
      requestHash: "hash-a",
      matchId: new mongoose.Types.ObjectId(),
      sourceTournamentId: "000000000000000000000001",
      destinationTournamentId: "000000000000000000000002",
      claimStatus: "pending",
    });
    await assert.rejects(() => ledger.reserveMatchOperation({
      operationId,
      operationType: "match-create",
      requestHash: "hash-b",
      matchId: new mongoose.Types.ObjectId(),
      destinationTournamentId: "000000000000000000000003",
      claimStatus: "pending",
    }), { code: "MATCH_OPERATION_ID_CONFLICT" });
    assert.equal(f.operations.size, 1);
  } finally {
    f.restore();
  }
});

test("create-operation status endpoint returns safe public state and never the request hash", async () => {
  const f = fixture();
  const operationId = newId(6);
  try {
    await ledger.reserveMatchOperation({
      operationId,
      operationType: "match-create",
      requestHash: "private-hash",
      matchId: new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24)),
      claimStatus: "not-required",
    });
    const response = responseRecorder();
    await matchOperationController.getMatchOperation({ params: { operationId } }, response);
    assert.equal(response.statusCode, 202);
    assert.equal(response.body.operation.status, "pending");
    assert.equal(Object.hasOwn(response.body.operation, "requestHash"), false);
    assert.equal(Object.hasOwn(response.body.operation, "compatibleRequestHashes"), false);
    assert.equal(Object.hasOwn(response.body.operation, "creationIdentityHashes"), false);
    assert.equal(MatchOperation.schema.path("creationIdentityHashes").options.select, false);

    const serialized = serializeMatch({ _id: "m", creationRequestHash: "private-hash" });
    assert.equal(Object.hasOwn(serialized, "creationRequestHash"), false);
  } finally {
    f.restore();
  }
});

test("getMatchOperation recovers an existing Match even if MatchOperation ledger row is absent", async () => {
  const f = fixture();
  const operationId = newId(250);
  const deterministicId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
  try {
    const missing = responseRecorder();
    await matchOperationController.getMatchOperation({ params: { operationId } }, missing);
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.body.code, "MATCH_OPERATION_NOT_FOUND");
    assert.equal(missing.body.matchExists, false);

    f.matches.set(String(deterministicId), {
      _id: deterministicId,
      teamA: "Alpha",
      teamB: "Beta",
      creationOperationId: operationId,
    });
    const response = responseRecorder();
    await matchOperationController.getMatchOperation({ params: { operationId } }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.operation.status, "completed");
    assert.equal(response.body.match._id, String(deterministicId));

    f.matches.set(String(deterministicId), {
      _id: deterministicId,
      teamA: "Alpha",
      teamB: "Beta",
      creationOperationId: newId(251),
    });
    const conflict = responseRecorder();
    await matchOperationController.getMatchOperation({ params: { operationId } }, conflict);
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.body.code, "MATCH_OPERATION_CONFLICT");
  } finally {
    f.restore();
  }
});
