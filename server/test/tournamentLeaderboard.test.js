const test = require("node:test");
const { beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Match = require("../models/Match");
const { Tournament } = require("../models/other");
const matchController = require("../controllers/matchController");
const playerController = require("../controllers/playerController");
const tournamentController = require("../controllers/tournamentController");
const { _test: liveScoringTest } = require("../controllers/liveScoringController");
const { installInMemoryMatchOperationLedger } = require("./helpers/inMemoryMatchOperationLedger");
const operationLedgerFixture = installInMemoryMatchOperationLedger();
// Each mocked test starts with a fresh database state; production operation IDs
// remain globally unique for the lifetime of the durable ledger.
beforeEach(() => operationLedgerFixture.records.clear());
// These controller tests isolate match/projection behavior. Durable claim
// protocol behavior is covered separately with atomic-operation mocks.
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
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const runCompetingReassignments = async () => {
  const originals = {
    tournamentFindById: Tournament.findById,
    tournamentFindByIdAndUpdate: Tournament.findByIdAndUpdate,
    matchFindById: Match.findById,
  };
  const associations = new Map([
    ["old-tournament", new Set(["match-id"])],
    ["new-tournament", new Set()],
  ]);
  let persistedMatch = { _id: "match-id", tournament: "old-tournament", status: "upcoming", __v: 0 };
  let readCount = 0;
  let releaseReads;
  const bothReadsComplete = new Promise((resolve) => { releaseReads = resolve; });
  let associationWrites = 0;

  Tournament.findById = (id) => ({
    select() { return this; },
    lean: async () => ({ _id: id }),
  });
  Tournament.findByIdAndUpdate = async () => { associationWrites += 1; };
  Match.findById = async () => {
    const snapshot = { ...persistedMatch };
    readCount += 1;
    if (readCount === 2) releaseReads();
    await bothReadsComplete;
    return {
      ...snapshot,
      set(fields) { Object.assign(this, fields); },
      async save() {
        if (this.__v !== persistedMatch.__v) {
          const error = new Error("local mocked optimistic concurrency conflict");
          error.name = "VersionError";
          throw error;
        }
        persistedMatch = { ...persistedMatch, tournament: this.tournament, __v: this.__v + 1 };
        this.__v = persistedMatch.__v;
        return this;
      },
    };
  };

  try {
    const responseA = responseRecorder();
    const responseB = responseRecorder();
    await Promise.all([
      matchController.updateMatch({ params: { id: "match-id" }, body: { tournament: "new-tournament", assignmentOperationId: "11111111-1111-4111-8111-111111111111", expectedStateVersion: 0 } }, responseA),
      matchController.updateMatch({ params: { id: "match-id" }, body: { tournament: "new-tournament", assignmentOperationId: "22222222-2222-4222-8222-222222222222", expectedStateVersion: 0 } }, responseB),
    ]);
    assert.equal(persistedMatch.tournament, "new-tournament");
    assert.deepEqual([responseA.statusCode, responseB.statusCode].sort(), [200, 409]);
    assert.deepEqual([...associations.get("old-tournament")], ["match-id"]);
    assert.deepEqual([...associations.get("new-tournament")], []);
    assert.equal(associationWrites, 0);
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.findByIdAndUpdate = originals.tournamentFindByIdAndUpdate;
    Match.findById = originals.matchFindById;
  }
};

const playerStats = (playerId, name, overrides = {}) => ({
  playerId,
  nameSnapshot: name,
  runs: 0,
  balls: 0,
  fours: 0,
  sixes: 0,
  outs: 0,
  wickets: 0,
  ballsBowled: 0,
  runsConceded: 0,
  maidens: 0,
  points: 0,
  ...overrides,
});

const completedMatch = (id, players = []) => ({
  _id: id,
  status: "completed",
  __v: 0,
  updatedAt: new Date("2024-01-01T00:00:00.000Z"),
  statistics: { players },
});

const publishedLeaderboardResult = (leaderboards = {}) => ({
  ...leaderboards,
  publication: { status: "published", sourceHash: "test-source", revision: 1 },
});

const withTournament = async (
  matches,
  callback,
  { queryMatches = matches, onMatchQuery, onMatchSelect, ownerDocuments } = {},
) => {
  const originalFindById = Tournament.findById;
  const originalFind = Tournament.find;
  const originalUpdateOne = Tournament.updateOne;
  const originalMatchFind = Match.find;
  const tournament = {
    _id: "tournament-id",
    matches,
    playerLeaderboards: { overall: [{ playerId: "stale", runs: 999 }] },
    playerLeaderboardRevision: 0,
    playerLeaderboardSourceHash: "",
    saveCalls: 0,
  };
  let updateAttempts = 0;
  let matchFindCount = 0;
  Tournament.findById = () => {
    const query = {
      select() {
        return this;
      },
      populate() {
        return this;
      },
      async lean() {
        return tournament;
      },
    };
    return query;
  };
  Tournament.find = () => ({
    select() { return this; },
    lean: async () => ownerDocuments || [{ _id: "tournament-id", matches }],
  });
  Tournament.updateOne = async (filter, update) => {
    updateAttempts += 1;
    if (filter.playerLeaderboardRevision && typeof filter.playerLeaderboardRevision === "object") {
      const expected = filter.playerLeaderboardRevision.$in;
      if (tournament.playerLeaderboardRevision !== 0 && !expected.includes(tournament.playerLeaderboardRevision)) {
        return { matchedCount: 0 };
      }
    } else if (filter.playerLeaderboardRevision !== tournament.playerLeaderboardRevision) {
      return { matchedCount: 0 };
    }
    if (filter.playerLeaderboardSourceHash &&
        filter.playerLeaderboardSourceHash !== tournament.playerLeaderboardSourceHash) {
      return { matchedCount: 0 };
    }
    if (Object.prototype.hasOwnProperty.call(update.$set, "playerLeaderboards")) {
      tournament.playerLeaderboards = update.$set.playerLeaderboards;
    }
    if (Object.prototype.hasOwnProperty.call(update.$set, "playerLeaderboardSourceHash")) {
      tournament.playerLeaderboardSourceHash = update.$set.playerLeaderboardSourceHash;
    }
    if (update.$inc?.playerLeaderboardRevision) {
      tournament.playerLeaderboardRevision += update.$inc.playerLeaderboardRevision;
    }
    tournament.saveCalls += 1;
    return { matchedCount: 1 };
  };
  Match.find = (query) => {
    matchFindCount += 1;
    if (onMatchQuery) onMatchQuery(matchFindCount, query);
    return {
      select(fields) {
        if (onMatchSelect) onMatchSelect(fields, matchFindCount, query);
        return this;
      },
      lean: async () => typeof queryMatches === "function"
        ? queryMatches(matchFindCount, query)
        : queryMatches,
    };
  };

  try {
    await callback(tournament, () => updateAttempts);
  } finally {
    Tournament.findById = originalFindById;
    Tournament.find = originalFind;
    Tournament.updateOne = originalUpdateOne;
    Match.find = originalMatchFind;
  }
};

test("empty tournaments rebuild every player leaderboard as an empty list", async () => {
  await withTournament([], async (tournament) => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    for (const category of ["overall", "sixes", "fours", "strike", "economy", "average", "bowlingAverage"]) {
      assert.deepEqual(result[category], []);
      assert.deepEqual(tournament.playerLeaderboards[category], []);
    }
    assert.equal(tournament.saveCalls, 1);
  });
});

test("tournament aggregates include completed matches once and exclude live, abandoned, and no-result matches", async () => {
  const firstId = new mongoose.Types.ObjectId().toString();
  const secondId = new mongoose.Types.ObjectId().toString();
  const thirdId = new mongoose.Types.ObjectId().toString();
  const first = completedMatch(firstId, [
    playerStats("player-a", "A", { runs: 30, balls: 20, fours: 3, sixes: 1, points: 35 }),
    playerStats("player-no-stats", "No Stats"),
  ]);
  const second = completedMatch(secondId, [
    playerStats("player-a", "A", { runs: 25, balls: 10, fours: 2, sixes: 2, points: 32 }),
    playerStats("player-b", "B", { runs: 12, balls: 10, points: 12 }),
  ]);
  const live = { ...completedMatch(thirdId, [playerStats("player-live", "Live", { runs: 500, points: 500 })]), status: "live" };
  const abandoned = { ...completedMatch("abandoned", [playerStats("player-abandoned", "Abandoned", { runs: 500, points: 500 })]), result: "Abandoned" };
  const noResult = { ...completedMatch("no-result", [playerStats("player-no-result", "No result", { runs: 500, points: 500 })]), phase: "noResult" };
  const cancelled = { ...completedMatch("cancelled", [playerStats("player-cancelled", "Cancelled", { runs: 500, points: 500 })]), phase: "cancelled" };

  await withTournament([first, second, first, live, abandoned, noResult, cancelled, { _id: thirdId, status: "completed" }], async () => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    const playerA = result.overall.find((player) => player.playerId === "player-a");

    assert.equal(playerA.runs, 55);
    assert.equal(playerA.balls, 30);
    assert.equal(playerA.fours, 5);
    assert.equal(playerA.sixes, 3);
    assert.equal(playerA.strikeRate, 183);
    assert.equal(result.overall.some((player) => player.playerId === "player-live"), false);
    assert.equal(result.overall.some((player) => player.playerId === "player-abandoned"), false);
    assert.equal(result.overall.some((player) => player.playerId === "player-no-result"), false);
    assert.equal(result.overall.some((player) => player.playerId === "player-cancelled"), false);
    assert.equal(Object.values(result).flat().some((player) => player.playerId === "player-no-stats"), false);
  });
});

test("leaderboards omit ambiguous identity-less rows and keep stable player IDs distinct", async () => {
  const match = completedMatch("identity", [
    { name: "Alex", team: "A", runs: 40, balls: 20, points: 40 },
    { name: "Alex", team: "B", runs: 30, balls: 15, points: 30 },
    { _id: "row-id", name: "Sam", runs: 90, balls: 30, points: 90 },
    playerStats("player-no-name", " ", { runs: 80, balls: 30, points: 80 }),
    playerStats("player-a", "Alex", { runs: 12, points: 12 }),
    playerStats("player-b", "Alex", { runs: 18, points: 18 }),
  ]);

  await withTournament([match], async () => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    assert.deepEqual(result.overall.map((player) => [player.playerId, player.runs]), [
      ["player-b", 18],
      ["player-a", 12],
    ]);
    assert.equal(result.overall.some((player) => player.playerId === "player-no-name"), false);
  });
});

test("repeated leaderboard rebuilds do not increment an already-built projection", async () => {
  const match = completedMatch(
    new mongoose.Types.ObjectId().toString(),
    [playerStats("player-a", "A", { runs: 42, balls: 21, points: 47 })],
  );

  await withTournament([match], async (tournament) => {
    const first = await matchController.rebuildPlayerLeaderboards("tournament-id");
    const second = await matchController.rebuildPlayerLeaderboards("tournament-id");

    for (const category of ["overall", "sixes", "fours", "strike", "economy", "average", "bowlingAverage"]) {
      assert.deepEqual(second[category], first[category]);
    }
    assert.equal(first.publication.status, "published");
    assert.equal(second.publication.status, "published");
    assert.equal(second.overall[0].runs, 42);
    assert.equal(tournament.saveCalls, 2);
  });
});

test("tournament detail projection includes innings, removes duplicates, and recovers unreferenced matches", async () => {
  const matchId = new mongoose.Types.ObjectId().toString();
  const match = {
    _id: matchId,
    teamA: "A",
    teamB: "B",
    status: "completed",
    innings1: {
      battingTeam: "A",
      runs: 60,
      balls: 30,
      batsmen: [{ playerId: "player-a", name: "A", runs: 40, balls: 20 }],
      bowlers: [{ playerId: "player-b", name: "B", wickets: 2, balls: 30 }],
    },
    innings2: {
      battingTeam: "B",
      runs: 55,
      balls: 30,
      batsmen: [{ playerId: "player-b", name: "B", runs: 30, balls: 18 }],
      bowlers: [{ playerId: "player-a", name: "A", wickets: 1, balls: 30 }],
    },
  };
  const orphan = {
    ...completedMatch(new mongoose.Types.ObjectId().toString()),
    tournament: "tournament-id",
    teamA: "C",
    teamB: "D",
  };
  const originalFindById = Tournament.findById;
  const originalTournamentFind = Tournament.find;
  const originalMatchFind = Match.find;
  const originalRebuildPointsTable = matchController.rebuildPointsTable;
  let populateOptions;
  Tournament.findById = () => ({
    populate(options) {
      populateOptions = options;
      return this;
    },
    lean: async () => ({ _id: "tournament-id", matches: [match, { ...match }] }),
  });
  Tournament.find = () => ({
    select() { return this; },
    lean: async () => [{ _id: "tournament-id", matches: [matchId] }],
  });
  matchController.rebuildPointsTable = async () => [];
  Match.find = (query) => ({
    select() {
      assert.deepEqual(query._id.$nin, [matchId]);
      return this;
    },
    lean: async () => [orphan],
  });

  try {
    const response = responseRecorder();
    await tournamentController.getTournament({ params: { id: "tournament-id" } }, response);

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.tournament.pointsTableStatus, "rebuilt");
    assert.match(populateOptions.select, /innings1\.batsmen/);
    assert.match(populateOptions.select, /innings1\.bowlers/);
    assert.match(populateOptions.select, /innings2\.batsmen/);
    assert.match(populateOptions.select, /innings2\.bowlers/);
    assert.equal(response.body.tournament.matches.length, 2);
    assert.equal(response.body.tournament.matches[0].innings1.batsmen[0].playerId, "player-a");
    assert.equal(response.body.tournament.matches[0].innings2.bowlers[0].playerId, "player-a");
    assert.equal(response.body.tournament.matches[1]._id, orphan._id);
  } finally {
    Tournament.findById = originalFindById;
    Tournament.find = originalTournamentFind;
    Match.find = originalMatchFind;
    matchController.rebuildPointsTable = originalRebuildPointsTable;
  }
});

test("tournament detail excludes stale cross-tournament and deleted references", async () => {
  const valid = {
    _id: "valid-match",
    tournament: "tournament-id",
    teamA: "A",
    teamB: "B",
    status: "completed",
    resultData: { type: "no-result" },
  };
  const stale = {
    _id: "stale-match",
    tournament: "another-tournament",
    teamA: "C",
    teamB: "D",
    status: "completed",
  };
  const detached = { _id: "detached-match", tournament: null, status: "completed" };
  const legacy = { _id: "legacy-match", status: "completed" };
  const originalFindById = Tournament.findById;
  const originalTournamentFind = Tournament.find;
  const originalMatchFind = Match.find;
  const originalRebuildPointsTable = matchController.rebuildPointsTable;
  let populatedFields = "";
  Tournament.findById = () => ({
    populate(options) {
      populatedFields = options.select;
      return this;
    },
    lean: async () => ({
      _id: "tournament-id",
      matches: [valid, stale, detached, legacy, null, { ...valid }],
    }),
  });
  Tournament.find = () => ({
    select() { return this; },
    lean: async () => [{ _id: "tournament-id", matches: ["legacy-match"] }],
  });
  matchController.rebuildPointsTable = async () => [];
  Match.find = () => ({
    select() {
      return this;
    },
    lean: async () => [],
  });

  try {
    const response = responseRecorder();
    await tournamentController.getTournament({ params: { id: "tournament-id" } }, response);
    assert.match(populatedFields, /tournament/);
    assert.match(populatedFields, /resultData\.type/);
    assert.equal(response.body.tournament.pointsTableStatus, "rebuilt");
    assert.deepEqual(response.body.tournament.matches.map((match) => match._id), ["valid-match", "legacy-match"]);
    assert.equal(response.body.tournament.matches[0].resultData.type, "no-result");
  } finally {
    Tournament.findById = originalFindById;
    Tournament.find = originalTournamentFind;
    Match.find = originalMatchFind;
    matchController.rebuildPointsTable = originalRebuildPointsTable;
  }
});

test("tournament detail repairs stale standings before returning tournament data", async () => {
  const tournamentId = new mongoose.Types.ObjectId();
  const matchId = new mongoose.Types.ObjectId();
  const currentMatch = new Match({
    _id: matchId,
    tournament: tournamentId,
    status: "completed",
    phase: "finished",
    teamA: "A",
    teamB: "B",
    result: "A won",
  });
  const initialTournament = {
    _id: tournamentId,
    teams: ["A", "B"],
    matches: [],
    pointsTable: [{ team: "A", points: 999 }],
  };
  const rebuildTournament = {
    ...initialTournament,
    async save() { return this; },
  };
  const originalFindById = Tournament.findById;
  const originalMatchFind = Match.find;
  let tournamentReads = 0;
  Tournament.findById = () => {
    tournamentReads += 1;
    if (tournamentReads === 1) {
      return {
        populate() { return this; },
        lean: async () => ({ ...initialTournament }),
      };
    }
    return Promise.resolve(rebuildTournament);
  };
  Match.find = (query) => ({
    select() { return this; },
    lean: async () => [currentMatch.toObject()],
  });

  try {
    const response = responseRecorder();
    await tournamentController.getTournament({ params: { id: String(tournamentId) } }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.tournament.pointsTableStatus, "rebuilt");
    assert.equal(response.body.tournament.pointsTable.find((row) => row.team === "A").won, 1);
    assert.equal(response.body.tournament.pointsTable.find((row) => row.team === "A").points, 2);
    assert.deepEqual(response.body.tournament.matches.map((match) => String(match._id)), [String(matchId)]);
    assert.equal(tournamentReads, 2);
  } finally {
    Tournament.findById = originalFindById;
    Match.find = originalMatchFind;
  }
});

test("tournament detail exposes stale standings and withholds tournament data when recovery fails", async () => {
  const tournamentId = new mongoose.Types.ObjectId();
  const initialTournament = {
    _id: tournamentId,
    teams: ["A", "B"],
    matches: [],
    pointsTable: [{ team: "A", points: 999 }],
  };
  const rebuildTournament = { ...initialTournament, async save() { return this; } };
  const originalFindById = Tournament.findById;
  const originalMatchFind = Match.find;
  let tournamentReads = 0;
  Tournament.findById = () => {
    tournamentReads += 1;
    if (tournamentReads === 1) {
      return {
        populate() { return this; },
        lean: async () => ({ ...initialTournament }),
      };
    }
    return Promise.resolve(rebuildTournament);
  };
  Match.find = () => ({ lean: async () => { throw new Error("local mocked rebuild unavailable"); } });

  try {
    const response = responseRecorder();
    await tournamentController.getTournament({ params: { id: String(tournamentId) } }, response);
    assert.equal(response.statusCode, 503);
    assert.equal(response.body.success, false);
    assert.deepEqual(response.body.standings, { status: "stale" });
    assert.equal(Object.prototype.hasOwnProperty.call(response.body, "tournament"), false);
  } finally {
    Tournament.findById = originalFindById;
    Match.find = originalMatchFind;
  }
});

test("match creation persists the authoritative association without a legacy array write", async () => {
  const originals = {
    tournamentFindById: Tournament.findById,
    tournamentFindByIdAndUpdate: Tournament.findByIdAndUpdate,
    matchCreate: Match.create,
    matchFindByIdAndDelete: Match.findByIdAndDelete,
    matchFindById: Match.findById,
  };
  let associationWrites = 0;
  const validTournamentId = "000000000000000000000001";
  Tournament.findById = () => ({
    select() {
      return this;
    },
    lean: async () => ({ _id: validTournamentId }),
  });
  Tournament.findByIdAndUpdate = async () => {
    associationWrites += 1;
  };
  Match.create = async (data) => ({ ...data, _id: "created-match" });
  Match.findById = () => ({ select() { return this; }, lean: async () => null });
  Match.findByIdAndDelete = async () => assert.fail("successful creation must not roll back the match");

  try {
    const response = responseRecorder();
    await matchController.createMatch({
      body: { teamA: "A", teamB: "B", tournament: validTournamentId, assignmentOperationId: "33333333-3333-4333-8333-333333333333" },
    }, response);
    assert.equal(response.statusCode, 201);
    assert.equal(response.body.match.tournament, validTournamentId);
    assert.equal(response.body.associationStatus, "authoritative");
    assert.equal(associationWrites, 0);
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.findByIdAndUpdate = originals.tournamentFindByIdAndUpdate;
    Match.create = originals.matchCreate;
    Match.findById = originals.matchFindById;
    Match.findByIdAndDelete = originals.matchFindByIdAndDelete;
  }
});

test("failed reassignment save never creates a tournament reference to compensate", async () => {
  const originals = {
    tournamentFindById: Tournament.findById,
    tournamentFindByIdAndUpdate: Tournament.findByIdAndUpdate,
    matchFindById: Match.findById,
  };
  const associations = new Map([
    ["old-tournament", new Set(["match-id"])],
    ["new-tournament", new Set()],
  ]);
  const existingMatch = {
    _id: "match-id",
    tournament: "old-tournament",
    persistedTournament: "old-tournament",
    status: "upcoming",
    set(fields) {
      Object.assign(this, fields);
    },
    async save() {
      throw new Error("local mocked match save failure");
    },
  };
  Tournament.findById = (id) => ({
    select() {
      return this;
    },
    lean: async () => ({ _id: id }),
  });
  Tournament.findByIdAndUpdate = async (id, update) => {
    const matches = associations.get(String(id));
    if (!matches) return null;
    if (update.$addToSet) matches.add(String(update.$addToSet.matches));
    if (update.$pull) matches.delete(String(update.$pull.matches));
    return { _id: id };
  };
  Match.findById = async () => existingMatch;

  try {
    const response = responseRecorder();
    await matchController.updateMatch({
      params: { id: "match-id" },
      body: { tournament: "new-tournament", assignmentOperationId: "44444444-4444-4444-8444-444444444444", expectedStateVersion: 0 },
    }, response);
    assert.equal(response.statusCode, 202);
    assert.equal(response.body.success, false);
    assert.equal(response.body.assignmentCoordination.status, "write-outcome-unknown");
    assert.equal(existingMatch.persistedTournament, "old-tournament");
    assert.deepEqual([...associations.get("old-tournament")], ["match-id"]);
    assert.deepEqual([...associations.get("new-tournament")], []);
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.findByIdAndUpdate = originals.tournamentFindByIdAndUpdate;
    Match.findById = originals.matchFindById;
  }
});

test("competing same-destination reassignment uses the Match version and creates no array reference", async () => {
  await runCompetingReassignments();
});

const runCompetingDifferentDestinationReassignments = async (winnerLabel) => {
  const originals = {
    tournamentFindById: Tournament.findById,
    tournamentFindByIdAndUpdate: Tournament.findByIdAndUpdate,
    matchFindById: Match.findById,
  };
  const destinations = { A: "tournament-a", B: "tournament-b" };
  const associations = new Map([
    ["old-tournament", new Set(["match-id"])],
    [destinations.A, new Set()],
    [destinations.B, new Set()],
  ]);
  let persistedMatch = { _id: "match-id", tournament: "old-tournament", status: "upcoming", __v: 0 };
  let readCount = 0;
  let releaseReads;
  const bothReadsComplete = new Promise((resolve) => { releaseReads = resolve; });
  let releaseWinnerSave;
  const winnerSaveComplete = new Promise((resolve) => { releaseWinnerSave = resolve; });
  let associationWrites = 0;

  Tournament.findById = (id) => ({
    select() { return this; },
    lean: async () => ({ _id: id }),
  });
  Tournament.findByIdAndUpdate = async () => { associationWrites += 1; };
  Match.findById = async () => {
    const snapshot = { ...persistedMatch };
    const requestLabel = readCount === 0 ? "A" : "B";
    readCount += 1;
    if (readCount === 2) releaseReads();
    await bothReadsComplete;
    return {
      ...snapshot,
      requestLabel,
      set(fields) { Object.assign(this, fields); },
      async save() {
        if (requestLabel !== winnerLabel) await winnerSaveComplete;
        if (this.__v !== persistedMatch.__v) {
          const error = new Error("local mocked optimistic concurrency conflict");
          error.name = "VersionError";
          throw error;
        }
        persistedMatch = { ...persistedMatch, tournament: this.tournament, __v: this.__v + 1 };
        this.__v = persistedMatch.__v;
        if (requestLabel === winnerLabel) releaseWinnerSave();
        return this;
      },
    };
  };

  try {
    const responseA = responseRecorder();
    const responseB = responseRecorder();
    await Promise.all([
      matchController.updateMatch({ params: { id: "match-id" }, body: { tournament: destinations.A, assignmentOperationId: "55555555-5555-4555-8555-555555555555", expectedStateVersion: 0 } }, responseA),
      matchController.updateMatch({ params: { id: "match-id" }, body: { tournament: destinations.B, assignmentOperationId: "66666666-6666-4666-8666-666666666666", expectedStateVersion: 0 } }, responseB),
    ]);
    const winnerResponse = winnerLabel === "A" ? responseA : responseB;
    const loserResponse = winnerLabel === "A" ? responseB : responseA;
    assert.equal(winnerResponse.statusCode, 200);
    assert.equal(loserResponse.statusCode, 409);
    assert.equal(persistedMatch.tournament, destinations[winnerLabel]);
    assert.deepEqual([...associations.get(destinations[winnerLabel])], []);
    assert.deepEqual([...associations.get(destinations[winnerLabel === "A" ? "B" : "A"])], []);
    assert.deepEqual([...associations.get("old-tournament")], ["match-id"]);
    assert.equal(associationWrites, 0);
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.findByIdAndUpdate = originals.tournamentFindByIdAndUpdate;
    Match.findById = originals.matchFindById;
  }
};

test("competing reassignment to different tournaments keeps the first save as authority", async () => {
  await runCompetingDifferentDestinationReassignments("A");
});

test("competing reassignment to different tournaments keeps the second save as authority", async () => {
  await runCompetingDifferentDestinationReassignments("B");
});

test("successful reassignment changes only the authoritative Match field", async () => {
  const originals = {
    tournamentFindById: Tournament.findById,
    tournamentFindByIdAndUpdate: Tournament.findByIdAndUpdate,
    matchFindById: Match.findById,
  };
  const associations = new Map([
    ["old-tournament", new Set(["match-id"])],
    ["new-tournament", new Set()],
  ]);
  const existingMatch = {
    _id: "match-id",
    tournament: "old-tournament",
    status: "upcoming",
    set(fields) {
      Object.assign(this, fields);
    },
    async save() {
      this.__v = 1;
      this.updatedAt = new Date();
      return this;
    },
  };
  Tournament.findById = (id) => ({
    select() {
      return this;
    },
    lean: async () => ({ _id: id }),
  });
  Tournament.findByIdAndUpdate = async (id, update) => {
    const matches = associations.get(String(id));
    if (!matches) return null;
    if (update.$addToSet) matches.add(String(update.$addToSet.matches));
    if (update.$pull) matches.delete(String(update.$pull.matches));
    return { _id: id };
  };
  Match.findById = async () => existingMatch;

  try {
    const response = responseRecorder();
    await matchController.updateMatch({
      params: { id: "match-id" },
      body: { tournament: "new-tournament", assignmentOperationId: "77777777-7777-4777-8777-777777777777", expectedStateVersion: 0 },
    }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(existingMatch.tournament, "new-tournament");
    assert.deepEqual([...associations.get("old-tournament")], ["match-id"]);
    assert.deepEqual([...associations.get("new-tournament")], []);
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.findByIdAndUpdate = originals.tournamentFindByIdAndUpdate;
    Match.findById = originals.matchFindById;
  }
});

test("reassignment does not append to the legacy array after saving Match.tournament", async () => {
  const originals = {
    tournamentFindById: Tournament.findById,
    tournamentFindByIdAndUpdate: Tournament.findByIdAndUpdate,
    matchFindById: Match.findById,
  };
  const associations = new Map([
    ["old-tournament", new Set(["match-id"])],
    ["new-tournament", new Set()],
  ]);
  const existingMatch = {
    _id: "match-id",
    tournament: "old-tournament",
    status: "upcoming",
    set(fields) {
      Object.assign(this, fields);
    },
    async save() {
      return this;
    },
  };
  Tournament.findById = (id) => ({
    select() {
      return this;
    },
    lean: async () => ({ _id: id }),
  });
  Tournament.findByIdAndUpdate = async (id, update) => {
    if (id === "new-tournament" && update.$addToSet) {
      throw new Error("local mocked new association failure");
    }
    return { _id: id };
  };
  Match.findById = async () => existingMatch;

  try {
    const response = responseRecorder();
    await matchController.updateMatch({
      params: { id: "match-id" },
      body: { tournament: "new-tournament", assignmentOperationId: "88888888-8888-4888-8888-888888888888", expectedStateVersion: 0 },
    }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.associationStatus, "authoritative");
    assert.equal(existingMatch.tournament, "new-tournament");
    assert.deepEqual([...associations.get("old-tournament")], ["match-id"]);
    assert.deepEqual([...associations.get("new-tournament")], []);
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.findByIdAndUpdate = originals.tournamentFindByIdAndUpdate;
    Match.findById = originals.matchFindById;
  }
});

test("completed reassignment without a legacy array write is recovered by points and leaderboard rebuilds", async () => {
  const originals = {
    tournamentFindById: Tournament.findById,
    tournamentFindByIdAndUpdate: Tournament.findByIdAndUpdate,
    tournamentUpdateOne: Tournament.updateOne,
    matchFindById: Match.findById,
    matchFind: Match.find,
    rebuildLeaderboards: matchController.rebuildPlayerLeaderboards,
    rebuildPlayerStats: playerController.rebuildAllPlayerStats,
  };
  const tournamentId = new mongoose.Types.ObjectId();
  const matchId = new mongoose.Types.ObjectId();
  const persistedTournament = {
    _id: tournamentId,
    teams: ["A", "B"],
    matches: [],
    pointsTable: [],
    playerLeaderboards: {},
    playerLeaderboardRevision: 0,
    playerLeaderboardSourceHash: "",
    async save() { return this; },
  };
  let persistedMatch;
  let tournamentFindCount = 0;
  const existingMatch = {
    _id: matchId,
    tournament: null,
    status: "completed",
    phase: "finished",
    teamA: "A",
    teamB: "B",
    result: "A won",
    set(fields) { Object.assign(this, fields); },
    async save() {
      persistedMatch = {
        _id: matchId,
        tournament: this.tournament,
        status: this.status,
        phase: this.phase,
        teamA: this.teamA,
        teamB: this.teamB,
        result: this.result,
        __v: 1,
        updatedAt: new Date("2025-01-01T00:00:00.000Z"),
        statistics: { players: [playerStats("player-a", "Alex", { runs: 21, points: 21 })] },
      };
      return this;
    },
  };
  Tournament.findById = (id) => {
    tournamentFindCount += 1;
    if (tournamentFindCount === 1) {
      return { select() { return this; }, lean: async () => ({ _id: id }) };
    }
    throw new Error("local mocked standings rebuild failure during reassignment");
  };
  Tournament.findByIdAndUpdate = async () => {
    throw new Error("local mocked destination reference failure");
  };
  Match.findById = async () => existingMatch;
  Match.find = (query) => ({
    select() { return this; },
    lean: async () => {
      assert.equal(String(query.$or[0].tournament), String(tournamentId));
      return persistedMatch ? [persistedMatch] : [];
    },
  });
  playerController.rebuildAllPlayerStats = async () => true;
  matchController.rebuildPlayerLeaderboards = async () => publishedLeaderboardResult();

  try {
    const updateResponse = responseRecorder();
    await matchController.updateMatch({
      params: { id: String(matchId) },
      body: { tournament: String(tournamentId), assignmentOperationId: "99999999-9999-4999-8999-999999999999", expectedStateVersion: 0 },
    }, updateResponse);
    assert.equal(updateResponse.statusCode, 202);
    assert.equal(updateResponse.body.success, true);
    assert.equal(updateResponse.body.associationStatus, "authoritative");
    assert.equal(updateResponse.body.standings.status, "stale");
    assert.equal(String(persistedMatch.tournament), String(tournamentId));

    tournamentFindCount = 1;
    Tournament.findById = (id) => {
      tournamentFindCount += 1;
      if (tournamentFindCount === 2) return Promise.resolve(persistedTournament);
      return {
        select() { return this; },
        lean: async () => ({
          _id: id,
          matches: persistedTournament.matches,
          playerLeaderboardRevision: persistedTournament.playerLeaderboardRevision,
        }),
      };
    };
    Tournament.updateOne = async (_filter, update) => {
      Object.assign(persistedTournament, update.$set || {});
      if (update.$inc?.playerLeaderboardRevision) {
        persistedTournament.playerLeaderboardRevision += update.$inc.playerLeaderboardRevision;
      }
      return { matchedCount: 1 };
    };
    matchController.rebuildPlayerLeaderboards = originals.rebuildLeaderboards;

    const pointsTable = await matchController.rebuildPointsTable(String(tournamentId));
    const leaderboard = await matchController.rebuildPlayerLeaderboards(String(tournamentId));
    assert.equal(pointsTable.find((row) => row.team === "A").won, 1);
    assert.equal(leaderboard.overall[0].playerId, "player-a");
    assert.equal(leaderboard.overall[0].runs, 21);
    assert.deepEqual(persistedTournament.matches, []);
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.findByIdAndUpdate = originals.tournamentFindByIdAndUpdate;
    Tournament.updateOne = originals.tournamentUpdateOne;
    Match.findById = originals.matchFindById;
    Match.find = originals.matchFind;
    matchController.rebuildPlayerLeaderboards = originals.rebuildLeaderboards;
    playerController.rebuildAllPlayerStats = originals.rebuildPlayerStats;
  }
});

test("completed reassignment reports rebuilt standings after a successful save and rebuild", async () => {
  const originals = {
    tournamentFindById: Tournament.findById,
    tournamentFindByIdAndUpdate: Tournament.findByIdAndUpdate,
    matchFindById: Match.findById,
    matchFind: Match.find,
    rebuildLeaderboards: matchController.rebuildPlayerLeaderboards,
    rebuildPlayerStats: playerController.rebuildAllPlayerStats,
  };
  const tournamentId = new mongoose.Types.ObjectId();
  const matchId = new mongoose.Types.ObjectId();
  let persistedMatch = new Match({
    _id: matchId,
    tournament: tournamentId,
    status: "completed",
    phase: "finished",
    teamA: "A",
    teamB: "B",
    result: "A won",
  });
  const tournament = {
    _id: tournamentId,
    teams: ["A", "B"],
    matches: [],
    pointsTable: [],
    async save() { return this; },
  };
  let findByIdCount = 0;
  Tournament.findById = (id) => {
    findByIdCount += 1;
    return Promise.resolve(tournament);
  };
  Tournament.findByIdAndUpdate = async (_id, update) => {
    tournament.matches.push(update.$addToSet.matches);
    return { _id: tournamentId };
  };
  Match.findById = async () => ({
    _id: matchId,
    tournament: null,
    status: "completed",
    phase: "finished",
    result: "A won",
    teamA: "A",
    teamB: "B",
    set(fields) { Object.assign(this, fields); },
    async save() {
      persistedMatch = new Match({ ...this, _id: matchId });
      return this;
    },
  });
  Match.find = (query) => ({
    lean: async () => {
      assert.equal(query.status, "completed");
      return [persistedMatch.toObject()];
    },
  });
  matchController.rebuildPlayerLeaderboards = async () => publishedLeaderboardResult();
  playerController.rebuildAllPlayerStats = async () => true;

  try {
    const response = responseRecorder();
    await matchController.updateMatch({
      params: { id: String(matchId) },
      body: { tournament: String(tournamentId), assignmentOperationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", expectedStateVersion: 0 },
    }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.match.tournament, String(tournamentId));
    assert.equal(response.body.standings.status, "rebuilt");
    assert.deepEqual(response.body.standings.staleTournamentIds, []);
    assert.equal(tournament.pointsTable.find((row) => row.team === "A").won, 1);
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.findByIdAndUpdate = originals.tournamentFindByIdAndUpdate;
    Match.findById = originals.matchFindById;
    Match.find = originals.matchFind;
    matchController.rebuildPlayerLeaderboards = originals.rebuildLeaderboards;
    playerController.rebuildAllPlayerStats = originals.rebuildPlayerStats;
  }
});

test("completed reassignment returns saved match with stale standings when rebuild fails", async () => {
  const originals = {
    tournamentFindById: Tournament.findById,
    tournamentFindByIdAndUpdate: Tournament.findByIdAndUpdate,
    matchFindById: Match.findById,
    rebuildLeaderboards: matchController.rebuildPlayerLeaderboards,
    rebuildPlayerStats: playerController.rebuildAllPlayerStats,
  };
  const tournamentId = new mongoose.Types.ObjectId();
  const matchId = new mongoose.Types.ObjectId();
  const existingMatch = {
    _id: matchId,
    tournament: null,
    status: "completed",
    set(fields) { Object.assign(this, fields); },
    async save() { return this; },
  };
  let findByIdCount = 0;
  Tournament.findById = (id) => {
    findByIdCount += 1;
    if (findByIdCount === 1) {
      return { select() { return this; }, lean: async () => ({ _id: id }) };
    }
    throw new Error("local mocked standings rebuild failure");
  };
  Tournament.findByIdAndUpdate = async () => ({ _id: tournamentId });
  Match.findById = async () => existingMatch;
  matchController.rebuildPlayerLeaderboards = async () => publishedLeaderboardResult();
  playerController.rebuildAllPlayerStats = async () => true;

  try {
    const response = responseRecorder();
    await matchController.updateMatch({
      params: { id: String(matchId) },
      body: { tournament: String(tournamentId), assignmentOperationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", expectedStateVersion: 0 },
    }, response);
    assert.equal(response.statusCode, 202);
    assert.equal(response.body.success, true);
    assert.equal(existingMatch.tournament, String(tournamentId));
    assert.equal(response.body.standings.status, "stale");
    assert.deepEqual(response.body.standings.staleTournamentIds, [String(tournamentId)]);
    assert.equal(response.body.standings.refreshedTournamentIds.length, 0);
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.findByIdAndUpdate = originals.tournamentFindByIdAndUpdate;
    Match.findById = originals.matchFindById;
    matchController.rebuildPlayerLeaderboards = originals.rebuildLeaderboards;
    playerController.rebuildAllPlayerStats = originals.rebuildPlayerStats;
  }
});

test("match reassignment reports skipped and failed leaderboard publication as pending", async () => {
  const originals = {
    tournamentFindById: Tournament.findById,
    tournamentFindByIdAndUpdate: Tournament.findByIdAndUpdate,
    tournamentUpdateOne: Tournament.updateOne,
    matchFindById: Match.findById,
    matchFind: Match.find,
    rebuildLeaderboards: matchController.rebuildPlayerLeaderboards,
    rebuildPlayerStats: playerController.rebuildAllPlayerStats,
  };

  try {
    for (const [publicationIndex, publication] of [
      { status: "skipped", reason: "invalid-source-markers" },
      { status: "failed", reason: "rebuild-failed" },
    ].entries()) {
      const tournamentId = new mongoose.Types.ObjectId();
      const matchId = new mongoose.Types.ObjectId();
      const pointsTournament = {
        _id: tournamentId,
        teams: ["A", "B"],
        matches: [],
        async save() { return this; },
      };
      const existingMatch = {
        _id: matchId,
        tournament: null,
        status: "completed",
        teamA: "A",
        teamB: "B",
        result: "A won",
        set(fields) { Object.assign(this, fields); },
        async save() { return this; },
      };
      let tournamentRead = 0;
      Tournament.findById = (id) => {
        tournamentRead += 1;
        if (tournamentRead === 1) {
          return { select() { return this; }, lean: async () => ({ _id: id }) };
        }
        if (tournamentRead === 2) return Promise.resolve(pointsTournament);
        return {
          select() { return this; },
          lean: async () => ({ _id: id, matches: [], playerLeaderboardRevision: 0 }),
        };
      };
      Tournament.findByIdAndUpdate = async (id) => ({ _id: id });
      Tournament.updateOne = async () => ({ matchedCount: 1 });
      Match.findById = async () => existingMatch;
      Match.find = () => ({ select() { return this; }, lean: async () => [] });
      matchController.rebuildPlayerLeaderboards = async () => ({
        overall: [],
        publication,
      });
      playerController.rebuildAllPlayerStats = async () => true;

      const response = responseRecorder();
      await matchController.updateMatch({
        params: { id: String(matchId) },
        body: {
          tournament: String(tournamentId),
          assignmentOperationId: publicationIndex === 0
            ? "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
            : "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          expectedStateVersion: 0,
        },
      }, response);

      assert.equal(response.statusCode, 202);
      assert.equal(response.body.success, true);
      assert.equal(String(response.body.match.tournament), String(tournamentId));
      assert.equal(response.body.leaderboards.status, "pending");
      assert.deepEqual(response.body.leaderboards.pendingTournamentIds, [String(tournamentId)]);
      assert.equal(response.body.leaderboards.outcomes[0].publicationStatus, publication.status);
      assert.equal(response.body.leaderboards.refreshedTournamentIds.length, 0);
    }
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.findByIdAndUpdate = originals.tournamentFindByIdAndUpdate;
    Tournament.updateOne = originals.tournamentUpdateOne;
    Match.findById = originals.matchFindById;
    Match.find = originals.matchFind;
    matchController.rebuildPlayerLeaderboards = originals.rebuildLeaderboards;
    playerController.rebuildAllPlayerStats = originals.rebuildPlayerStats;
  }
});

test("completed match edits report leaderboard publication pending independently of standings", async () => {
  const originals = {
    matchFindById: Match.findById,
    rebuildLeaderboards: matchController.rebuildPlayerLeaderboards,
    rebuildPlayerStats: playerController.rebuildAllPlayerStats,
  };
  const match = {
    _id: new mongoose.Types.ObjectId(),
    tournament: new mongoose.Types.ObjectId(),
    status: "completed",
    venue: "Old ground",
    set(fields) { Object.assign(this, fields); },
    async save() { return this; },
  };
  Match.findById = async () => match;
  matchController.rebuildPlayerLeaderboards = async () => ({
    publication: { status: "skipped", reason: "invalid-source-markers" },
  });
  playerController.rebuildAllPlayerStats = async () => true;

  try {
    const response = responseRecorder();
    await matchController.updateMatch({
      params: { id: String(match._id) },
      body: { venue: "New ground" },
    }, response);
    assert.equal(response.statusCode, 202);
    assert.equal(response.body.standings.status, "not-affected");
    assert.equal(response.body.leaderboards.status, "pending");
    assert.deepEqual(response.body.leaderboards.pendingTournamentIds, [String(match.tournament)]);
    assert.equal(response.body.leaderboards.outcomes[0].publicationStatus, "skipped");
  } finally {
    Match.findById = originals.matchFindById;
    matchController.rebuildPlayerLeaderboards = originals.rebuildLeaderboards;
    playerController.rebuildAllPlayerStats = originals.rebuildPlayerStats;
  }
});

test("points-table rebuild propagates query and persistence failures", async () => {
  const originalFindById = Tournament.findById;
  const originalTournamentFind = Tournament.find;
  const originalMatchFind = Match.find;
  Tournament.findById = async () => ({ _id: "tournament-id", teams: ["A", "B"], matches: [] });
  Match.find = () => ({ lean: async () => { throw new Error("local mocked match query failure"); } });

  try {
    await assert.rejects(
      matchController.rebuildPointsTable("tournament-id"),
      /local mocked match query failure/,
    );
    Match.find = () => ({ lean: async () => [] });
    Tournament.findById = async () => ({
      _id: "tournament-id",
      teams: ["A", "B"],
      matches: [],
      async save() { throw new Error("local mocked standings save failure"); },
    });
    await assert.rejects(
      matchController.rebuildPointsTable("tournament-id"),
      /local mocked standings save failure/,
    );
  } finally {
    Tournament.findById = originalFindById;
    Match.find = originalMatchFind;
  }
});

test("points-table rebuild recovers missing references and excludes stale cross-tournament matches", async () => {
  const originals = {
    tournamentFindById: Tournament.findById,
    tournamentFind: Tournament.find,
    matchFind: Match.find,
  };
  const tournamentId = new mongoose.Types.ObjectId();
  const otherTournamentId = new mongoose.Types.ObjectId();
  const staleId = new mongoose.Types.ObjectId();
  const detachedId = new mongoose.Types.ObjectId();
  const currentId = new mongoose.Types.ObjectId();
  const legacyId = new mongoose.Types.ObjectId();
  const ambiguousId = new mongoose.Types.ObjectId();
  const tournament = {
    _id: tournamentId,
    teams: ["A", "B"],
    matches: [staleId, detachedId, legacyId, legacyId, ambiguousId],
    pointsTable: [],
    async save() {
      this.saved = true;
      return this;
    },
  };
  const stale = new Match({ _id: staleId, tournament: otherTournamentId, status: "completed", phase: "finished", result: "B won", teamA: "A", teamB: "B" });
  const detached = new Match({ _id: detachedId, tournament: null, status: "completed", phase: "finished", result: "B won", teamA: "A", teamB: "B" });
  const current = new Match({ _id: currentId, tournament: tournamentId, status: "completed", phase: "finished", result: "A won", teamA: "A", teamB: "B" });
  const legacy = Match.hydrate({ _id: legacyId, status: "completed", phase: "finished", result: "B won", teamA: "A", teamB: "B" });
  const ambiguous = Match.hydrate({ _id: ambiguousId, status: "completed", phase: "finished", result: "B won", teamA: "A", teamB: "B" });
  const mongooseRows = [stale, detached, current, legacy, ambiguous].map((match) => match.toObject());
  assert.equal(Object.prototype.hasOwnProperty.call(stale, "tournament"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(current, "tournament"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(detached.toObject(), "tournament"), true);
  assert.equal(Object.prototype.hasOwnProperty.call(current.toObject(), "tournament"), true);
  assert.equal(Object.prototype.hasOwnProperty.call(legacy.toObject(), "tournament"), false);
  let matchQuery;
  Tournament.findById = async () => tournament;
  Tournament.find = () => ({
    select() { return this; },
    lean: async () => [
      { _id: tournamentId, matches: [legacyId, ambiguousId] },
      { _id: otherTournamentId, matches: [ambiguousId] },
    ],
  });
  Match.find = (query) => ({
    lean: async () => {
    matchQuery = query;
      const assignedId = String(query.$or[0].tournament);
      const fallbackIds = new Set(query.$or[1]._id.$in.map(String));
      const absentFieldOnly = query.$or[1].tournament.$exists === false;
      return [...mongooseRows, current.toObject(), legacy.toObject()].filter((match) =>
        match.status === "completed" && (
          String(match.tournament || "") === assignedId ||
          (!Object.prototype.hasOwnProperty.call(match, "tournament") && absentFieldOnly && fallbackIds.has(String(match._id)))
        ));
    },
  });

  try {
    await matchController._leaderboardTest.rebuildPointsTable(String(tournamentId));
    const teamA = tournament.pointsTable.find((row) => row.team === "A");
    const teamB = tournament.pointsTable.find((row) => row.team === "B");
    assert.equal(tournament.saved, true);
    assert.deepEqual(matchQuery.$or[0], { tournament: tournamentId });
    assert.deepEqual(matchQuery.$or[1].tournament, { $exists: false });
    assert.equal(teamA.played, 2);
    assert.equal(teamA.won, 1);
    assert.equal(teamA.lost, 1);
    assert.equal(teamB.played, 2);
    assert.equal(teamB.won, 1);
    assert.equal(teamB.lost, 1);
    assert.deepEqual(tournament.ambiguousLegacyMatchIds, [String(ambiguousId)]);
  } finally {
    Tournament.findById = originals.tournamentFindById;
    Tournament.find = originals.tournamentFind;
    Match.find = originals.matchFind;
  }
});

test("leaderboard excludes explicitly detached matches but retains legacy array-only matches", async () => {
  const detached = completedMatch("detached-match", [
    playerStats("detached-player", "Detached", { runs: 100, points: 100 }),
  ]);
  detached.tournament = null;
  const legacy = completedMatch("legacy-match", [
    playerStats("legacy-player", "Legacy", { runs: 12, points: 12 }),
  ]);
  const current = completedMatch("current-match", [
    playerStats("current-player", "Current", { runs: 18, points: 18 }),
  ]);
  current.tournament = "tournament-id";
  const ambiguous = completedMatch("ambiguous-match", [
    playerStats("ambiguous-player", "Ambiguous", { runs: 300, points: 300 }),
  ]);

  await withTournament([detached, legacy, current, ambiguous], async (tournament) => {
    const loaded = await matchController._leaderboardTest.loadTournamentMatches(
      tournament,
      matchController._leaderboardTest.metadataProjection,
    );
    assert.deepEqual(loaded.map((match) => match._id).sort(), ["current-match", "legacy-match"]);
    assert.deepEqual(
      matchController._leaderboardTest.calculatePlayerLeaderboards(loaded).overall.map((row) => row.playerId).sort(),
      ["current-player", "legacy-player"],
    );
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    const playerIds = result.overall.map((row) => row.playerId);
    assert.deepEqual(playerIds.sort(), ["current-player", "legacy-player"]);
    assert.equal(result.overall.some((row) => row.playerId === "ambiguous-player"), false);
  }, {
    ownerDocuments: [
      { _id: "tournament-id", matches: ["detached-match", "legacy-match", "current-match", "ambiguous-match"] },
      { _id: "another-tournament", matches: ["ambiguous-match"] },
    ],
  });
});

test("tournament leaderboard API rebuilds instead of returning a stale stored projection", async () => {
  const originalGet = matchController.getPlayerLeaderboards;
  let calls = 0;
  matchController.getPlayerLeaderboards = async (id) => {
    calls += 1;
    assert.equal(id, "tournament-id");
    return publishedLeaderboardResult({ overall: [{ playerId: "current", runs: 10 }] });
  };

  try {
    const response = responseRecorder();
    await tournamentController.getLeaderboards({ params: { id: "tournament-id" } }, response);
    assert.equal(calls, 1);
    assert.equal(response.body.leaderboards.overall[0].playerId, "current");
    assert.equal(response.body.publication.status, "published");

    matchController.getPlayerLeaderboards = async () => ({
      overall: [{ playerId: "calculated", runs: 12 }],
      publication: { status: "skipped", reason: "invalid-source-markers" },
    });
    const skippedResponse = responseRecorder();
    await tournamentController.getLeaderboards({ params: { id: "tournament-id" } }, skippedResponse);
    assert.equal(skippedResponse.statusCode, 200);
    assert.equal(skippedResponse.body.leaderboards.overall[0].playerId, "calculated");
    assert.equal(skippedResponse.body.publication.status, "skipped");
  } finally {
    matchController.getPlayerLeaderboards = originalGet;
  }
});

test("manual leaderboard rebuild reports skipped publication and rebuild failure accurately", async () => {
  const originalRebuild = matchController.rebuildPlayerLeaderboards;
  try {
    matchController.rebuildPlayerLeaderboards = async () => ({
      overall: [{ playerId: "player-a", runs: 10 }],
      publication: { status: "skipped", reason: "invalid-source-markers" },
    });
    const skippedResponse = responseRecorder();
    await tournamentController.rebuildLeaderboards({ params: { id: "tournament-id" } }, skippedResponse);
    assert.equal(skippedResponse.statusCode, 202);
    assert.equal(skippedResponse.body.success, true);
    assert.equal(skippedResponse.body.publication.status, "skipped");
    assert.equal(skippedResponse.body.leaderboards.overall[0].runs, 10);

    matchController.rebuildPlayerLeaderboards = async () => ({
      publication: { status: "failed", reason: "rebuild-failed" },
    });
    const failedResponse = responseRecorder();
    await tournamentController.rebuildLeaderboards({ params: { id: "tournament-id" } }, failedResponse);
    assert.equal(failedResponse.statusCode, 503);
    assert.equal(failedResponse.body.success, false);
    assert.equal(failedResponse.body.publication.status, "failed");
  } finally {
    matchController.rebuildPlayerLeaderboards = originalRebuild;
  }
});

test("a completed match with a tournament reference is recovered when missing from the match array", async () => {
  const orphan = {
    ...completedMatch(new mongoose.Types.ObjectId().toString(), [
      playerStats("player-orphan", "Orphan", { runs: 27, points: 27 }),
    ]),
    tournament: "tournament-id",
  };

  await withTournament([], async () => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    assert.equal(result.overall[0].playerId, "player-orphan");
    assert.equal(result.overall[0].runs, 27);
  }, { queryMatches: [orphan] });
});

test("empty, absent, and partial statistics fall back to persisted innings without replacing valid statistics", async () => {
  const makeInnings = (playerId, runs) => ({
    batsmen: [{
      playerId,
      name: playerId,
      runs,
      balls: 12,
      fours: 2,
      sixes: 1,
      isOut: true,
    }],
    bowlers: [{
      playerId,
      name: playerId,
      wickets: 2,
      balls: 18,
      runs: 14,
      maidens: 0,
    }],
    commentary: [],
  });
  const missing = { _id: "missing", status: "completed", innings1: makeInnings("player-missing", 31) };
  const empty = { _id: "empty", status: "completed", statistics: { players: [] }, innings1: makeInnings("player-empty", 22) };
  const partial = { _id: "partial", status: "completed", statistics: { manOfTheMatch: { name: "Old" } }, innings1: makeInnings("player-partial", 24) };
  const valid = {
    _id: "valid",
    status: "completed",
    statistics: { players: [playerStats("player-valid", "Valid", { runs: 12, points: 12 })] },
    innings1: makeInnings("player-valid", 999),
  };
  const unknownDismissal = {
    _id: "unknown-dismissal",
    status: "completed",
    innings1: {
      batsmen: [{ playerId: "player-unknown-dismissal", name: "Unknown", runs: 31, balls: 15, fours: 3, sixes: 1 }],
      bowlers: [],
    },
  };
  const legacyWithoutId = {
    _id: "legacy-without-player-id",
    status: "completed",
    innings1: {
      batsmen: [{
        _id: "generated-batter-row-id",
        name: "Legacy Alex",
        runs: 90,
        balls: 30,
        fours: 8,
        sixes: 2,
        isOut: true,
      }],
      bowlers: [],
    },
  };

  await withTournament([missing, empty, partial, valid, unknownDismissal, legacyWithoutId], async () => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    const runsById = Object.fromEntries(result.overall.map((player) => [player.playerId, player.runs]));
    assert.deepEqual(runsById, {
      "player-missing": 31,
      "player-empty": 22,
      "player-partial": 24,
      "player-valid": 12,
      "player-unknown-dismissal": 31,
    });
    assert.equal(result.average.some((player) => player.playerId === "player-unknown-dismissal"), false);
    assert.equal(result.overall.some((player) => player.playerId === "generated-batter-row-id"), false);
  });
});

test("malformed legacy innings reject the rebuild without persisting a partial projection", async () => {
  await withTournament([{
    _id: "malformed",
    status: "completed",
    statistics: { players: [] },
    innings1: { batsmen: "not-an-array", bowlers: [] },
  }], async (tournament, updateAttempts) => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    assert.equal(result.publication.status, "failed");
    assert.equal(result.publication.reason, "rebuild-failed");
    assert.equal(updateAttempts(), 0);
    assert.equal(tournament.playerLeaderboardRevision, 0);
    assert.equal(tournament.playerLeaderboards.overall[0].playerId, "stale");
  });
});

test("batting and bowling averages use their own denominators and sort directions", async () => {
  const match = completedMatch("averages", [
    playerStats("better-bat", "Better bat", { runs: 40, outs: 2, wickets: 3, runsConceded: 30, points: 40 }),
    playerStats("better-bowl", "Better bowl", { runs: 50, outs: 5, wickets: 1, runsConceded: 20, points: 50 }),
    playerStats("unknown-outs", "Unknown outs", { runs: 30, points: 30, outs: undefined }),
  ]);
  delete match.statistics.players[2].outs;

  await withTournament([match], async () => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    assert.deepEqual(result.average.map((player) => [player.playerId, player.average]), [
      ["better-bat", 20],
      ["better-bowl", 10],
    ]);
    assert.deepEqual(result.bowlingAverage.map((player) => [player.playerId, player.bowlingAverage]), [
      ["better-bat", 10],
      ["better-bowl", 20],
    ]);
    assert.equal(result.average.some((player) => player.playerId === "unknown-outs"), false);
  });
});

test("a stale concurrent rebuild cannot overwrite a newer revision and retries from current source", async () => {
  const match = completedMatch("concurrent", [
    playerStats("player-a", "A", { runs: 10, points: 10 }),
  ]);
  await withTournament([match], async (tournament, updateAttempts) => {
    const originalUpdateOne = Tournament.updateOne;
    let updateCount = 0;
    Tournament.updateOne = async (filter, update) => {
      updateCount += 1;
      if (updateCount === 1) {
        tournament.playerLeaderboardRevision = 1;
        tournament.playerLeaderboards = { overall: [{ playerId: "newer", runs: 25 }] };
        match.statistics.players[0].runs = 25;
        match.statistics.players[0].points = 25;
        return { matchedCount: 0 };
      }
      return originalUpdateOne(filter, update);
    };

    try {
      const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
      assert.equal(result.overall[0].runs, 25);
      assert.equal(tournament.playerLeaderboards.overall[0].runs, 25);
      assert.equal(updateAttempts(), 1);
    } finally {
      Tournament.updateOne = originalUpdateOne;
    }
  });
});

test("a source mutation after publication is detected, invalidated, and rebuilt", async () => {
  const match = completedMatch("mutate-after-publication", [
    playerStats("player-a", "A", { runs: 10, points: 10 }),
  ]);
  let mutated = false;
  await withTournament([match], async (tournament) => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    assert.equal(result.publication.status, "published");
    assert.equal(result.overall[0].runs, 25);
    assert.equal(tournament.playerLeaderboards.overall[0].runs, 25);
    assert.equal(tournament.playerLeaderboardRevision, 2);
    assert.notEqual(tournament.playerLeaderboardSourceHash, "");
  }, {
    onMatchQuery: (queryNumber) => {
      if (queryNumber !== 3 || mutated) return;
      mutated = true;
      match.__v += 1;
      match.updatedAt = new Date("2024-01-02T00:00:00.000Z");
      match.statistics.players[0].runs = 25;
      match.statistics.players[0].points = 25;
    },
  });
});

test("missing or invalid source markers never validate a cached projection", async () => {
  const match = completedMatch("without-source-markers", [
    playerStats("player-a", "A", { runs: 10, points: 10 }),
  ]);
  const previousHash = matchController._leaderboardTest.sourceHashForMatches([match]);
  delete match.__v;
  delete match.updatedAt;
  assert.equal(matchController._leaderboardTest.sourceHashForMatches([match]), null);

  await withTournament([match], async (tournament) => {
    tournament.playerLeaderboards = {
      overall: [{ playerId: "player-a", runs: 999 }],
      sixes: [], fours: [], strike: [], economy: [], average: [], bowlingAverage: [],
    };
    tournament.playerLeaderboardSourceHash = previousHash;
    match.statistics.players[0].runs = 25;
    match.statistics.players[0].points = 25;

    const result = await matchController.getPlayerLeaderboards("tournament-id");
    assert.equal(result.overall[0].runs, 25);
    assert.equal(result.publication.status, "skipped");
    assert.equal(result.publication.reason, "invalid-source-markers");
    assert.equal(tournament.playerLeaderboardRevision, 0);
    assert.equal(tournament.playerLeaderboardSourceHash, previousHash);
  });

  for (const invalidMarkers of [
    [{ ...completedMatch("bad-version"), __v: -1 }],
    [{ ...completedMatch("string-version"), __v: "0" }],
    [{ ...completedMatch("bad-date"), updatedAt: "not-a-date" }],
    [{ ...completedMatch("missing-date"), updatedAt: undefined }],
  ]) {
    assert.equal(matchController._leaderboardTest.sourceHashForMatches(invalidMarkers), null);
  }
});

test("invalid source markers return calculated leaderboard values without publishing them", async () => {
  const match = completedMatch("invalid-markers", [
    playerStats("player-a", "Alex", { runs: 37, points: 40 }),
  ]);
  delete match.__v;

  await withTournament([match], async (tournament, updateAttempts) => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    assert.equal(result.publication.status, "skipped");
    assert.equal(result.publication.reason, "invalid-source-markers");
    assert.equal(result.overall[0].runs, 37);
    assert.equal(updateAttempts(), 0);
    assert.equal(tournament.playerLeaderboardRevision, 0);
    assert.equal(tournament.playerLeaderboardSourceHash, "");
    assert.equal(tournament.playerLeaderboards.overall[0].playerId, "stale");
  });
});

test("non-persistent leaderboard rebuilds are explicitly marked calculated", async () => {
  const match = completedMatch("calculated-only", [
    playerStats("player-a", "Alex", { runs: 19, points: 19 }),
  ]);

  await withTournament([match], async (_tournament, updateAttempts) => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id", { persist: false });
    assert.equal(result.publication.status, "calculated");
    assert.equal(result.publication.reason, "persistence-disabled");
    assert.equal(result.overall[0].runs, 19);
    assert.equal(updateAttempts(), 0);
  });
});

test("source changes keep publication retries bounded and fail closed at exhaustion", async () => {
  const match = completedMatch("always-changing", [
    playerStats("player-a", "A", { runs: 1, points: 1 }),
  ]);
  await withTournament([match], async (tournament, updateAttempts) => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    assert.equal(result.publication.status, "failed");
    assert.equal(result.publication.reason, "source-changed-during-rebuild");
    assert.equal(tournament.playerLeaderboardRevision, 3);
    assert.equal(tournament.playerLeaderboardSourceHash, "");
    assert.equal(updateAttempts(), 6);
  }, {
    onMatchQuery: (queryNumber) => {
      if (queryNumber % 3 !== 0) return;
      match.__v += 1;
      match.updatedAt = new Date(match.updatedAt.getTime() + 1000);
      match.statistics.players[0].runs += 1;
      match.statistics.players[0].points += 1;
    },
  });
});

test("metadata rebuild scans and aggregates every match in a larger tournament", async () => {
  const matches = Array.from({ length: 1000 }, (_, index) =>
    completedMatch(`large-${index}`, [playerStats("player-a", "A", { runs: 1, points: 1 })]));
  const selectedFields = [];
  const queriedFilters = [];
  await withTournament(matches, async () => {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    assert.equal(result.overall[0].runs, 1000);
    assert.equal(selectedFields.length, 3);
    assert.ok(selectedFields.every((fields) => fields.includes("updatedAt") && fields.includes("__v")));
    assert.ok(selectedFields.every((fields) => !/commentary|events/.test(fields)));
    assert.ok(queriedFilters.every((query) => query.status === "completed" && Array.isArray(query.$or)));
    assert.ok(queriedFilters.every((query) => !Object.prototype.hasOwnProperty.call(query, "limit")));
  }, {
    onMatchQuery: (_queryNumber, query) => {
      queriedFilters.push(query);
    },
    onMatchSelect: (fields) => selectedFields.push(fields),
  });
});

test("fresh leaderboard reads use narrow match metadata and avoid rebuilding unchanged projections", async () => {
  const match = completedMatch("fresh", [playerStats("player-a", "A", { runs: 10, points: 10 })]);
  const projection = {
    overall: [], sixes: [], fours: [], strike: [], economy: [], average: [], bowlingAverage: [],
  };
  let selectedFields = "";
  const originalFindById = Tournament.findById;
  const originalTournamentFind = Tournament.find;
  const originalMatchFind = Match.find;
  const sourceHash = matchController._leaderboardTest.sourceHashForMatches([match]);
  Tournament.findById = () => ({
    select() {
      return this;
    },
    lean: async () => ({
      _id: "tournament-id",
      matches: [match._id],
      playerLeaderboards: projection,
      playerLeaderboardSourceHash: sourceHash,
    }),
  });
  Tournament.find = () => ({
    select() { return this; },
    lean: async () => [{ _id: "tournament-id", matches: [match._id] }],
  });
  Match.find = () => ({
    select(fields) {
      selectedFields = fields;
      return this;
    },
    lean: async () => [match],
  });

  try {
    const result = await matchController.getPlayerLeaderboards("tournament-id");
    assert.equal(result.overall, projection.overall);
    assert.equal(result.publication.status, "published");
    assert.equal(result.publication.cached, true);
    assert.match(selectedFields, /updatedAt/);
    assert.match(selectedFields, /__v/);
    assert.doesNotMatch(selectedFields, /innings|events|commentary/);
    assert.match(matchController._leaderboardTest.dataProjection, /statistics\.players/);
    assert.doesNotMatch(matchController._leaderboardTest.dataProjection, /events|commentary/);
  } finally {
    Tournament.findById = originalFindById;
    Tournament.find = originalTournamentFind;
    Match.find = originalMatchFind;
  }
});

test("stale leaderboard reads rebuild and publish a complete current projection", async () => {
  const match = completedMatch("stale", [playerStats("player-a", "A", { runs: 18, points: 18 })]);
  await withTournament([match], async (tournament) => {
    const result = await matchController.getPlayerLeaderboards("tournament-id");
    assert.equal(result.overall[0].runs, 18);
    assert.equal(tournament.playerLeaderboardRevision, 1);
    assert.equal(tournament.playerLeaderboardSourceHash, matchController._leaderboardTest.sourceHashForMatches([match]));
    assert.equal(matchController._leaderboardTest.hasCompleteLeaderboardProjection(tournament.playerLeaderboards), true);
  });
});

test("failed leaderboard reads do not write partial projections", async () => {
  const originalFindById = Tournament.findById;
  const originalMatchFind = Match.find;
  const originalUpdateOne = Tournament.updateOne;
  let writes = 0;
  Tournament.findById = () => ({
    select() {
      return this;
    },
    lean: async () => ({ _id: "tournament-id", matches: [], playerLeaderboardRevision: 0 }),
  });
  Match.find = () => ({
    select() {
      return this;
    },
    lean: async () => {
      throw new Error("local mocked query failure");
    },
  });
  Tournament.updateOne = async () => {
    writes += 1;
    return { matchedCount: 1 };
  };

  try {
    const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
    assert.equal(result.publication.status, "failed");
    assert.equal(result.publication.reason, "rebuild-failed");
    assert.equal(writes, 0);
  } finally {
    Tournament.findById = originalFindById;
    Match.find = originalMatchFind;
    Tournament.updateOne = originalUpdateOne;
  }
});

test("a failed atomic projection write leaves the previous complete projection intact", async () => {
  await withTournament([], async (tournament) => {
    const originalUpdateOne = Tournament.updateOne;
    Tournament.updateOne = async () => {
      throw new Error("local mocked write failure");
    };

    try {
      const result = await matchController.rebuildPlayerLeaderboards("tournament-id");
      assert.equal(result.publication.status, "failed");
      assert.equal(result.publication.reason, "rebuild-failed");
      assert.equal(tournament.playerLeaderboardRevision, 0);
      assert.equal(tournament.playerLeaderboardSourceHash, "");
      assert.deepEqual(tournament.playerLeaderboards, { overall: [{ playerId: "stale", runs: 999 }] });
    } finally {
      Tournament.updateOne = originalUpdateOne;
    }
  });
});

test("finisher points count no-balls as faced, exclude wides, and use only batter runs", () => {
  const noBall = matchController.computeMatchStatistics({
    innings1: {
      batsmen: [playerStats("batter", "Batter", { runs: 6, balls: 3 })],
      bowlers: [],
      commentary: [
        { batterId: "batter", batterName: "Batter", extraType: "noBall", batsmanRuns: 6, runs: 7 },
        { batterId: "batter", batterName: "Batter", batsmanRuns: 0, runs: 0 },
        { batterId: "batter", batterName: "Batter", batsmanRuns: 0, runs: 0 },
      ],
    },
  });
  const noBallByes = matchController.computeMatchStatistics({
    innings1: {
      batsmen: [playerStats("batter", "Batter", { runs: 0, balls: 3 })],
      bowlers: [],
      commentary: [
        { batterId: "batter", batterName: "Batter", extraType: "noBall", batsmanRuns: 0, runs: 20 },
        { batterId: "batter", batterName: "Batter", batsmanRuns: 0, runs: 0 },
        { batterId: "batter", batterName: "Batter", batsmanRuns: 0, runs: 0 },
      ],
    },
  });
  const wide = matchController.computeMatchStatistics({
    innings1: {
      batsmen: [playerStats("batter", "Batter", { runs: 6, balls: 3 })],
      bowlers: [],
      commentary: [
        { batterId: "batter", batterName: "Batter", batsmanRuns: 6, runs: 6 },
        { batterId: "batter", batterName: "Batter", batsmanRuns: 0, runs: 0 },
        { batterId: "batter", batterName: "Batter", batsmanRuns: 0, runs: 0 },
        { batterId: "batter", batterName: "Batter", extraType: "wide", runs: 1 },
      ],
    },
  });

  assert.equal(noBall.players[0].points, 14);
  assert.equal(noBallByes.players[0].points, 0);
  assert.equal(wide.players[0].points, 14);
});

test("completed-match derived rebuild refreshes the tournament leaderboard projection", async () => {
  const originalPointsRebuild = matchController.rebuildPointsTable;
  const originalLeaderboardRebuild = matchController.rebuildPlayerLeaderboards;
  const originalPlayerRebuild = playerController.rebuildAllPlayerStats;
  const rebuiltTournamentIds = [];
  matchController.rebuildPointsTable = async () => {};
  matchController.rebuildPlayerLeaderboards = async (id) => {
    rebuiltTournamentIds.push(id);
    return {};
  };
  playerController.rebuildAllPlayerStats = async () => true;

  try {
    liveScoringTest.scheduleDerivedRebuilds(
      { tournament: "tournament-id" },
      { refreshAggregates: true },
    );
    await liveScoringTest.waitForDerivedRebuilds();
    assert.deepEqual(rebuiltTournamentIds, ["tournament-id"]);
  } finally {
    matchController.rebuildPointsTable = originalPointsRebuild;
    matchController.rebuildPlayerLeaderboards = originalLeaderboardRebuild;
    playerController.rebuildAllPlayerStats = originalPlayerRebuild;
  }
});

test("completed-match derived rebuild logs a false player-statistics outcome", async () => {
  const originalPlayerRebuild = playerController.rebuildAllPlayerStats;
  const originalConsoleError = console.error;
  const errors = [];
  playerController.rebuildAllPlayerStats = async () => false;
  console.error = (...args) => errors.push(args);

  try {
    liveScoringTest.scheduleDerivedRebuilds({}, { refreshAggregates: true });
    await liveScoringTest.waitForDerivedRebuilds();
    assert.ok(errors.some(([message]) => message === "Post-score player-statistics rebuild returned failure"));
  } finally {
    playerController.rebuildAllPlayerStats = originalPlayerRebuild;
    console.error = originalConsoleError;
  }
});
