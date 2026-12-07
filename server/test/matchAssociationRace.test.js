"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Match = require("../models/Match");
const { Tournament } = require("../models/other");
const matchController = require("../controllers/matchController");
const { installInMemoryMatchOperationLedger } = require("./helpers/inMemoryMatchOperationLedger");
installInMemoryMatchOperationLedger();
// This file models Match save/delete version conflicts; durable tournament
// claims have dedicated atomic-operation tests.
const assignmentClaims = require("../utils/tournamentAssignmentClaims");
assignmentClaims.acquireTournamentAssignmentClaims = async (operation) => ({
  operation,
  markState: async () => {},
  release: async () => {},
});
assignmentClaims.findAssignmentOperationClaims = async () => [];

const responseRecorder = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const originals = {
  tournamentFindById: Tournament.findById,
  tournamentFind: Tournament.find,
  tournamentUpdateMany: Tournament.updateMany,
  tournamentFindByIdAndUpdate: Tournament.findByIdAndUpdate,
  matchFindById: Match.findById,
  matchFindByIdAndDelete: Match.findByIdAndDelete,
  rebuildPointsTable: matchController.rebuildPointsTable,
};

test("Match schema enables optimistic concurrency for document saves", () => {
  assert.equal(Match.schema.options.optimisticConcurrency, true);
});

const restore = () => {
  Tournament.findById = originals.tournamentFindById;
  Tournament.find = originals.tournamentFind;
  Tournament.updateMany = originals.tournamentUpdateMany;
  Tournament.findByIdAndUpdate = originals.tournamentFindByIdAndUpdate;
  Match.findById = originals.matchFindById;
  Match.findByIdAndDelete = originals.matchFindByIdAndDelete;
  matchController.rebuildPointsTable = originals.rebuildPointsTable;
};

const installReferenceIndex = () => {
  const associations = new Map([
    ["old-tournament", new Set(["match-id"])],
    ["new-tournament", new Set()],
  ]);
  Tournament.find = (filter) => ({
    select() { return this; },
    sort() { return this; },
    async lean() {
      return [...associations]
        .filter(([, matchIds]) => matchIds.has(String(filter.matches)))
        .map(([id]) => ({ _id: id }));
    },
  });
  Tournament.updateMany = async (filter) => {
    for (const matchIds of associations.values()) matchIds.delete(String(filter.matches));
    return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
  };
  return associations;
};

test("mocked race: deletion wins between destination validation and reassignment save", async () => {
  const associations = installReferenceIndex();
  let persisted = { _id: "match-id", tournament: "old-tournament", status: "upcoming", __v: 0 };
  let deleted = false;
  let signalSaveStarted;
  let releaseSave;
  const saveStarted = new Promise((resolve) => { signalSaveStarted = resolve; });
  const saveGate = new Promise((resolve) => { releaseSave = resolve; });
  let arrayAssociationWrites = 0;
  Tournament.findById = (id) => ({ select() { return this; }, lean: async () => ({ _id: id }) });
  Tournament.findByIdAndUpdate = async () => { arrayAssociationWrites += 1; };
  Match.findById = async () => {
    const snapshot = { ...persisted };
    return {
      ...snapshot,
      set(fields) { Object.assign(this, fields); },
      async save() {
        signalSaveStarted();
        await saveGate;
        if (deleted || this.__v !== persisted.__v) {
          const error = new Error("mocked stale Match save");
          error.name = "VersionError";
          throw error;
        }
        persisted = { ...persisted, tournament: this.tournament, __v: this.__v + 1 };
        this.__v = persisted.__v;
        return this;
      },
    };
  };
  Match.findByIdAndDelete = async () => {
    if (deleted) return null;
    deleted = true;
    return { ...persisted };
  };
  matchController.rebuildPointsTable = async () => [];

  try {
    const reassignment = responseRecorder();
    const updatePromise = matchController.updateMatch({
      params: { id: "match-id" },
      body: { tournament: "new-tournament", assignmentOperationId: "11111111-1111-4111-8111-111111111111", expectedStateVersion: 0 },
    }, reassignment);
    await saveStarted;

    const deletion = responseRecorder();
    await matchController.deleteMatch({ params: { id: "match-id" } }, deletion);
    releaseSave();
    await updatePromise;

    assert.equal(deletion.statusCode, 200);
    assert.equal(deletion.body.deleted, true);
    assert.equal(reassignment.statusCode, 409);
    assert.equal(deleted, true);
    assert.equal(arrayAssociationWrites, 0);
    assert.deepEqual([...associations.get("old-tournament")], []);
    assert.deepEqual([...associations.get("new-tournament")], []);
  } finally {
    restore();
  }
});

test("mocked race: reassignment saves first, then deletion removes its current and stale references", async () => {
  const associations = installReferenceIndex();
  let persisted = { _id: "match-id", tournament: "old-tournament", status: "upcoming", __v: 0 };
  let deleted = false;
  let arrayAssociationWrites = 0;
  Tournament.findById = (id) => ({ select() { return this; }, lean: async () => ({ _id: id }) });
  Tournament.findByIdAndUpdate = async () => { arrayAssociationWrites += 1; };
  Match.findById = async () => ({
    ...persisted,
    set(fields) { Object.assign(this, fields); },
    async save() {
      persisted = { ...persisted, tournament: this.tournament, __v: this.__v + 1 };
      this.__v = persisted.__v;
      return this;
    },
  });
  Match.findByIdAndDelete = async () => {
    if (deleted) return null;
    deleted = true;
    return { ...persisted };
  };
  matchController.rebuildPointsTable = async () => [];

  try {
    const reassignment = responseRecorder();
    await matchController.updateMatch({
      params: { id: "match-id" },
      body: { tournament: "new-tournament", assignmentOperationId: "22222222-2222-4222-8222-222222222222", expectedStateVersion: 0 },
    }, reassignment);
    assert.equal(reassignment.statusCode, 200);
    assert.equal(persisted.tournament, "new-tournament");

    const deletion = responseRecorder();
    await matchController.deleteMatch({ params: { id: "match-id" } }, deletion);
    assert.equal(deletion.statusCode, 200);
    assert.deepEqual(deletion.body.affectedTournamentIds.sort(), ["new-tournament", "old-tournament"]);
    assert.deepEqual([...associations.get("old-tournament")], []);
    assert.deepEqual([...associations.get("new-tournament")], []);
    assert.equal(arrayAssociationWrites, 0);
  } finally {
    restore();
  }
});
