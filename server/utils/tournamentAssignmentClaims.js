"use strict";

const { randomUUID } = require("crypto");
const { Tournament } = require("../models/other");

const WRITE_CONCERN = Object.freeze({ w: "majority" });
const processInstanceId = randomUUID();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const normalizeId = (value) => value == null || value === "" ? null : String(value).trim();
const uniqueTournamentIds = (operation) => [...new Set([
  normalizeId(operation.sourceTournamentId),
  normalizeId(operation.destinationTournamentId),
].filter(Boolean))].sort();

const assignmentOperation = (input) => {
  if (!UUID_PATTERN.test(String(input.operationId || ""))) {
    const error = new Error("A valid assignment operation ID is required");
    error.code = "TOURNAMENT_ASSIGNMENT_OPERATION_ID_REQUIRED";
    throw error;
  }
  const operation = {
    operationId: String(input.operationId).toLowerCase(),
    operationType: input.operationType,
    matchId: normalizeId(input.matchId),
    sourceTournamentId: normalizeId(input.sourceTournamentId),
    destinationTournamentId: normalizeId(input.destinationTournamentId),
    acquiredAt: new Date(),
    ownerInstanceId: processInstanceId,
    ownerProcessId: process.pid,
    state: "acquired",
  };
  if (!["create", "reassign", "detach"].includes(operation.operationType)) {
    const error = new Error("Invalid assignment operation type");
    error.code = "TOURNAMENT_ASSIGNMENT_OPERATION_TYPE_INVALID";
    throw error;
  }
  return operation;
};

const claimFilter = (tournamentId, operationId) => ({
  _id: tournamentId,
  "assignmentClaims.operationId": { $ne: operationId },
  "assignmentLifecycle.status": { $ne: "deleting" },
  $or: [
    { activeMatchAssignmentClaims: 0 },
    { activeMatchAssignmentClaims: { $exists: false } },
  ],
});

const loadTournamentWithClaims = async (tournamentId) => Tournament.findById(tournamentId)
  .select("+assignmentClaims +activeMatchAssignmentClaims")
  .lean();

const isClaimForOperation = (tournament, operationId) =>
  (Array.isArray(tournament?.assignmentClaims) ? tournament.assignmentClaims : [])
    .some((claim) => claim.operationId === operationId);

const resultIsAcknowledged = (result) => result?.acknowledged === true;

const coordinationError = (message, code, operation, extra = {}) => {
  const error = new Error(message);
  error.code = code;
  error.operation = operation;
  Object.assign(error, extra);
  return error;
};

const updateClaimState = async (operation, state, claimedTournamentIds = uniqueTournamentIds(operation)) => {
  const failures = [];
  for (const tournamentId of claimedTournamentIds) {
    try {
      const result = await Tournament.updateOne(
        { _id: tournamentId, assignmentClaims: { $elemMatch: { operationId: operation.operationId } } },
        { $set: { "assignmentClaims.$.state": state } },
        { writeConcern: WRITE_CONCERN },
      );
      if (!resultIsAcknowledged(result) || result.matchedCount !== 1) {
        failures.push(tournamentId);
      } else if (result.modifiedCount === 0) {
        const rows = await findAssignmentOperationClaims(operation.operationId);
        const currentClaim = rows.find((claim) => claim.tournamentId === tournamentId);
        if (currentClaim?.state !== state) failures.push(tournamentId);
      } else if (result.modifiedCount !== 1) {
        failures.push(tournamentId);
      }
    } catch {
      failures.push(tournamentId);
    }
  }
  if (failures.length) {
    throw coordinationError(
      "Assignment operation state could not be confirmed",
      "TOURNAMENT_ASSIGNMENT_STATE_UPDATE_FAILED",
      operation,
      { failedTournamentIds: failures },
    );
  }
};

const releaseOperationClaims = async (operation, claimedTournamentIds = uniqueTournamentIds(operation)) => {
  const failures = [];
  for (const tournamentId of claimedTournamentIds) {
    try {
      const result = await Tournament.updateOne(
        { _id: tournamentId, assignmentClaims: { $elemMatch: { operationId: operation.operationId } } },
        { $pull: { assignmentClaims: { operationId: operation.operationId } } },
        { writeConcern: WRITE_CONCERN },
      );
      if (!resultIsAcknowledged(result)) {
        failures.push(tournamentId);
        continue;
      }
      if (result.matchedCount === 1 && result.modifiedCount === 1) continue;
      if (result.matchedCount !== 0) {
        failures.push(tournamentId);
        continue;
      }

      // A repeated release is safe only when this exact operation is already
      // absent. A missing Tournament also means its guarded deletion won.
      const current = await loadTournamentWithClaims(tournamentId);
      if (current && isClaimForOperation(current, operation.operationId)) failures.push(tournamentId);
    } catch {
      failures.push(tournamentId);
    }
  }

  if (failures.length) {
    try { await updateClaimState(operation, "release-pending"); } catch { /* the durable claim remains the recovery record */ }
    throw coordinationError(
      "Assignment claim release could not be confirmed",
      "TOURNAMENT_ASSIGNMENT_CLAIM_RELEASE_FAILED",
      operation,
      { failedTournamentIds: [...new Set(failures)] },
    );
  }
};

const findAssignmentOperationClaims = async (operationId) => {
  const rows = await Tournament.find({ "assignmentClaims.operationId": operationId })
    .select("_id +assignmentClaims")
    .lean();
  return rows.flatMap((tournament) => (tournament.assignmentClaims || [])
    .filter((claim) => claim.operationId === operationId)
    .map((claim) => ({ tournamentId: String(tournament._id), ...claim })));
};

const acquireTournamentAssignmentClaims = async (input) => {
  const operation = assignmentOperation(input);
  const tournamentIds = uniqueTournamentIds(operation);
  if (tournamentIds.length === 0) {
    return {
      operation,
      claimedTournamentIds: [],
      markState: async () => {},
      release: async () => {},
    };
  }

  const acquired = [];
  for (const tournamentId of tournamentIds) {
    const record = { ...operation };
    try {
      let result;
      try {
        result = await Tournament.updateOne(
          claimFilter(tournamentId, operation.operationId),
          { $push: { assignmentClaims: record } },
          { writeConcern: WRITE_CONCERN },
        );
      } catch (error) {
        if (error?.name === "CastError" || error?.name === "ValidationError") throw error;
        throw coordinationError(
          "Assignment claim acquisition outcome is unknown",
          "TOURNAMENT_ASSIGNMENT_CLAIM_OUTCOME_UNKNOWN",
          operation,
          { uncertain: true, tournamentId, cause: error },
        );
      }
      if (!resultIsAcknowledged(result)) {
        throw coordinationError(
          "Assignment claim acquisition was not acknowledged",
          "TOURNAMENT_ASSIGNMENT_CLAIM_OUTCOME_UNKNOWN",
          operation,
          { uncertain: true, tournamentId },
        );
      }
      if (result.matchedCount === 1 && result.modifiedCount === 1) {
        acquired.push(tournamentId);
        continue;
      }
      if (result.matchedCount !== 0 || result.modifiedCount !== 0) {
        throw coordinationError(
          "Assignment claim acquisition returned an unexpected result",
          "TOURNAMENT_ASSIGNMENT_CLAIM_OUTCOME_UNKNOWN",
          operation,
          { uncertain: true, tournamentId },
        );
      }

      let current;
      try {
        current = await loadTournamentWithClaims(tournamentId);
      } catch (error) {
        throw coordinationError(
          "Assignment claim result could not be reconciled",
          "TOURNAMENT_ASSIGNMENT_CLAIM_OUTCOME_UNKNOWN",
          operation,
          { uncertain: true, tournamentId, cause: error },
        );
      }
      if (!current) {
        if (tournamentId === operation.sourceTournamentId && tournamentId !== operation.destinationTournamentId) {
          // The old source is already gone and cannot accept a new assignment.
          // Its ID remains in the operation record, but no source claim exists.
          continue;
        }
        throw coordinationError("Tournament not found", "TOURNAMENT_NOT_FOUND", operation, { tournamentId });
      }
      if (isClaimForOperation(current, operation.operationId)) {
        throw coordinationError(
          "This assignment operation is already active and must be reconciled before retrying",
          "TOURNAMENT_ASSIGNMENT_OPERATION_IN_PROGRESS",
          operation,
          { uncertain: true, tournamentId },
        );
      }
      if (current.assignmentLifecycle?.status === "deleting") {
        throw coordinationError(
          "Tournament deletion is in progress",
          "TOURNAMENT_DELETION_IN_PROGRESS",
          operation,
          { tournamentId },
        );
      }
      if (Number(current.activeMatchAssignmentClaims || 0) !== 0) {
        throw coordinationError(
          "Legacy assignment claims must be reconciled before assigning a match",
          "TOURNAMENT_ASSIGNMENT_GUARD_INVALID",
          operation,
          { tournamentId },
        );
      }
      throw coordinationError(
        "Tournament assignment claim could not be acquired",
        "TOURNAMENT_ASSIGNMENT_CLAIM_NOT_ACQUIRED",
        operation,
        { tournamentId },
      );
    } catch (error) {
      if (error.uncertain || error.code === "TOURNAMENT_ASSIGNMENT_OPERATION_IN_PROGRESS") {
        error.operation = operation;
        error.uncertain = true;
        error.acquiredTournamentIds = [...acquired, error.tournamentId].filter(Boolean);
        throw error;
      }

      // Only release claims this invocation confirmed acquiring.
      if (acquired.length) {
        const failure = await releaseClaimIds(operation, acquired);
        if (failure.length) {
          throw coordinationError(
            "Assignment was not started, but partial claim release is pending",
            "TOURNAMENT_ASSIGNMENT_CLAIM_RELEASE_FAILED",
            operation,
            { failedTournamentIds: failure, cause: error },
          );
        }
      }
      throw error;
    }
  }

  return {
    operation,
    claimedTournamentIds: [...acquired],
    markState: (state) => updateClaimState(operation, state, acquired),
    release: () => releaseOperationClaims(operation, acquired),
  };
};

const releaseClaimIds = async (operation, tournamentIds) => {
  const failures = [];
  for (const tournamentId of tournamentIds) {
    try {
      const result = await Tournament.updateOne(
        { _id: tournamentId, assignmentClaims: { $elemMatch: { operationId: operation.operationId } } },
        { $pull: { assignmentClaims: { operationId: operation.operationId } } },
        { writeConcern: WRITE_CONCERN },
      );
      if (!resultIsAcknowledged(result)) {
        failures.push(tournamentId);
        continue;
      }
      if (result.matchedCount === 1 && result.modifiedCount === 1) continue;
      if (result.matchedCount !== 0) {
        failures.push(tournamentId);
        continue;
      }
      const current = await loadTournamentWithClaims(tournamentId);
      if (current && isClaimForOperation(current, operation.operationId)) failures.push(tournamentId);
    } catch {
      failures.push(tournamentId);
    }
  }
  return failures;
};

module.exports = {
  acquireTournamentAssignmentClaims,
  findAssignmentOperationClaims,
  isAssignmentOperationId: (value) => UUID_PATTERN.test(String(value || "")),
  newAssignmentOperationId: randomUUID,
  processInstanceId,
};
