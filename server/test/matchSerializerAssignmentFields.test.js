"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { serializeMatch } = require("../services/matchSerializer");

test("public match serialization omits internal assignment-operation metadata", () => {
  const serialized = serializeMatch({
    _id: "match-1",
    creationOperationId: "create-op",
    creationRequestHash: "payload-hash",
    lastTournamentAssignmentOperationId: "assignment-op",
    lastTournamentAssignmentRequestHash: "update-hash",
    lastTournamentAssignmentSourceId: "tournament-a",
    lastTournamentAssignmentDestinationId: "tournament-b",
  });
  for (const field of [
    "creationOperationId",
    "creationRequestHash",
    "lastTournamentAssignmentOperationId",
    "lastTournamentAssignmentRequestHash",
    "lastTournamentAssignmentSourceId",
    "lastTournamentAssignmentDestinationId",
  ]) assert.equal(Object.hasOwn(serialized, field), false);
});
