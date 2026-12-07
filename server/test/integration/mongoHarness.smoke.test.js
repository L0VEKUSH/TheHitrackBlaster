"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const mongoose = require("mongoose");
const MatchOperationBaseModel = require("../../models/MatchOperation");
const { MEMBERS, REPLICA_SET, openIntegrationRun } = require("../helpers/mongoIntegrationHarness");

test("isolated MongoDB smoke test persists a HiTrack model with majority acknowledgement", async (t) => {
  const run = await openIntegrationRun();
  t.diagnostic(`replica set ${REPLICA_SET}; approved loopback seeds ${MEMBERS.join(", ")}; database ${run.databaseName}`);

  let cleaned = false;
  try {
    const MatchOperation = MatchOperationBaseModel;
    assert.equal(MatchOperation.db, run.connection, "HiTrack model must use the production default Mongoose connection");
    const operationId = randomUUID();
    const record = new MatchOperation({
      _id: operationId,
      operationType: "match-create",
      requestHash: `integration-smoke-${operationId}`,
      matchId: new mongoose.Types.ObjectId(),
      status: "pending",
      claimStatus: "not-required",
    });

    await record.validate();
    run.markWriteAttempted();
    const write = await MatchOperation.collection.insertOne(record.toObject(), {
      writeConcern: { w: "majority", wtimeout: 15000 },
    });
    assert.equal(write.acknowledged, true, "MongoDB must acknowledge the majority write");
    assert.equal(String(write.insertedId), operationId);

    const persisted = await MatchOperation.findById(operationId).select("+requestHash").exec();
    assert.ok(persisted, "the actual Mongoose model must read the persisted row");
    assert.equal(persisted.operationType, "match-create");
    assert.equal(persisted.status, "pending");
    assert.equal(persisted.requestHash, `integration-smoke-${operationId}`);
    assert.equal(String(persisted.matchId), String(record.matchId));
  } finally {
    cleaned = await run.cleanup();
    t.diagnostic(`cleanup dropped only this run's database: ${cleaned}`);
  }

  assert.equal(cleaned, true, "smoke test must clean up its own generated database");
});
