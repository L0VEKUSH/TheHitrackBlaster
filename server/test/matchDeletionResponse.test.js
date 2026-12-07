const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Match = require("../models/Match");
const { Tournament } = require("../models/other");
const matchController = require("../controllers/matchController");
const playerController = require("../controllers/playerController");

const responseRecorder = () => ({
  statusCode: 200,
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

const originals = () => ({
  matchFindByIdAndDelete: Match.findByIdAndDelete,
  matchFindById: Match.findById,
  tournamentFind: Tournament.find,
  tournamentUpdateMany: Tournament.updateMany,
  rebuildPointsTable: matchController.rebuildPointsTable,
  rebuildLeaderboards: matchController.rebuildPlayerLeaderboards,
  rebuildPlayerStats: playerController.rebuildAllPlayerStats,
  consoleError: console.error,
});

const restore = (saved) => {
  Match.findByIdAndDelete = saved.matchFindByIdAndDelete;
  Match.findById = saved.matchFindById;
  Tournament.find = saved.tournamentFind;
  Tournament.updateMany = saved.tournamentUpdateMany;
  matchController.rebuildPointsTable = saved.rebuildPointsTable;
  matchController.rebuildPlayerLeaderboards = saved.rebuildLeaderboards;
  playerController.rebuildAllPlayerStats = saved.rebuildPlayerStats;
  console.error = saved.consoleError;
};

const installReferenceStore = (initialDocs, options = {}) => {
  const docs = initialDocs.map((doc) => ({
    _id: String(doc._id),
    matches: [...doc.matches].map(String),
  }));
  let findCalls = 0;
  let updateCalls = 0;
  const filters = [];
  const updates = [];

  Tournament.find = (filter) => {
    filters.push(filter);
    const call = ++findCalls;
    const query = {
      select(selection) {
        assert.equal(selection, "_id");
        return this;
      },
      sort(sort) {
        assert.deepEqual(sort, { _id: 1 });
        return this;
      },
      async lean() {
        if (options.failDiscovery && call === 1) throw new Error("discovery failed");
        if (options.failVerification && call > 1) throw new Error("verification failed");
        return docs
          .filter((doc) => doc.matches.includes(String(filter.matches)))
          .sort((a, b) => a._id.localeCompare(b._id))
          .map(({ _id }) => ({ _id }));
      },
    };
    return query;
  };

  Tournament.updateMany = async (filter, update) => {
    updateCalls += 1;
    updates.push({ filter, update });
    if (options.failCleanup) throw new Error("cleanup failed");
    for (const doc of docs) {
      doc.matches = doc.matches.filter((id) => id !== String(filter.matches));
    }
    return { acknowledged: true, matchedCount: initialDocs.length, modifiedCount: 1 };
  };

  return {
    docs,
    filters,
    updates,
    get updateCalls() { return updateCalls; },
  };
};

const runDelete = async ({
  match,
  referenceDocs = [],
  referenceOptions = {},
  failStandingsFor = [],
  leaderboardPublication = { status: "published" },
  failPlayerStats = false,
  playerStatsReturnsFalse = false,
} = {}) => {
  const saved = originals();
  const store = installReferenceStore(referenceDocs, referenceOptions);
  const rebuiltStandings = [];
  const rebuiltLeaderboards = [];
  let deleted = false;
  Match.findById = () => ({
    select() { return this; },
    lean: async () => deleted ? null : match,
    then(resolve, reject) { return Promise.resolve(deleted ? null : match).then(resolve, reject); },
  });
  Match.findByIdAndDelete = async () => { deleted = true; return match; };
  matchController.rebuildPointsTable = async (tournamentId) => {
    rebuiltStandings.push(String(tournamentId));
    if (failStandingsFor.includes(String(tournamentId))) throw new Error("standings failed");
  };
  matchController.rebuildPlayerLeaderboards = async (tournamentId) => {
    rebuiltLeaderboards.push(String(tournamentId));
    return { publication: leaderboardPublication };
  };
  playerController.rebuildAllPlayerStats = async () => {
    if (failPlayerStats) throw new Error("player stats failed");
    if (playerStatsReturnsFalse) return false;
    return true;
  };
  console.error = () => {};

  try {
    const response = responseRecorder();
    await matchController.deleteMatch({ params: { id: String(match?._id || "match-1") } }, response);
    return { response, store, rebuiltStandings, rebuiltLeaderboards };
  } finally {
    restore(saved);
  }
};

test("Mongoose Tournament.matches schema casts reference filters and $pull updates as ObjectIds", () => {
  const matchId = new mongoose.Types.ObjectId();
  assert.equal(Tournament.schema.path("matches").caster.instance, "ObjectId");

  const findQuery = Tournament.find({ matches: String(matchId) });
  findQuery.cast(Tournament);
  assert.ok(findQuery.getFilter().matches instanceof mongoose.Types.ObjectId);
  assert.equal(String(findQuery.getFilter().matches), String(matchId));

  const updateQuery = Tournament.updateMany(
    { matches: String(matchId) },
    { $pull: { matches: String(matchId) } },
  );
  updateQuery.cast(Tournament);
  const castUpdate = updateQuery._castUpdate(updateQuery.getUpdate());
  assert.ok(castUpdate.$pull.matches instanceof mongoose.Types.ObjectId);
  assert.equal(String(castUpdate.$pull.matches), String(matchId));
});

test("deleteMatch cleans current and stale old-tournament references and rebuilds every affected projection", async () => {
  const { response, store, rebuiltStandings, rebuiltLeaderboards } = await runDelete({
    match: { _id: "match-1", status: "completed", tournament: "tournament-current" },
    referenceDocs: [
      { _id: "tournament-old-b", matches: ["match-1", "match-1"] },
      { _id: "tournament-current", matches: ["match-1"] },
      { _id: "tournament-old-a", matches: ["match-1"] },
    ],
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.deleted, true);
  assert.deepEqual(response.body.affectedTournamentIds, [
    "tournament-current", "tournament-old-a", "tournament-old-b",
  ]);
  assert.deepEqual(response.body.remainingTournamentIds, []);
  assert.equal(response.body.associationStatus, "cleaned");
  assert.deepEqual(rebuiltStandings.sort(), ["tournament-current", "tournament-old-a", "tournament-old-b"]);
  assert.deepEqual(rebuiltLeaderboards.sort(), ["tournament-current", "tournament-old-a", "tournament-old-b"]);
  assert.equal(response.body.playerStatistics.status, "rebuilt");
  assert.ok(store.docs.every((doc) => !doc.matches.includes("match-1")));
  assert.deepEqual(store.updates[0], {
    filter: { matches: "match-1" },
    update: { $pull: { matches: "match-1" } },
  });
});

test("a null current tournament still discovers and cleans stale array references", async () => {
  const { response, store, rebuiltStandings } = await runDelete({
    match: { _id: "match-2", status: "scheduled", tournament: null },
    referenceDocs: [{ _id: "old-tournament", matches: ["match-2"] }],
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.affectedTournamentIds, ["old-tournament"]);
  assert.deepEqual(rebuiltStandings, ["old-tournament"]);
  assert.equal(response.body.playerStatistics.status, "not-affected");
  assert.ok(store.docs[0].matches.length === 0);
});

test("a missing current tournament field still cleans stale references", async () => {
  const { response, store } = await runDelete({
    match: { _id: "match-3", status: "scheduled" },
    referenceDocs: [{ _id: "legacy-tournament", matches: ["match-3"] }],
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.affectedTournamentIds, ["legacy-tournament"]);
  assert.equal(response.body.associationStatus, "cleaned");
  assert.deepEqual(store.docs[0].matches, []);
});

test("a match with no tournament references reports not affected and cleans nothing", async () => {
  const { response, store, rebuiltStandings } = await runDelete({
    match: { _id: "match-4", status: "scheduled", tournament: null },
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.affectedTournamentIds, []);
  assert.equal(response.body.associationStatus, "not-affected");
  assert.deepEqual(rebuiltStandings, []);
  assert.equal(store.updateCalls, 1);
});

test("cleanup failure reports pending association work and verifies remaining affected IDs", async () => {
  const { response } = await runDelete({
    match: { _id: "match-5", status: "scheduled", tournament: "current" },
    referenceDocs: [
      { _id: "current", matches: ["match-5"] },
      { _id: "stale-old", matches: ["match-5"] },
    ],
    referenceOptions: { failCleanup: true },
  });

  assert.equal(response.statusCode, 202);
  assert.equal(response.body.deleted, true);
  assert.equal(response.body.associationStatus, "pending");
  assert.deepEqual(response.body.affectedTournamentIds, ["current", "stale-old"]);
  assert.deepEqual(response.body.remainingTournamentIds, ["current", "stale-old"]);
});

test("reference discovery failure stays pending even when the broad cleanup and verification succeed", async () => {
  const { response } = await runDelete({
    match: { _id: "match-6", status: "scheduled", tournament: "current" },
    referenceDocs: [
      { _id: "current", matches: ["match-6"] },
      { _id: "old", matches: ["match-6"] },
    ],
    referenceOptions: { failDiscovery: true },
  });

  assert.equal(response.statusCode, 202);
  assert.equal(response.body.associationStatus, "pending");
  assert.deepEqual(response.body.affectedTournamentIds, ["current"]);
  assert.equal(response.body.affectedTournamentIdsComplete, false);
  assert.deepEqual(response.body.remainingTournamentIds, []);
});

test("verification failure cannot report association cleanup as complete", async () => {
  const { response } = await runDelete({
    match: { _id: "match-7", status: "scheduled", tournament: "current" },
    referenceDocs: [{ _id: "current", matches: ["match-7"] }],
    referenceOptions: { failVerification: true },
  });

  assert.equal(response.statusCode, 202);
  assert.equal(response.body.associationStatus, "pending");
});

test("an unacknowledged cleanup result is not reported as complete", async () => {
  const saved = originals();
  installReferenceStore([
    { _id: "current", matches: ["match-7b"] },
  ]);
  Match.findByIdAndDelete = async () => ({ _id: "match-7b", status: "scheduled", tournament: "current" });
  Match.findById = () => ({ select() { return this; }, then(resolve, reject) { return Promise.resolve({ _id: "match-7b", status: "scheduled", tournament: "current" }).then(resolve, reject); } });
  Tournament.updateMany = async () => ({ acknowledged: false });
  matchController.rebuildPointsTable = async () => {};
  console.error = () => {};

  try {
    const response = responseRecorder();
    await matchController.deleteMatch({ params: { id: "match-7b" } }, response);
    assert.equal(response.statusCode, 202);
    assert.equal(response.body.deleted, true);
    assert.equal(response.body.associationStatus, "pending");
    assert.deepEqual(response.body.remainingTournamentIds, ["current"]);
  } finally {
    restore(saved);
  }
});

test("successful player-stat rebuild is represented in the complete deletion response", async () => {
  const { response } = await runDelete({
    match: { _id: "match-8", status: "completed", tournament: null },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.deleted, true);
  assert.equal(response.body.matchId, "match-8");
  assert.equal(response.body.playerStatistics.status, "rebuilt");
});

test("player-stat rebuild failure preserves deletion and returns HTTP 202 with pending status", async () => {
  const { response } = await runDelete({
    match: { _id: "match-9", status: "completed", tournament: null },
    failPlayerStats: true,
  });

  assert.equal(response.statusCode, 202);
  assert.equal(response.body.success, true);
  assert.equal(response.body.deleted, true);
  assert.equal(response.body.matchId, "match-9");
  assert.deepEqual(response.body.playerStatistics, { status: "pending", reason: "rebuild-failed" });
});

test("a false result from the player-stat rebuild is also reported as pending", async () => {
  const { response } = await runDelete({
    match: { _id: "match-9b", status: "completed", tournament: null },
    playerStatsReturnsFalse: true,
  });

  assert.equal(response.statusCode, 202);
  assert.equal(response.body.deleted, true);
  assert.equal(response.body.playerStatistics.status, "pending");
});

test("association cleanup and player-stat rebuild failures are reported independently", async () => {
  const { response } = await runDelete({
    match: { _id: "match-10", status: "completed", tournament: "current" },
    referenceDocs: [{ _id: "current", matches: ["match-10"] }],
    referenceOptions: { failCleanup: true },
    failPlayerStats: true,
  });

  assert.equal(response.statusCode, 202);
  assert.equal(response.body.deleted, true);
  assert.equal(response.body.associationStatus, "pending");
  assert.equal(response.body.playerStatistics.status, "pending");
  assert.deepEqual(response.body.remainingTournamentIds, ["current"]);
});

test("standings and leaderboard failures are reported alongside successful deletion", async () => {
  const { response } = await runDelete({
    match: { _id: "match-11", status: "completed", tournament: "current" },
    referenceDocs: [{ _id: "current", matches: ["match-11"] }],
    failStandingsFor: ["current"],
    leaderboardPublication: { status: "skipped", reason: "invalid-source-markers" },
  });

  assert.equal(response.statusCode, 202);
  assert.equal(response.body.deleted, true);
  assert.equal(response.body.standings.status, "stale");
  assert.equal(response.body.leaderboards.status, "pending");
  assert.equal(response.body.leaderboards.publication.status, "skipped");
  assert.equal(response.body.playerStatistics.status, "rebuilt");
});

test("a second delete after confirmed deletion returns not-found without touching references again", async () => {
  const saved = originals();
  let deleteCalls = 0;
  let cleanupCalls = 0;
  Match.findById = () => ({
    select() { return this; },
    then(resolve, reject) { return Promise.resolve(deleteCalls === 0 ? { _id: "match-12", status: "scheduled", tournament: null } : null).then(resolve, reject); },
  });
  Match.findByIdAndDelete = async () => {
    deleteCalls += 1;
    return { _id: "match-12", status: "scheduled", tournament: null };
  };
  const referenceDocs = [{ _id: "unrelated-tournament", matches: ["unrelated-match"] }];
  Tournament.find = (filter) => ({
    select() { return this; },
    sort() { return this; },
    async lean() {
      return referenceDocs
        .filter((doc) => doc.matches.includes(String(filter.matches)))
        .map(({ _id }) => ({ _id }));
    },
  });
  Tournament.updateMany = async () => {
    cleanupCalls += 1;
    return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
  };
  matchController.rebuildPointsTable = async () => {};
  console.error = () => {};

  try {
    const first = responseRecorder();
    await matchController.deleteMatch({ params: { id: "match-12" } }, first);
    const second = responseRecorder();
    await matchController.deleteMatch({ params: { id: "match-12" } }, second);

    assert.equal(first.statusCode, 200);
    assert.equal(first.body.deleted, true);
    assert.equal(second.statusCode, 404);
    assert.equal(second.body.deleted, false);
    assert.equal(second.body.code, "MATCH_NOT_FOUND");
    assert.equal(cleanupCalls, 1);
    assert.deepEqual(referenceDocs, [{ _id: "unrelated-tournament", matches: ["unrelated-match"] }]);
  } finally {
    restore(saved);
  }
});

test("an uncertain delete error stays pending and is not followed by cleanup", async () => {
  const saved = originals();
  let cleanupCalls = 0;
  Match.findById = () => ({
    select() { return this; },
    lean: async () => ({ _id: "match-before-delete" }),
    then(resolve, reject) { return Promise.resolve({ _id: "match-before-delete", status: "scheduled", tournament: null }).then(resolve, reject); },
  });
  Match.findByIdAndDelete = async () => { throw new Error("database unavailable"); };
  Tournament.updateMany = async () => { cleanupCalls += 1; return { acknowledged: true }; };
  console.error = () => {};

  try {
    const response = responseRecorder();
    await matchController.deleteMatch({ params: { id: "match-before-delete" } }, response);
    assert.equal(response.statusCode, 202);
    assert.equal(response.body.success, false);
    assert.equal(response.body.deleted, null);
    assert.equal(cleanupCalls, 0);
  } finally {
    restore(saved);
  }
});

test("GET-by-ID uses the explicit machine-readable not-found response code", async () => {
  const saved = originals();
  const id = new mongoose.Types.ObjectId().toString();
  Match.findById = () => ({ populate: async () => null });

  try {
    const response = responseRecorder();
    await matchController.getMatch({ params: { id } }, response);
    assert.equal(response.statusCode, 404);
    assert.equal(response.body.success, false);
    assert.equal(response.body.code, "MATCH_NOT_FOUND");
  } finally {
    restore(saved);
  }
});

test("a missing match returns HTTP 404 with deleted false and the endpoint code", async () => {
  const saved = originals();
  Match.findById = () => ({ select() { return this; }, then(resolve, reject) { return Promise.resolve(null).then(resolve, reject); } });
  Match.findByIdAndDelete = async () => null;
  try {
    const response = responseRecorder();
    await matchController.deleteMatch({ params: { id: "missing-match" } }, response);
    assert.equal(response.statusCode, 404);
    assert.equal(response.body.success, false);
    assert.equal(response.body.deleted, false);
    assert.equal(response.body.code, "MATCH_NOT_FOUND");
  } finally {
    restore(saved);
  }
});
