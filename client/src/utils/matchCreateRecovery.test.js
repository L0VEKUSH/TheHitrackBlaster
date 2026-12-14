import test from "node:test";
import assert from "node:assert/strict";
import { classifyMatchCreateResponse } from "./matchUpdateOutcome.js";
import {
  classifyMatchCreateOperationStatus,
  clearPendingMatchCreate,
  createSubmissionBlocked,
  discardUnreservedMatchCreate,
  pendingMatchCreateStorageKey,
  persistPendingMatchCreate,
  readPendingMatchCreate,
  reconcilePendingMatchCreate,
} from "./matchCreateRecovery.js";

const operationId = "11111111-1111-4111-8111-111111111111";
const adminA = "64a100000000000000000001";
const adminB = "64a100000000000000000002";
const memoryStorage = () => {
  const values = new Map();
  return {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
    values,
  };
};

test("create 202 classifier reads the server's top-level operation and Match IDs", () => {
  const result = classifyMatchCreateResponse({
    status: 202,
    data: {
      success: false,
      operationId,
      matchId: "0123456789abcdef01234567",
      operation: { status: "uncertain", operationId, matchId: "0123456789abcdef01234567" },
    },
  });
  assert.equal(result.kind, "uncertain");
  assert.equal(result.operationId, operationId);
  assert.equal(result.matchId, "0123456789abcdef01234567");
  assert.equal(result.blockResubmission, true);
});

test("create 202 classifier still accepts the nested saved-Match response shape", () => {
  const result = classifyMatchCreateResponse({
    status: 202,
    data: {
      success: true,
      operation: { status: "completed", operationId, matchId: "match-nested" },
      match: { _id: "match-nested", tournament: "tournament-a" },
      assignmentCoordination: { status: "release-pending" },
    },
  });
  assert.equal(result.kind, "partial");
  assert.equal(result.confirmedSaved, true);
  assert.equal(result.operationId, operationId);
  assert.equal(result.matchId, "match-nested");
  assert.equal(result.blockResubmission, true);
});

test("pending create state restores after reload without storing form data or credentials", () => {
  const storage = memoryStorage();
  persistPendingMatchCreate({ operationId, matchId: "0123456789abcdef01234567" }, adminA, storage);
  const restored = readPendingMatchCreate(adminA, storage);
  assert.equal(restored.kind, "pending");
  assert.equal(restored.operation.operationId, operationId);
  assert.equal(restored.operation.matchId, "0123456789abcdef01234567");
  const raw = storage.getItem(pendingMatchCreateStorageKey(adminA));
  assert.doesNotMatch(raw, /teamA|password|token|credential/i);
  assert.equal(createSubmissionBlocked(restored), true);
});

test("status reconciliation distinguishes terminal results from failures and not-found", async () => {
  const pending = { operationId, matchId: "match-1" };
  const completed = await reconcilePendingMatchCreate(pending, async () => ({
    status: 200,
    data: { operation: { operationId, matchId: "match-1", status: "completed", claimStatus: "released" } },
  }));
  assert.deepEqual(completed, {
    kind: "terminal", status: "completed", operationId, matchId: "match-1", claimStatus: "released",
  });
  const claimsPending = classifyMatchCreateOperationStatus({
    data: { operation: { operationId, matchId: "match-1", status: "completed", claimStatus: "release-pending" } },
  });
  assert.equal(claimsPending.kind, "unresolved");
  assert.equal(claimsPending.status, "completed-coordination-pending");
  const deleted = classifyMatchCreateOperationStatus({ data: { operation: { operationId, matchId: "match-1", status: "deleted", claimStatus: "released" } } });
  assert.equal(deleted.kind, "terminal");
  assert.equal(deleted.status, "deleted");
  const deletedWithClaimsPending = classifyMatchCreateOperationStatus({
    data: { operation: { operationId, matchId: "match-1", status: "deleted", claimStatus: "release-pending" } },
  });
  assert.equal(deletedWithClaimsPending.kind, "unresolved");
  assert.equal(deletedWithClaimsPending.status, "deleted-coordination-pending");
  const contradictoryTombstone = classifyMatchCreateOperationStatus({
    status: 409,
    data: { code: "MATCH_OPERATION_CONFLICT", operation: { operationId, matchId: "match-1", status: "deleted", claimStatus: "released" } },
  });
  assert.equal(contradictoryTombstone.kind, "unresolved");
  assert.equal(contradictoryTombstone.status, "conflict");
  const missing = await reconcilePendingMatchCreate(pending, async () => ({
    status: 404,
    data: { code: "MATCH_OPERATION_NOT_FOUND", operation: { operationId, status: "not-found" } },
  }));
  assert.equal(missing.kind, "retryable");
  assert.equal(missing.status, "not-found");
  assert.equal(createSubmissionBlocked(missing), false);
  const retryable = classifyMatchCreateOperationStatus({
    status: 202,
    data: {
      retryable: true,
      operation: { operationId, status: "pending", claimStatus: "pending" },
    },
  });
  assert.equal(retryable.kind, "retryable");
  assert.equal(retryable.operationId, operationId);
  assert.equal(createSubmissionBlocked(retryable), false, "only a server-confirmed tokenless reservation allows same-ID retry");
  const untrustedRetryable = classifyMatchCreateOperationStatus({
    status: 404,
    data: { retryable: true, operation: { operationId, status: "not-found" } },
  });
  assert.equal(untrustedRetryable.kind, "unresolved");
  assert.equal(untrustedRetryable.status, "not-found");
  const failed = await reconcilePendingMatchCreate(pending, async () => { throw new Error("offline"); });
  assert.equal(failed.kind, "unresolved");
  assert.equal(failed.status, "unavailable");
});

test("pending state blocks a new operation and clears only after a confirmed terminal result", () => {
  const storage = memoryStorage();
  persistPendingMatchCreate({ operationId }, adminA, storage);
  const restored = readPendingMatchCreate(adminA, storage);
  assert.equal(createSubmissionBlocked(restored), true);
  assert.equal(clearPendingMatchCreate(adminA, operationId, "pending", storage), false);
  assert.equal(readPendingMatchCreate(adminA, storage).operation.operationId, operationId);
  assert.equal(clearPendingMatchCreate(adminA, operationId, "completed", storage), true);
  assert.equal(readPendingMatchCreate(adminA, storage).kind, "none");
});

test("malformed and old persisted state remain blocked for manual reconciliation", () => {
  const storage = memoryStorage();
  storage.setItem(pendingMatchCreateStorageKey(adminA), "not-json");
  const malformed = readPendingMatchCreate(adminA, storage);
  assert.equal(malformed.kind, "invalid");
  assert.equal(createSubmissionBlocked(malformed), true);

  persistPendingMatchCreate({ operationId, createdAt: "2020-01-01T00:00:00.000Z" }, adminA, storage);
  const stale = readPendingMatchCreate(adminA, storage, Date.now());
  assert.equal(stale.kind, "pending");
  assert.equal(stale.stale, true);
  assert.equal(createSubmissionBlocked(stale), true);
});

test("administrator recovery is isolated across logout and account changes in one browser", () => {
  const storage = memoryStorage();
  persistPendingMatchCreate({ operationId }, adminA, storage);

  // Logout does not erase the first administrator's unresolved operation.
  assert.equal(readPendingMatchCreate("", storage).kind, "unavailable");
  assert.equal(readPendingMatchCreate(adminB, storage).kind, "none");
  assert.equal(createSubmissionBlocked(readPendingMatchCreate(adminB, storage)), false);

  // Logging back in as the original administrator restores and protects the same ID.
  const returned = readPendingMatchCreate(adminA, storage);
  assert.equal(returned.kind, "pending");
  assert.equal(returned.operation.operationId, operationId);
  assert.equal(createSubmissionBlocked(returned), true);
});

test("missing or malformed administrator identity fails closed without deleting pending state", () => {
  const storage = memoryStorage();
  persistPendingMatchCreate({ operationId }, adminA, storage);
  assert.equal(readPendingMatchCreate(null, storage).kind, "unavailable");
  assert.equal(readPendingMatchCreate("admin@example.com", storage).kind, "unavailable");
  assert.throws(() => persistPendingMatchCreate({ operationId }, null, storage));
  assert.equal(readPendingMatchCreate(adminA, storage).kind, "pending");
});

test("Axios 404 MATCH_OPERATION_NOT_FOUND unlocks retry with same operationId while 503/network stays blocked", async () => {
  const storage = memoryStorage();
  persistPendingMatchCreate({ operationId }, adminA, storage);

  // Axios rejects on HTTP 404 with error.response populated
  const axios404 = Object.assign(new Error("Request failed with status code 404"), {
    response: {
      status: 404,
      data: { success: false, code: "MATCH_OPERATION_NOT_FOUND", operation: { operationId, status: "not-found" } },
    },
  });
  const notFound = await reconcilePendingMatchCreate({ operationId }, async () => { throw axios404; });
  assert.equal(notFound.kind, "retryable");
  assert.equal(notFound.status, "not-found");
  assert.equal(notFound.operationId, operationId);
  assert.equal(createSubmissionBlocked(notFound), false);

  // Discarding is permitted ONLY for confirmed not-found, never for unavailable/pending
  assert.equal(discardUnreservedMatchCreate(adminA, operationId, "unavailable", storage), false);
  assert.equal(discardUnreservedMatchCreate(adminA, operationId, "pending", storage), false);
  assert.equal(readPendingMatchCreate(adminA, storage).kind, "pending");
  assert.equal(discardUnreservedMatchCreate(adminA, operationId, "not-found", storage), true);
  assert.equal(readPendingMatchCreate(adminA, storage).kind, "none");

  // Network error or 503 remains unresolved & unavailable (never discarded)
  persistPendingMatchCreate({ operationId }, adminA, storage);
  const axios503 = Object.assign(new Error("Service Unavailable"), {
    response: { status: 503, data: { code: "MATCH_OPERATION_RECONCILIATION_UNAVAILABLE" } },
  });
  const unavailable503 = await reconcilePendingMatchCreate({ operationId }, async () => { throw axios503; });
  assert.equal(unavailable503.kind, "unresolved");
  assert.equal(unavailable503.status, "unavailable");
  const timeoutErr = await reconcilePendingMatchCreate({ operationId }, async () => { throw new Error("timeout of 15000ms exceeded"); });
  assert.equal(timeoutErr.kind, "unresolved");
  assert.equal(timeoutErr.status, "unavailable");
});

test("reload while pending restores operationId and recovers an existing completed match", async () => {
  const storage = memoryStorage();
  persistPendingMatchCreate({ operationId }, adminA, storage);

  // Simulated reload reads pending state and blocks new unrelated creates
  const restored = readPendingMatchCreate(adminA, storage);
  assert.equal(restored.kind, "pending");
  assert.equal(restored.operation.operationId, operationId);
  assert.equal(createSubmissionBlocked(restored), true);

  // Reconciliation finds that backend already created the match
  const recovered = await reconcilePendingMatchCreate(restored.operation, async () => ({
    status: 200,
    data: {
      success: true,
      operation: { operationId, matchId: "64a100000000000000000099", status: "completed", claimStatus: "not-required" },
      match: { _id: "64a100000000000000000099" },
    },
  }));
  assert.equal(recovered.kind, "terminal");
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.matchId, "64a100000000000000000099");
  assert.equal(clearPendingMatchCreate(adminA, operationId, recovered.status, storage), true);
  assert.equal(readPendingMatchCreate(adminA, storage).kind, "none");
});
