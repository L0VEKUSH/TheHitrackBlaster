"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Match = require("../models/Match");
const ledger = require("../utils/matchOperationLedger");
const createMatch = require("../controllers/matchCreateController");
const { installInMemoryMatchOperationLedger } = require("./helpers/inMemoryMatchOperationLedger");

const tournamentId = "abcdefabcdefabcdefabcdef";

test("Mongoose-equivalent numeric and ObjectId spellings have the same create hash", async () => {
  const lower = await ledger.prepareMatchCreatePayload({
    teamA: "A", teamB: "B", tournament: tournamentId, overs: "20",
    status: "upcoming", phase: "upcoming",
  }, ledger.MATCH_CREATE_HASH_FIELDS);
  const upper = await ledger.prepareMatchCreatePayload({
    teamA: "A", teamB: "B", tournament: tournamentId.toUpperCase(), overs: 20,
    status: "upcoming", phase: "upcoming",
  }, ledger.MATCH_CREATE_HASH_FIELDS);

  assert.equal(lower.data.overs, 20);
  assert.equal(String(lower.data.tournament), String(upper.data.tournament));
  assert.equal(lower.requestHash, upper.requestHash);
  assert.notEqual(lower.requestHash, ledger.canonicalMatchCreateRequestHash(lower.data));
});

test("schema defaults are included consistently and meaningful values still change the hash", async () => {
  const omitted = await ledger.prepareMatchCreatePayload({
    teamA: "A", teamB: "B", status: "upcoming", phase: "upcoming",
  }, ledger.MATCH_CREATE_HASH_FIELDS);
  const explicit = await ledger.prepareMatchCreatePayload({
    teamA: "A", teamB: "B", format: "T20", overs: 20, videoUrl: "", isFeatured: false,
    squadA: [], squadB: [], status: "upcoming", phase: "upcoming",
  }, ledger.MATCH_CREATE_HASH_FIELDS);
  const changed = await ledger.prepareMatchCreatePayload({
    teamA: "Changed", teamB: "B", status: "upcoming", phase: "upcoming",
  }, ledger.MATCH_CREATE_HASH_FIELDS);

  assert.equal(omitted.requestHash, explicit.requestHash);
  assert.notEqual(omitted.requestHash, changed.requestHash);
});

test("canonical preparation does not mutate the request object", async () => {
  const input = Object.freeze({
    teamA: "A", teamB: "B", squadA: Object.freeze(["One", "Two"]),
    overs: "20", status: "upcoming", phase: "upcoming",
  });
  const before = JSON.stringify(input);
  await ledger.prepareMatchCreatePayload(input, ledger.MATCH_CREATE_HASH_FIELDS);
  assert.equal(JSON.stringify(input), before);
});

test("invalid create input is rejected before the operation ledger is reserved", async () => {
  const operationFixture = installInMemoryMatchOperationLedger();
  const originalFindById = Match.findById;
  const originalCreate = Match.create;
  let createCalls = 0;
  Match.findById = () => ({ select() { return this; }, lean: async () => null });
  Match.create = async () => { createCalls += 1; };
  try {
    const response = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    const operationId = "33333333-3333-4333-8333-333333333333";
    await createMatch({ body: { teamA: "A", teamB: "A", assignmentOperationId: operationId } }, response);
    assert.equal(response.statusCode, 400);
    assert.equal(createCalls, 0);
    assert.equal(operationFixture.records.size, 0);
  } finally {
    operationFixture.restore();
    Match.findById = originalFindById;
    Match.create = originalCreate;
  }
});
