"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Match = require("../models/Match");
const { Tournament } = require("../models/other");
const matchController = require("../controllers/matchController");

const id = (n) => new mongoose.Types.ObjectId(String(n).padStart(24, "0"));

const responseRecorder = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test("tournament-filtered match listing shares explicit and unique-legacy ownership rules", async () => {
  const originals = { tournamentFindById: Tournament.findById, tournamentFind: Tournament.find, matchFind: Match.find, matchCountDocuments: Match.countDocuments };
  const tournamentA = id(1);
  const tournamentB = id(2);
  const rows = [
    { _id: id(10), tournament: tournamentA, matchDate: new Date("2025-01-01") },
    { _id: id(11), tournament: tournamentB }, // stale reference in A must not override the explicit B assignment
    { _id: id(12), tournament: null },
    { _id: id(13) }, // uniquely referenced by A
    { _id: id(14) }, // ambiguous references in A and B
    { _id: id(15) }, // duplicate references inside A are still one owner
  ];
  const tournaments = [
    { _id: tournamentA, name: "A", shortName: "TA", matches: [rows[1]._id, rows[3]._id, rows[4]._id, rows[5]._id, rows[5]._id] },
    { _id: tournamentB, name: "B", shortName: "TB", matches: [rows[4]._id] },
  ];
  const lookup = new Map(rows.map((row) => [String(row._id), row]));

  Tournament.findById = () => ({ select() { return this; }, lean: async () => tournaments[0] });
  Tournament.find = (filter) => ({
    select() { return this; },
    lean: async () => tournaments.filter((tournament) => {
      const candidateIds = filter.matches?.$in?.map(String) || [];
      return tournament.matches.some((reference) => candidateIds.includes(String(reference?._id || reference)));
    }),
  });
  Match.find = (filter) => ({
    select() { return this; },
    lean: async () => {
      if (typeof filter.tournament === "string") return rows.filter((row) => String(row.tournament) === filter.tournament);
      const ids = new Set(filter._id.$in.map(String));
      return [...ids].map((matchId) => lookup.get(matchId)).filter((row) => row && !Object.prototype.hasOwnProperty.call(row, "tournament"));
    },
  });
  Match.countDocuments = async () => assert.fail("the filtered path must count after shared ownership resolution");

  try {
    const response = responseRecorder();
    await matchController.getMatches({ query: { tournament: String(tournamentA), limit: "20" } }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.total, 3);
    assert.deepEqual(response.body.matches.map((match) => match._id).sort(), [String(rows[0]._id), String(rows[3]._id), String(rows[5]._id)].sort());
    assert.equal(response.body.matches.some((match) => String(match._id) === String(rows[1]._id)), false);
    assert.equal(response.body.matches.some((match) => String(match._id) === String(rows[2]._id)), false);
    assert.equal(response.body.matches.some((match) => String(match._id) === String(rows[4]._id)), false);
    assert.equal(response.body.matches.filter((match) => String(match._id) === String(rows[5]._id)).length, 1);
    const legacy = response.body.matches.find((match) => String(match._id) === String(rows[3]._id));
    assert.equal(String(legacy.tournament._id), String(tournamentA));
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.find = originals.tournamentFind;
    Match.find = originals.matchFind;
    Match.countDocuments = originals.matchCountDocuments;
  }
});

test("filtered match listing rejects invalid tournament IDs", async () => {
  const response = responseRecorder();
  await matchController.getMatches({ query: { tournament: "invalid-id" } }, response);
  assert.equal(response.statusCode, 400);
});
