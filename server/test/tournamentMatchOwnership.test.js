"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Match = require("../models/Match");
const { Tournament } = require("../models/other");
const { buildLegacyOwnerIndex, resolveTournamentOwnership } = require("../utils/tournamentMatchOwnership");

test("a missing tournament field may use one unique legacy reference", () => {
  const owners = buildLegacyOwnerIndex([{ _id: "tournament-a", matches: ["match-1"] }]);
  assert.deepEqual(resolveTournamentOwnership({ _id: "match-1" }, "tournament-a", owners), {
    kind: "legacy",
    tournamentId: "tournament-a",
  });
});

test("multiple legacy tournament references are explicitly ambiguous and unowned", () => {
  const owners = buildLegacyOwnerIndex([
    { _id: "tournament-a", matches: ["match-1"] },
    { _id: "tournament-b", matches: ["match-1"] },
  ]);
  assert.deepEqual(resolveTournamentOwnership({ _id: "match-1" }, "tournament-a", owners), {
    kind: "ambiguous",
    tournamentIds: ["tournament-a", "tournament-b"],
  });
  assert.deepEqual(resolveTournamentOwnership({ _id: "match-1" }, "tournament-b", owners), {
    kind: "ambiguous",
    tournamentIds: ["tournament-a", "tournament-b"],
  });
});

test("duplicate references in one tournament are deduplicated before legacy ownership is resolved", () => {
  const owners = buildLegacyOwnerIndex([{ _id: "tournament-a", matches: ["match-1", "match-1"] }]);
  assert.equal(owners.get("match-1").size, 1);
  assert.equal(resolveTournamentOwnership({ _id: "match-1" }, "tournament-a", owners).kind, "legacy");
});

test("explicit null remains distinct from a missing tournament field", () => {
  const owners = buildLegacyOwnerIndex([{ _id: "tournament-a", matches: ["match-1"] }]);
  assert.deepEqual(resolveTournamentOwnership({ _id: "match-1", tournament: null }, "tournament-a", owners), {
    kind: "unowned",
  });
  assert.equal(resolveTournamentOwnership({ _id: "match-1" }, "tournament-a", owners).kind, "legacy");
});

test("explicit assignment is authoritative over stale arrays", () => {
  const owners = buildLegacyOwnerIndex([
    { _id: "tournament-old", matches: ["match-1"] },
    { _id: "tournament-current", matches: [] },
  ]);
  const match = { _id: "match-1", tournament: "tournament-current" };
  assert.deepEqual(resolveTournamentOwnership(match, "tournament-current", owners), {
    kind: "assigned",
    tournamentId: "tournament-current",
  });
  assert.deepEqual(resolveTournamentOwnership(match, "tournament-old", owners), { kind: "unowned" });
});

test("Mongoose schemas preserve absent versus explicit null and cast ownership query filters", () => {
  const id = new mongoose.Types.ObjectId();
  const tournamentId = new mongoose.Types.ObjectId();
  assert.equal(Match.schema.path("tournament").defaultValue, undefined);
  assert.equal(Tournament.schema.path("activeMatchAssignmentClaims").instance, "Number");
  assert.equal(Tournament.schema.path("activeMatchAssignmentClaims").options.select, false);
  assert.equal(Tournament.schema.path("assignmentClaims").instance, "Array");
  assert.equal(Tournament.schema.path("assignmentLifecycle").options.select, false);

  const matchQuery = Match.find({
    status: "completed",
    _id: { $in: [String(id)] },
    tournament: { $exists: false },
  });
  matchQuery.cast(Match);
  const castMatchFilter = matchQuery.getFilter();
  assert.ok(castMatchFilter._id.$in[0] instanceof mongoose.Types.ObjectId);
  assert.deepEqual(castMatchFilter.tournament, { $exists: false });

  const deletionQuery = Tournament.findOneAndDelete({
    _id: String(tournamentId),
    $or: [
      { activeMatchAssignmentClaims: 0 },
      { activeMatchAssignmentClaims: { $exists: false } },
    ],
  }, { writeConcern: { w: "majority" } });
  deletionQuery.cast(Tournament);
  const castDeletionFilter = deletionQuery.getFilter();
  assert.ok(castDeletionFilter._id instanceof mongoose.Types.ObjectId);
  assert.deepEqual(castDeletionFilter.$or, [
    { activeMatchAssignmentClaims: 0 },
    { activeMatchAssignmentClaims: { $exists: false } },
  ]);
  assert.deepEqual(deletionQuery.getOptions().writeConcern, { w: "majority" });

  const claimQuery = Tournament.updateOne(
    {
      _id: String(tournamentId),
      "assignmentClaims.operationId": { $ne: "11111111-1111-4111-8111-111111111111" },
      "assignmentLifecycle.status": { $ne: "deleting" },
      $or: [
        { activeMatchAssignmentClaims: 0 },
        { activeMatchAssignmentClaims: { $exists: false } },
      ],
    },
    { $push: { assignmentClaims: {
      operationId: "11111111-1111-4111-8111-111111111111",
      operationType: "reassign",
      matchId: id,
      sourceTournamentId: tournamentId,
      destinationTournamentId: new mongoose.Types.ObjectId(),
      acquiredAt: new Date(),
      ownerInstanceId: "instance-1",
      ownerProcessId: 10,
      state: "acquired",
    } } },
    { writeConcern: { w: "majority" } },
  );
  claimQuery.cast(Tournament);
  const castClaimFilter = claimQuery.getFilter();
  assert.ok(castClaimFilter._id instanceof mongoose.Types.ObjectId);
  assert.deepEqual(castClaimFilter["assignmentClaims.operationId"], { $ne: "11111111-1111-4111-8111-111111111111" });
  assert.deepEqual(castClaimFilter["assignmentLifecycle.status"], { $ne: "deleting" });
  assert.ok(castClaimFilter.$or.length >= 2);
  assert.ok(castClaimFilter.$or.some((clause) => clause.activeMatchAssignmentClaims === 0));
  assert.ok(castClaimFilter.$or.some((clause) => clause.activeMatchAssignmentClaims?.$exists === false));
  assert.deepEqual(claimQuery.getOptions().writeConcern, { w: "majority" });
  assert.ok(claimQuery.getUpdate().$push.assignmentClaims.matchId instanceof mongoose.Types.ObjectId);
  assert.ok(claimQuery.getUpdate().$push.assignmentClaims.destinationTournamentId instanceof mongoose.Types.ObjectId);
});
