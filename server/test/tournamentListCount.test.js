"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Match = require("../models/Match");
const { Tournament } = require("../models/other");
const tournamentController = require("../controllers/tournamentController");

const responseRecorder = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test("tournament list counts current assignments and only missing-field legacy references", async () => {
  const originalTournamentFind = Tournament.find;
  const originalMatchFind = Match.find;
  const idA = new mongoose.Types.ObjectId();
  const idB = new mongoose.Types.ObjectId();
  const legacyShared = new mongoose.Types.ObjectId();
  const staleA = new mongoose.Types.ObjectId();
  const legacyB = new mongoose.Types.ObjectId();
  const explicitNull = new mongoose.Types.ObjectId();
  const tournaments = [
    { _id: idA, matches: [legacyShared, legacyShared, staleA, explicitNull] },
    { _id: idB, matches: [legacyShared, legacyB] },
  ];
  const matches = [
    { _id: new mongoose.Types.ObjectId(), tournament: idA },
    { _id: new mongoose.Types.ObjectId(), tournament: idB },
    { _id: staleA, tournament: idB },
    { _id: legacyShared },
    { _id: legacyB },
    { _id: explicitNull, tournament: null },
  ];
  let matchFilter;
  Tournament.find = (filter) => ({
    sort(sort) {
      assert.deepEqual(filter, {});
      assert.deepEqual(sort, { startDate: -1 });
      return this;
    },
    lean: async () => tournaments,
  });
  Match.find = (filter) => {
    matchFilter = filter;
    return {
      select(selection) { assert.equal(selection, "_id tournament"); return this; },
      lean: async () => matches,
    };
  };

  try {
    const response = responseRecorder();
    await tournamentController.getTournaments({ query: {} }, response);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.tournaments.map(({ matchCount }) => matchCount), [1, 3]);
    assert.deepEqual(response.body.tournaments.map(({ ambiguousLegacyMatchIds }) => ambiguousLegacyMatchIds), [
      [String(legacyShared)],
      [String(legacyShared)],
    ]);
    assert.deepEqual(matchFilter.$or[0], { tournament: { $in: [idA, idB] } });
    assert.deepEqual(matchFilter.$or[1].tournament, { $exists: false });
    assert.deepEqual(matchFilter.$or[1]._id.$in.map(String), [String(legacyShared), String(staleA), String(explicitNull), String(legacyB)]);
    const actualQuery = originalMatchFind.call(Match, matchFilter);
    actualQuery.cast(Match);
    const legacyClause = actualQuery.getFilter().$or[1];
    assert.deepEqual(legacyClause.tournament, { $exists: false });
    assert.ok(legacyClause._id.$in.every((id) => id instanceof mongoose.Types.ObjectId));
  } finally {
    Tournament.find = originalTournamentFind;
    Match.find = originalMatchFind;
  }
});

test("filtered tournament counts still detect ambiguous references in hidden tournaments", async () => {
  const originalTournamentFind = Tournament.find;
  const originalMatchFind = Match.find;
  const visibleId = new mongoose.Types.ObjectId();
  const inactiveId = new mongoose.Types.ObjectId();
  const ambiguousMatchId = new mongoose.Types.ObjectId();
  const visible = { _id: visibleId, matches: [ambiguousMatchId] };
  const all = [visible, { _id: inactiveId, matches: [ambiguousMatchId] }];
  Tournament.find = (filter) => {
    if (Object.keys(filter).length) {
      assert.deepEqual(filter, { isActive: true });
      return { sort() { return this; }, lean: async () => [visible] };
    }
    return { select() { return this; }, lean: async () => all };
  };
  Match.find = () => ({
    select() { return this; },
    lean: async () => [{ _id: ambiguousMatchId }],
  });
  try {
    const response = responseRecorder();
    await tournamentController.getTournaments({ query: { active: "true" } }, response);
    assert.equal(response.body.tournaments[0].matchCount, 0);
    assert.deepEqual(response.body.tournaments[0].ambiguousLegacyMatchIds, [String(ambiguousMatchId)]);
  } finally {
    Tournament.find = originalTournamentFind;
    Match.find = originalMatchFind;
  }
});
