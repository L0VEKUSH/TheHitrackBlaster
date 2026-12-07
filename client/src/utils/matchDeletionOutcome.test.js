import test from "node:test";
import assert from "node:assert/strict";
import {
  applyMatchDeletionOutcomeToRows,
  canDeleteMatch,
  classifyMatchDeletionError,
  classifyMatchDeletionResponse,
  executeMatchDeletion,
  reconcileMatchDeletion,
} from "./matchDeletionOutcome.js";

const matchRows = [
  { _id: "match-1", tournament: { _id: "tournament-1" } },
  { _id: "match-2", tournament: null },
];

const response200 = (overrides = {}) => ({
  status: 200,
  data: {
    success: true,
    deleted: true,
    matchId: "match-1",
    affectedTournamentIds: ["tournament-1"],
    affectedTournamentIdsComplete: true,
    associationStatus: "cleaned",
    standings: { status: "rebuilt" },
    leaderboards: { status: "rebuilt", publication: { status: "published" } },
    playerStatistics: { status: "rebuilt" },
    ...overrides,
  },
});

const response202 = (overrides = {}) => ({
  status: 202,
  data: {
    success: true,
    deleted: true,
    matchId: "match-1",
    affectedTournamentIds: ["tournament-1"],
    affectedTournamentIdsComplete: true,
    associationStatus: "cleaned",
    standings: { status: "rebuilt" },
    leaderboards: { status: "not-affected", publication: null },
    playerStatistics: { status: "not-affected" },
    ...overrides,
  },
});

test("HTTP 200 confirms deletion, removes the row, and prevents a duplicate delete", () => {
  const outcome = classifyMatchDeletionResponse(response200(), "tournament-fallback");
  const rows = applyMatchDeletionOutcomeToRows(matchRows, "match-1", outcome);

  assert.equal(outcome.kind, "deleted");
  assert.equal(outcome.removeRow, true);
  assert.deepEqual(rows.map((match) => match._id), ["match-2"]);
  assert.equal(canDeleteMatch(rows, "match-1", "", new Set()), false);
  assert.match(outcome.message, /all reported tournament follow-up work completed/);
});

test("HTTP 202 with stale standings confirms deletion but keeps recovery status visible", () => {
  const outcome = classifyMatchDeletionResponse(response202({
    standings: { status: "stale" },
  }));

  assert.equal(outcome.kind, "deleted-pending");
  assert.equal(outcome.removeRow, true);
  assert.deepEqual(outcome.pending, ["points table"]);
  assert.match(outcome.message, /Do not delete the match again/);
});

test("HTTP 202 with pending leaderboard publication confirms deletion", () => {
  const outcome = classifyMatchDeletionResponse(response202({
    leaderboards: { status: "pending", publication: { status: "skipped", reason: "invalid-source-markers" } },
  }));

  assert.equal(outcome.kind, "deleted-pending");
  assert.equal(outcome.removeRow, true);
  assert.deepEqual(outcome.pending, ["player leaderboard"]);
});

test("HTTP 202 with pending association cleanup confirms deletion", () => {
  const outcome = classifyMatchDeletionResponse(response202({ associationStatus: "pending" }));

  assert.equal(outcome.kind, "deleted-pending");
  assert.equal(outcome.removeRow, true);
  assert.deepEqual(outcome.pending, ["tournament association cleanup"]);
});

test("HTTP 202 communicates that affected tournament IDs could not all be verified", () => {
  const outcome = classifyMatchDeletionResponse(response202({
    associationStatus: "pending",
    affectedTournamentIdsComplete: false,
  }));

  assert.equal(outcome.kind, "deleted-pending");
  assert.deepEqual(outcome.pending, [
    "tournament association cleanup",
    "affected tournament list verification",
  ]);
});

test("HTTP 202 reports every pending operation together", () => {
  const outcome = classifyMatchDeletionResponse(response202({
    associationStatus: "pending",
    standings: { status: "stale" },
    leaderboards: { status: "pending", publication: { status: "failed" } },
  }));

  assert.equal(outcome.kind, "deleted-pending");
  assert.equal(outcome.removeRow, true);
  assert.deepEqual(outcome.pending, [
    "tournament association cleanup",
    "points table",
    "player leaderboard",
  ]);
});

test("affected tournament IDs are deduplicated and fall back to the row association", () => {
  const outcome = classifyMatchDeletionResponse(response202({
    affectedTournamentIds: ["tournament-1", { _id: "tournament-2" }, "tournament-1"],
  }), "tournament-3");

  assert.deepEqual(outcome.tournamentIds, ["tournament-1", "tournament-2", "tournament-3"]);
});

test("an incomplete 202 without explicit deletion confirmation stays uncertain and blocks retry", () => {
  const outcome = classifyMatchDeletionResponse({ status: 202, data: { success: true } }, "tournament-1");

  assert.equal(outcome.kind, "uncertain");
  assert.equal(outcome.removeRow, false);
  assert.equal(outcome.blockRetry, true);
  assert.equal(outcome.needsReconciliation, true);
  assert.equal(canDeleteMatch(matchRows, "match-1", "", new Set(["match-1"])), false);
  assert.deepEqual(applyMatchDeletionOutcomeToRows(matchRows, "match-1", outcome), matchRows);
});

test("a confirmed 202 deletion with incomplete projection fields removes the row but does not claim cleanup", () => {
  const outcome = classifyMatchDeletionResponse({
    status: 202,
    data: { success: true, deleted: true, affectedTournamentIds: ["tournament-1"] },
  });

  assert.equal(outcome.kind, "deleted-incomplete");
  assert.equal(outcome.removeRow, true);
  assert.match(outcome.message, /follow-up status/);
});

test("inconsistent leaderboard publication metadata never becomes a fresh deletion status", () => {
  const outcome = classifyMatchDeletionResponse(response200({
    leaderboards: { status: "rebuilt", publication: { status: "skipped" } },
  }));

  assert.equal(outcome.kind, "deleted-incomplete");
  assert.equal(outcome.removeRow, true);
  assert.match(outcome.message, /follow-up status/);
});

test("a confirmed authorization rejection retains the row and allows a later retry", () => {
  const outcome = classifyMatchDeletionError({
    response: { status: 403, data: { success: false, message: "Admin access is required" } },
  });
  const rows = applyMatchDeletionOutcomeToRows(matchRows, "match-1", outcome);

  assert.equal(outcome.kind, "rejected");
  assert.equal(outcome.removeRow, false);
  assert.equal(canDeleteMatch(rows, "match-1", "", new Set()), true);
  assert.deepEqual(rows, matchRows);
});

test("a 409 concurrency response is reconciled before the row can be deleted again", async () => {
  let deleteAttempts = 0;
  const outcome = await executeMatchDeletion(
    async () => {
      deleteAttempts += 1;
      throw { response: { status: 409, data: { success: false, message: "Another update is in progress" } } };
    },
    async (id) => ({ status: 200, data: { success: true, match: { _id: id } } }),
    "match-1",
  );

  assert.equal(outcome.kind, "exists");
  assert.equal(deleteAttempts, 1);
  assert.equal(canDeleteMatch(matchRows, "match-1", "", new Set()), true);
});

test("DELETE 404 with deleted false does not confirm successful deletion and blocks retry pending GET reconciliation", () => {
  const outcome = classifyMatchDeletionError({
    response: { status: 404, data: { success: false, deleted: false } },
  });

  assert.equal(outcome.kind, "uncertain");
  assert.equal(outcome.removeRow, false);
  assert.equal(outcome.blockRetry, true);
  assert.equal(outcome.needsReconciliation, true);
  assert.deepEqual(applyMatchDeletionOutcomeToRows(matchRows, "match-1", outcome), matchRows);
});

test("HTTP 202 with pending player statistics confirms deletion and reports the pending work", () => {
  const outcome = classifyMatchDeletionResponse(response202({
    playerStatistics: { status: "pending", reason: "rebuild-failed" },
  }));

  assert.equal(outcome.kind, "deleted-pending");
  assert.equal(outcome.removeRow, true);
  assert.deepEqual(outcome.pending, ["player statistics"]);
  assert.match(outcome.message, /Do not delete the match again/);
});

test("a network failure is uncertain, retains and locks the row, then reconciliation unlocks an existing match", async () => {
  const outcome = classifyMatchDeletionError(new Error("offline"), "tournament-1");
  const rows = applyMatchDeletionOutcomeToRows(matchRows, "match-1", outcome);

  assert.equal(outcome.kind, "uncertain");
  assert.equal(outcome.removeRow, false);
  assert.equal(canDeleteMatch(rows, "match-1", "", new Set(["match-1"])), false);

  const reconciled = await reconcileMatchDeletion(async (id) => ({
    status: 200,
    data: { success: true, match: { _id: id, tournament: "tournament-1" } },
  }), "match-1");

  assert.equal(reconciled.kind, "exists");
  assert.equal(reconciled.removeRow, false);
  assert.equal(canDeleteMatch(rows, "match-1", "", new Set()), true);
});

test("GET 404 with explicit MATCH_NOT_FOUND removes the row after independent absence confirmation", async () => {
  const reconciled = await reconcileMatchDeletion(async () => {
    throw { response: { status: 404, data: { success: false, message: "Match not found", code: "MATCH_NOT_FOUND" } } };
  }, "match-1");

  assert.equal(reconciled.kind, "absent");
  assert.equal(reconciled.removeRow, true);
  assert.deepEqual(applyMatchDeletionOutcomeToRows(matchRows, "match-1", reconciled).map((match) => match._id), ["match-2"]);
});

test("GET 404 without a body retains and locks the row", async () => {
  const reconciled = await reconcileMatchDeletion(async () => ({ status: 404 }), "match-1");
  assert.equal(reconciled.kind, "uncertain");
  assert.equal(reconciled.removeRow, false);
  assert.equal(reconciled.blockRetry, true);
});

test("GET 404 with an unrelated code or message is not accepted as match absence", async () => {
  for (const data of [
    { success: false, code: "ROUTE_NOT_FOUND", message: "Route not found" },
    { success: false, message: "Match not found" },
  ]) {
    const reconciled = await reconcileMatchDeletion(async () => ({ status: 404, data }), "match-1");
    assert.equal(reconciled.kind, "uncertain");
    assert.equal(reconciled.removeRow, false);
  }
});

test("malformed JSON and non-JSON GET 404 responses are not proof of absence", async () => {
  for (const data of ["<html>not found</html>", "{invalid json", null, []]) {
    const reconciled = await reconcileMatchDeletion(async () => ({ status: 404, data }), "match-1");
    assert.equal(reconciled.kind, "uncertain");
    assert.equal(reconciled.removeRow, false);
  }
});

test("401 and 403 delete errors retain the row and do not claim deletion", () => {
  for (const status of [401, 403]) {
    const outcome = classifyMatchDeletionError({
      response: { status, data: { success: false, message: "Not authorized" } },
    });
    assert.equal(outcome.kind, "rejected");
    assert.equal(outcome.removeRow, false);
    assert.deepEqual(applyMatchDeletionOutcomeToRows(matchRows, "match-1", outcome), matchRows);
  }
});

test("a DELETE 404 is reconciled by GET and removes the row only with the explicit endpoint code", async () => {
  let deleteAttempts = 0;
  let getId = "";
  const outcome = await executeMatchDeletion(
    async () => {
      deleteAttempts += 1;
      throw { response: { status: 404, data: { success: false, deleted: false } } };
    },
    async (id) => {
      getId = id;
      throw { response: { status: 404, data: { success: false, code: "MATCH_NOT_FOUND" } } };
    },
    "match-1",
  );
  assert.equal(deleteAttempts, 1);
  assert.equal(getId, "match-1");
  assert.equal(outcome.kind, "absent");
  assert.equal(outcome.removeRow, true);
});

test("a DELETE 404 followed by an unrelated GET 404 remains uncertain and keeps the row", async () => {
  let deleteAttempts = 0;
  const outcome = await executeMatchDeletion(
    async () => {
      deleteAttempts += 1;
      throw { response: { status: 404, data: { success: false, deleted: false } } };
    },
    async () => ({ status: 404, data: { success: false, code: "ROUTE_NOT_FOUND" } }),
    "match-1",
  );
  assert.equal(deleteAttempts, 1);
  assert.equal(outcome.kind, "uncertain");
  assert.equal(outcome.removeRow, false);
  assert.equal(outcome.blockRetry, true);
});

test("failed reconciliation keeps the row locked and exposes a safe retry state check", async () => {
  const reconciled = await reconcileMatchDeletion(async () => { throw new Error("still offline"); }, "match-1");

  assert.equal(reconciled.kind, "uncertain");
  assert.equal(reconciled.removeRow, false);
  assert.equal(reconciled.blockRetry, true);
  assert.equal(reconciled.needsReconciliation, true);
  assert.equal(canDeleteMatch(matchRows, "match-1", "", new Set(["match-1"])), false);
});

test("the delete workflow reconciles malformed 202 responses without retrying DELETE", async () => {
  let deleteAttempts = 0;
  let lookupAttempts = 0;
  let uncertainNotice = null;
  const outcome = await executeMatchDeletion(
    async () => {
      deleteAttempts += 1;
      return { status: 202, data: { success: true } };
    },
    async (id) => {
      lookupAttempts += 1;
      return { status: 200, data: { success: true, match: { _id: id } } };
    },
    "match-1",
    "",
    (initialOutcome) => { uncertainNotice = initialOutcome; },
  );

  assert.equal(outcome.kind, "exists");
  assert.equal(uncertainNotice.kind, "uncertain");
  assert.equal(uncertainNotice.blockRetry, true);
  assert.equal(outcome.removeRow, false);
  assert.equal(deleteAttempts, 1);
  assert.equal(lookupAttempts, 1);
  assert.deepEqual(applyMatchDeletionOutcomeToRows(matchRows, "match-1", outcome), matchRows);
});

test("the delete workflow reconciles network failures and removes only after MATCH_NOT_FOUND", async () => {
  let deleteAttempts = 0;
  const outcome = await executeMatchDeletion(
    async () => {
      deleteAttempts += 1;
      throw new Error("offline");
    },
    async () => { throw { response: { status: 404, data: { success: false, code: "MATCH_NOT_FOUND" } } }; },
    "match-1",
  );

  assert.equal(outcome.kind, "absent");
  assert.equal(outcome.removeRow, true);
  assert.equal(deleteAttempts, 1);
  assert.deepEqual(applyMatchDeletionOutcomeToRows(matchRows, "match-1", outcome).map((match) => match._id), ["match-2"]);
});
