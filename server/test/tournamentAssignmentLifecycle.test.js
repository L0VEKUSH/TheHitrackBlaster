"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Match = require("../models/Match");
const { Tournament } = require("../models/other");
const matchController = require("../controllers/matchController");
const tournamentController = require("../controllers/tournamentController");
const claims = require("../utils/tournamentAssignmentClaims");
const { installInMemoryMatchOperationLedger } = require("./helpers/inMemoryMatchOperationLedger");
installInMemoryMatchOperationLedger();

const responseRecorder = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const makeFixture = (ids = ["tournament-a", "tournament-b"]) => {
  const originals = {
    tournamentUpdateOne: Tournament.updateOne,
    tournamentDeleteOne: Tournament.deleteOne,
    tournamentFindById: Tournament.findById,
    tournamentFind: Tournament.find,
    matchFindById: Match.findById,
    matchCreate: Match.create,
    matchCountDocuments: Match.countDocuments,
  };
  const records = new Map(ids.map((id) => [id, {
    exists: true,
    activeMatchAssignmentClaims: undefined,
    assignmentClaims: [],
    assignmentLifecycle: undefined,
  }]));
  const calls = [];
  let assignedMatchCount = 0;

  const matchesFilter = (record, filter) => {
    if (!record?.exists) return false;
    if (filter.assignmentClaims?.$elemMatch) {
      const operationId = filter.assignmentClaims.$elemMatch.operationId;
      if (!record.assignmentClaims.some((claim) => claim.operationId === operationId)) return false;
    }
    if (filter["assignmentClaims.operationId"]?.$ne) {
      const operationId = filter["assignmentClaims.operationId"].$ne;
      if (record.assignmentClaims.some((claim) => claim.operationId === operationId)) return false;
    }
    if (filter["assignmentLifecycle.status"]?.$ne &&
        record.assignmentLifecycle?.status === filter["assignmentLifecycle.status"].$ne) return false;
    if (filter["assignmentClaims.0"]?.$exists === false && record.assignmentClaims.length !== 0) return false;
    if (filter["assignmentClaims.0"]?.$exists === true && record.assignmentClaims.length === 0) return false;
    if (Array.isArray(filter.$or)) {
      const claimCount = record.activeMatchAssignmentClaims;
      const oldGuardPasses = filter.$or.some((clause) => {
        if (clause.activeMatchAssignmentClaims === 0) return claimCount === 0;
        if (clause.activeMatchAssignmentClaims?.$exists === false) return claimCount === undefined;
        return false;
      });
      if (!oldGuardPasses) return false;
    }
    if (filter["assignmentLifecycle.operationId"] &&
        record.assignmentLifecycle?.operationId !== filter["assignmentLifecycle.operationId"]) return false;
    return true;
  };

  Tournament.updateOne = async (filter, update, options) => {
    calls.push({ id: String(filter._id), filter, update, options });
    const record = records.get(String(filter._id));
    if (!matchesFilter(record, filter)) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
    if (update.$push?.assignmentClaims) {
      record.assignmentClaims.push({ ...update.$push.assignmentClaims });
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    }
    if (update.$set?.["assignmentClaims.$.state"]) {
      const operationId = filter.assignmentClaims.$elemMatch.operationId;
      const claim = record.assignmentClaims.find((item) => item.operationId === operationId);
      claim.state = update.$set["assignmentClaims.$.state"];
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    }
    if (update.$pull?.assignmentClaims) {
      const operationId = update.$pull.assignmentClaims.operationId;
      const length = record.assignmentClaims.length;
      record.assignmentClaims = record.assignmentClaims.filter((item) => item.operationId !== operationId);
      return { acknowledged: true, matchedCount: 1, modifiedCount: record.assignmentClaims.length < length ? 1 : 0 };
    }
    if (update.$set?.assignmentLifecycle) {
      record.assignmentLifecycle = { ...update.$set.assignmentLifecycle };
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    }
    if (update.$unset?.assignmentLifecycle) {
      record.assignmentLifecycle = undefined;
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    }
    return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
  };
  Tournament.deleteOne = async (filter, options) => {
    calls.push({ id: String(filter._id), filter, delete: true, options });
    const record = records.get(String(filter._id));
    if (!matchesFilter(record, filter)) return { acknowledged: true, deletedCount: 0 };
    record.exists = false;
    return { acknowledged: true, deletedCount: 1 };
  };
  Tournament.findById = (id) => ({
    select() { return this; },
    lean: async () => {
      const record = records.get(String(id));
      return record?.exists ? { _id: id, ...record, assignmentClaims: record.assignmentClaims.map((claim) => ({ ...claim })) } : null;
    },
  });
  Tournament.find = (filter) => ({
    select() { return this; },
    lean: async () => [...records.entries()]
      .filter(([, record]) => record.exists && record.assignmentClaims.some((claim) => claim.operationId === filter["assignmentClaims.operationId"]))
      .map(([id, record]) => ({ _id: id, assignmentClaims: record.assignmentClaims.map((claim) => ({ ...claim })) })),
  });
  Match.countDocuments = async (filter) => {
    assert.deepEqual(filter, { tournament: "tournament-a" });
    return assignedMatchCount;
  };

  return {
    records,
    calls,
    setAssignedMatchCount(value) { assignedMatchCount = value; },
    restore() {
      Tournament.updateOne = originals.tournamentUpdateOne;
      Tournament.deleteOne = originals.tournamentDeleteOne;
      Tournament.findById = originals.tournamentFindById;
      Tournament.find = originals.tournamentFind;
      Match.findById = originals.matchFindById;
      Match.create = originals.matchCreate;
      Match.countDocuments = originals.matchCountDocuments;
    },
  };
};

const newId = (value) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const createTournamentId = "00000000000000000000000a";

test("operation claims acquire source and destination in sorted order and release only their operation ID", async () => {
  const fixture = makeFixture();
  try {
    const op = {
      operationId: newId(1),
      operationType: "reassign",
      matchId: "match-1",
      sourceTournamentId: "tournament-b",
      destinationTournamentId: "tournament-a",
    };
    const claim = await claims.acquireTournamentAssignmentClaims(op);
    assert.deepEqual(fixture.calls.slice(0, 2).map((call) => call.id), ["tournament-a", "tournament-b"]);
    for (const tournamentId of ["tournament-a", "tournament-b"]) {
      const saved = fixture.records.get(tournamentId).assignmentClaims[0];
      assert.equal(saved.operationId, op.operationId);
      assert.equal(saved.operationType, "reassign");
      assert.equal(saved.matchId, "match-1");
      assert.equal(saved.sourceTournamentId, "tournament-b");
      assert.equal(saved.destinationTournamentId, "tournament-a");
      assert.ok(saved.acquiredAt instanceof Date);
      assert.equal(saved.state, "acquired");
    }
    fixture.records.get("tournament-a").assignmentClaims.push({ operationId: newId(2), state: "acquired" });
    await claim.markState("match-write-confirmed");
    await claim.release();
    assert.deepEqual(fixture.records.get("tournament-a").assignmentClaims.map((item) => item.operationId), [newId(2)]);
    assert.deepEqual(fixture.records.get("tournament-b").assignmentClaims, []);
    assert.ok(fixture.calls.every((call) => call.options.writeConcern.w === "majority"));
  } finally {
    fixture.restore();
  }
});

test("concurrent operation claims coexist, and releasing one cannot release another", async () => {
  const fixture = makeFixture(["tournament-a"]);
  try {
    const first = await claims.acquireTournamentAssignmentClaims({
      operationId: newId(3), operationType: "create", matchId: "match-3", destinationTournamentId: "tournament-a",
    });
    const second = await claims.acquireTournamentAssignmentClaims({
      operationId: newId(4), operationType: "create", matchId: "match-4", destinationTournamentId: "tournament-a",
    });
    assert.deepEqual(fixture.records.get("tournament-a").assignmentClaims.map((claim) => claim.operationId), [newId(3), newId(4)]);
    await first.release();
    assert.deepEqual(fixture.records.get("tournament-a").assignmentClaims.map((claim) => claim.operationId), [newId(4)]);
    await second.release();
    assert.deepEqual(fixture.records.get("tournament-a").assignmentClaims, []);
  } finally {
    fixture.restore();
  }
});

test("a deleted source may be repaired, while the destination still has to be claimed", async () => {
  const fixture = makeFixture(["tournament-b"]);
  try {
    const claim = await claims.acquireTournamentAssignmentClaims({
      operationId: newId(5), operationType: "reassign", matchId: "match-5",
      sourceTournamentId: "deleted-source", destinationTournamentId: "tournament-b",
    });
    assert.deepEqual(claim.claimedTournamentIds, ["tournament-b"]);
    assert.equal(fixture.records.get("tournament-b").assignmentClaims[0].sourceTournamentId, "deleted-source");
    await claim.markState("match-write-confirmed");
    await claim.release();
  } finally {
    fixture.restore();
  }
});

test("a deletion lifecycle marker prevents a later assignment claim", async () => {
  const fixture = makeFixture(["tournament-a"]);
  fixture.records.get("tournament-a").assignmentLifecycle = {
    status: "deleting", operationId: newId(11), acquiredAt: new Date(), ownerInstanceId: "owner", ownerProcessId: 1,
  };
  try {
    await assert.rejects(() => claims.acquireTournamentAssignmentClaims({
      operationId: newId(12), operationType: "create", matchId: "match-12", destinationTournamentId: "tournament-a",
    }), { code: "TOURNAMENT_DELETION_IN_PROGRESS" });
    assert.deepEqual(fixture.records.get("tournament-a").assignmentClaims, []);
  } finally {
    fixture.restore();
  }
});

test("match reassignment persists operation ID and claims both tournaments before the optimistic save", async () => {
  const fixture = makeFixture();
  const originalFindById = Match.findById;
  const match = {
    _id: "match-1", tournament: "tournament-b", status: "upcoming", __v: 4,
    set(fields) { Object.assign(this, fields); },
    async save() { this.__v += 1; return this; },
  };
  Match.findById = async () => match;
  try {
    const response = responseRecorder();
    await matchController.updateMatch({
      params: { id: "match-1" },
      body: { tournament: "tournament-a", assignmentOperationId: newId(6), expectedStateVersion: 4 },
    }, response);
    assert.equal(response.statusCode, 200, JSON.stringify(response.body));
    assert.equal(match.tournament, "tournament-a");
    assert.equal(match.lastTournamentAssignmentOperationId, newId(6));
    assert.deepEqual(fixture.records.get("tournament-a").assignmentClaims, []);
    assert.deepEqual(fixture.records.get("tournament-b").assignmentClaims, []);
    assert.deepEqual(fixture.calls.filter((call) => call.update?.$push).map((call) => call.id), ["tournament-a", "tournament-b"]);
  } finally {
    fixture.restore();
    Match.findById = originalFindById;
  }
});

test("create retries reuse the deterministic Match ID and reject a changed payload", async () => {
  const fixture = makeFixture([createTournamentId]);
  const originalFindById = Match.findById;
  const originalCreate = Match.create;
  const persisted = new Map();
  let createCount = 0;
  Match.findById = (matchId) => ({
    select() { return this; },
    lean: async () => persisted.get(String(matchId)) || null,
  });
  Match.create = async (data) => {
    createCount += 1;
    const match = { ...data };
    persisted.set(String(match._id), match);
    return match;
  };
  try {
    const operationId = newId(13);
    const first = responseRecorder();
    await matchController.createMatch({ body: {
      teamA: "A", teamB: "B", tournament: createTournamentId, assignmentOperationId: operationId,
    } }, first);
    const retry = responseRecorder();
    await matchController.createMatch({ body: {
      teamA: "A", teamB: "B", tournament: createTournamentId, assignmentOperationId: operationId,
    } }, retry);
    const conflictingRetry = responseRecorder();
    await matchController.createMatch({ body: {
      teamA: "Changed", teamB: "B", tournament: createTournamentId, assignmentOperationId: operationId,
    } }, conflictingRetry);
    assert.equal(first.statusCode, 201, JSON.stringify(first.body));
    assert.equal(retry.statusCode, 201);
    assert.equal(retry.body.match._id, first.body.match._id);
    assert.equal(conflictingRetry.statusCode, 409);
    assert.equal(conflictingRetry.body.code, "ASSIGNMENT_OPERATION_PAYLOAD_CONFLICT");
    assert.equal(createCount, 1);
  } finally {
    fixture.restore();
    Match.findById = originalFindById;
    Match.create = originalCreate;
  }
});

test("confirmed Match validation failure releases only its claims; uncertain failure retains them", async () => {
  const fixture = makeFixture();
  const originalFindById = Match.findById;
  try {
    Match.findById = async () => ({
      _id: "match-1", tournament: "tournament-b", status: "upcoming", __v: 0,
      set(fields) { Object.assign(this, fields); },
      async save() { const error = new Error("validation"); error.name = "ValidationError"; throw error; },
    });
    const confirmedFailure = responseRecorder();
    await matchController.updateMatch({
      params: { id: "match-1" },
      body: { tournament: "tournament-a", assignmentOperationId: newId(7), expectedStateVersion: 0 },
    }, confirmedFailure);
    assert.equal(confirmedFailure.statusCode, 400);
    assert.equal(fixture.records.get("tournament-a").assignmentClaims.length, 0);
    assert.equal(fixture.records.get("tournament-b").assignmentClaims.length, 0);

    Match.findById = async () => ({
      _id: "match-2", tournament: "tournament-b", status: "upcoming", __v: 0,
      set(fields) { Object.assign(this, fields); },
      async save() { throw new Error("connection outcome unknown"); },
    });
    const uncertainFailure = responseRecorder();
    await matchController.updateMatch({
      params: { id: "match-2" },
      body: { tournament: "tournament-a", assignmentOperationId: newId(8), expectedStateVersion: 0 },
    }, uncertainFailure);
    assert.equal(uncertainFailure.statusCode, 202);
    assert.equal(uncertainFailure.body.assignmentCoordination.status, "write-outcome-unknown");
    assert.equal(fixture.records.get("tournament-a").assignmentClaims[0].state, "write-outcome-unknown");
    assert.equal(fixture.records.get("tournament-b").assignmentClaims[0].state, "write-outcome-unknown");
  } finally {
    fixture.restore();
    Match.findById = originalFindById;
  }
});

test("a stale reassignment version cannot acquire claims or overwrite a newer Match", async () => {
  const fixture = makeFixture();
  const originalFindById = Match.findById;
  const match = {
    _id: "match-stale", tournament: "tournament-b", status: "upcoming", __v: 9,
    set(fields) { Object.assign(this, fields); },
    async save() { assert.fail("stale versions must be rejected before save"); },
  };
  Match.findById = async () => match;
  try {
    const response = responseRecorder();
    await matchController.updateMatch({
      params: { id: "match-stale" },
      body: { tournament: "tournament-a", assignmentOperationId: newId(14), expectedStateVersion: 8 },
    }, response);
    assert.equal(response.statusCode, 409);
    assert.equal(response.body.code, "MATCH_VERSION_CONFLICT");
    assert.equal(match.tournament, "tournament-b");
    assert.equal(fixture.calls.length, 0);
  } finally {
    fixture.restore();
    Match.findById = originalFindById;
  }
});

test("an assignment retry is idempotent and cannot replay stale payload fields", async () => {
  const fixture = makeFixture();
  const originalFindById = Match.findById;
  let saves = 0;
  const match = {
    _id: "match-replay", tournament: "tournament-b", status: "upcoming", __v: 0,
    set(fields) { Object.assign(this, fields); },
    async save() { saves += 1; this.__v += 1; return this; },
  };
  Match.findById = async () => match;
  try {
    const originalBody = {
      tournament: "tournament-a",
      matchTitle: "Original payload",
      assignmentOperationId: newId(15),
      expectedStateVersion: 0,
    };
    const first = responseRecorder();
    await matchController.updateMatch({ params: { id: "match-replay" }, body: originalBody }, first);
    assert.equal(first.statusCode, 200);
    assert.equal(saves, 1);

    const retry = responseRecorder();
    await matchController.updateMatch({ params: { id: "match-replay" }, body: originalBody }, retry);
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.match.matchTitle, "Original payload");
    assert.equal(saves, 1);

    const alteredRetry = responseRecorder();
    await matchController.updateMatch({ params: { id: "match-replay" }, body: {
      ...originalBody, matchTitle: "Stale payload must not apply",
    } }, alteredRetry);
    assert.equal(alteredRetry.statusCode, 409);
    assert.equal(alteredRetry.body.code, "ASSIGNMENT_OPERATION_ID_CONFLICT");
    assert.equal(match.matchTitle, "Original payload");
    assert.equal(saves, 1);
  } finally {
    fixture.restore();
    Match.findById = originalFindById;
  }
});

test("deletion is atomically guarded by operation claims and refuses to delete assigned matches", async () => {
  const fixture = makeFixture(["tournament-a"]);
  try {
    const claim = await claims.acquireTournamentAssignmentClaims({
      operationId: newId(9), operationType: "create", matchId: "match-9", destinationTournamentId: "tournament-a",
    });
    const blocked = responseRecorder();
    await tournamentController.deleteTournament({ params: { id: "tournament-a" } }, blocked);
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.body.code, "TOURNAMENT_ASSIGNMENT_IN_PROGRESS");
    await claim.release();

    fixture.setAssignedMatchCount(1);
    const hasMatches = responseRecorder();
    await tournamentController.deleteTournament({ params: { id: "tournament-a" } }, hasMatches);
    assert.equal(hasMatches.statusCode, 409);
    assert.equal(hasMatches.body.code, "TOURNAMENT_HAS_ASSIGNED_MATCHES");
    assert.equal(fixture.records.get("tournament-a").exists, true);
    assert.equal(fixture.records.get("tournament-a").assignmentLifecycle, undefined);

    fixture.setAssignedMatchCount(0);
    const deleted = responseRecorder();
    await tournamentController.deleteTournament({ params: { id: "tournament-a" } }, deleted);
    assert.equal(deleted.statusCode, 200);
    assert.equal(fixture.records.get("tournament-a").exists, false);
    assert.ok(fixture.calls.some((call) => call.delete && call.options.writeConcern.w === "majority"));
  } finally {
    fixture.restore();
  }
});

test("Mongoose schemas expose durable ownership fields and optimistic concurrency", () => {
  assert.equal(Match.schema.options.optimisticConcurrency, true);
  assert.equal(Match.schema.path("creationOperationId").options.select, false);
  assert.equal(Match.schema.path("lastTournamentAssignmentOperationId").options.select, false);
  assert.equal(Tournament.schema.path("assignmentClaims").instance, "Array");
  assert.equal(Tournament.schema.path("assignmentLifecycle").options.select, false);
  const id = new mongoose.Types.ObjectId();
  const query = Tournament.updateOne({ _id: String(id), "assignmentLifecycle.status": { $ne: "deleting" } }, {
    $push: { assignmentClaims: { operationId: newId(10), operationType: "create", acquiredAt: new Date(), ownerInstanceId: "instance", ownerProcessId: 1, state: "acquired" } },
  }, { writeConcern: { w: "majority" } });
  query.cast(Tournament);
  assert.ok(query.getFilter()._id instanceof mongoose.Types.ObjectId);
  assert.deepEqual(query.getOptions().writeConcern, { w: "majority" });

  const lifecycle = Tournament.updateOne({
    _id: id,
    $or: [
      { activeMatchAssignmentClaims: 0 },
      { activeMatchAssignmentClaims: { $exists: false } },
    ],
    "assignmentClaims.0": { $exists: false },
    "assignmentLifecycle.status": { $ne: "deleting" },
  }, {
    $set: { assignmentLifecycle: {
      status: "deleting", operationId: newId(11), acquiredAt: new Date(),
      ownerInstanceId: "instance", ownerProcessId: 1,
    } },
  }, { writeConcern: { w: "majority" } });
  lifecycle.cast(Tournament);
  assert.ok(lifecycle.getFilter()._id instanceof mongoose.Types.ObjectId);
  assert.deepEqual(lifecycle.getFilter()["assignmentLifecycle.status"], { $ne: "deleting" });
  assert.equal(lifecycle.getUpdate().$set.assignmentLifecycle.status, "deleting");
  assert.deepEqual(lifecycle.getOptions().writeConcern, { w: "majority" });

  const deletion = Tournament.deleteOne({
    _id: id,
    "assignmentLifecycle.operationId": newId(11),
    "assignmentClaims.0": { $exists: false },
    $or: [
      { activeMatchAssignmentClaims: 0 },
      { activeMatchAssignmentClaims: { $exists: false } },
    ],
  }, { writeConcern: { w: "majority" } });
  deletion.cast(Tournament);
  assert.ok(deletion.getFilter()._id instanceof mongoose.Types.ObjectId);
  assert.deepEqual(deletion.getFilter()["assignmentLifecycle.operationId"], newId(11));
  assert.deepEqual(deletion.getOptions().writeConcern, { w: "majority" });
});
