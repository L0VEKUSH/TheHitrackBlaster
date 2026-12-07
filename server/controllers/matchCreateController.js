"use strict";

const { createHash } = require("crypto");
const mongoose = require("mongoose");
const Match = require("../models/Match");
const claims = require("../utils/tournamentAssignmentClaims");
const ledger = require("../utils/matchOperationLedger");
const { serializeMatch } = require("../services/matchSerializer");

const canonicalObjectId = (value) => value == null
  ? null
  : /^[0-9a-f]{24}$/i.test(String(value))
    ? String(new mongoose.Types.ObjectId(String(value)))
    : String(value);

const assignmentResponse = (operation, status, extra = {}) => ({
  status,
  operationId: operation.operationId,
  operationType: operation.operationType,
  matchId: operation.matchId,
  sourceTournamentId: null,
  destinationTournamentId: operation.destinationTournamentId,
  ...extra,
});

const knownMatchWriteFailure = (error) => [
  "ValidationError", "CastError", "VersionError", "DocumentNotFoundError",
].includes(error?.name) || error?.code === 11000;

const selectedLean = async (query, selection) => {
  const selected = query && typeof query.select === "function" ? query.select(selection) : query;
  return selected && typeof selected.lean === "function" ? selected.lean() : selected;
};

const createMatch = async (req, res) => {
  let assignmentClaims = null;
  let operation = null;
  let ledgerReserved = false;
  let createWriteLease = null;
  let writeStarted = false;
  let savedMatch = null;
  let matchId = null;
  let createData = null;

  const sendExistingOperation = async (record) => {
    let outcome;
    try {
      outcome = await ledger.reconcileCreateOperation(operation.operationId);
    } catch {
      return res.status(202).json({
        success: false,
        code: "MATCH_CREATE_OUTCOME_UNKNOWN",
        operationId: operation.operationId,
        matchId: String(matchId),
        operation: ledger.publicOperation(record),
        assignmentCoordination: assignmentResponse(operation, "write-outcome-unknown"),
        message: "The create operation exists but its result could not be confirmed. Do not start another create; reconcile this operation ID.",
      });
    }

    if (outcome.kind === "completed") {
      const current = outcome.record;
      const pending = ["pending", "release-pending", "unknown"].includes(current.claimStatus);
      return res.status(pending ? 202 : 201).json({
        success: true,
        match: serializeMatch(outcome.match),
        operation: ledger.publicOperation(current),
        associationStatus: outcome.match.tournament ? "authoritative" : "not-affected",
        assignmentCoordination: assignmentResponse(operation,
          current.claimStatus === "released" ? "released" :
            current.claimStatus === "not-required" ? "not-required" : "release-pending"),
        idempotentReplay: true,
        ...(pending ? { message: "Match creation is confirmed; assignment coordination remains pending. Do not create the match again." } : {}),
      });
    }
    if (outcome.kind === "deleted") {
      return res.status(410).json({
        success: false,
        code: "MATCH_CREATE_OPERATION_DELETED",
        operationId: operation.operationId,
        matchId: String(matchId),
        operation: ledger.publicOperation(outcome.record),
        message: "This create operation completed and its Match was deleted. Replaying it will not recreate the Match.",
      });
    }
    if (outcome.kind === "failed") {
      const releasePending = !["released", "not-required"].includes(outcome.record.claimStatus);
      return res.status(releasePending ? 202 : 409).json({
        success: false,
        code: outcome.record.terminalCode || "MATCH_CREATE_OPERATION_FAILED",
        operationId: operation.operationId,
        matchId: String(matchId),
        operation: ledger.publicOperation(outcome.record),
        assignmentCoordination: assignmentResponse(operation, releasePending ? "release-pending" : "released"),
        message: releasePending
          ? "This create operation failed, but its assignment claim release remains pending. Reconcile this operation before retrying."
          : "This create operation reached a confirmed terminal failure. Review it before starting a new operation.",
      });
    }
    if (outcome.kind === "conflict") {
      return res.status(409).json({
        success: false,
        code: "MATCH_OPERATION_ID_CONFLICT",
        operationId: operation.operationId,
        matchId: String(matchId),
        message: "This operation ID is bound to inconsistent Match metadata and needs reconciliation.",
      });
    }
    return res.status(202).json({
      success: false,
      code: "MATCH_CREATE_OUTCOME_PENDING",
      operationId: operation.operationId,
      matchId: String(matchId),
      operation: ledger.publicOperation(outcome.record || record),
      assignmentCoordination: assignmentResponse(operation, "write-outcome-unknown"),
      message: "This create operation is pending or uncertain. Do not create another operation; reconcile it using this operation ID.",
    });
  };

  const releaseCurrentClaims = async (state) => {
    if (!assignmentClaims) return false;
    await assignmentClaims.markState(state);
    await assignmentClaims.release();
    assignmentClaims = null;
    return true;
  };

  try {
    const allowed = ledger.MATCH_CREATE_REQUEST_FIELDS;
    createData = {};
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(req.body, key)) createData[key] = req.body[key];
    }
    createData.status = "upcoming";
    createData.phase = "upcoming";
    const operationId = String(req.body.assignmentOperationId || "").toLowerCase();
    if (!claims.isAssignmentOperationId(operationId)) {
      return res.status(400).json({
        success: false,
        code: "TOURNAMENT_ASSIGNMENT_OPERATION_ID_REQUIRED",
        message: "A stable assignment operation ID is required to create a match",
      });
    }

    matchId = new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));
    const legacyRequestHash = createHash("sha256").update(JSON.stringify(createData)).digest("hex");
    const prepared = await ledger.prepareMatchCreatePayload(createData, ledger.MATCH_CREATE_HASH_FIELDS);
    createData = prepared.data;
    const requestHash = prepared.requestHash;
    const legacyCanonicalHash = ledger.canonicalMatchCreateRequestHash(createData);
    operation = {
      operationId,
      operationType: "create",
      matchId: String(matchId),
      sourceTournamentId: null,
      destinationTournamentId: createData.tournament ? canonicalObjectId(createData.tournament) : null,
    };
    const descriptor = {
      operationId,
      operationType: "match-create",
      requestHash,
      compatibleRequestHashes: [...new Set([legacyRequestHash, legacyCanonicalHash]
        .filter((hash) => hash !== requestHash))],
      matchId,
      sourceTournamentId: null,
      destinationTournamentId: operation.destinationTournamentId,
      claimStatus: operation.destinationTournamentId ? "pending" : "not-required",
    };

    const prior = await selectedLean(Match.findById(matchId), "+creationOperationId +creationRequestHash");
    if (prior && (prior.creationOperationId !== operationId ||
        !ledger.createRequestHashesMatch(
          { requestHash: prior.creationRequestHash },
          descriptor,
        ))) {
      return res.status(409).json({
        success: false,
        code: prior.creationOperationId === operationId
          ? "ASSIGNMENT_OPERATION_PAYLOAD_CONFLICT"
          : "ASSIGNMENT_OPERATION_ID_CONFLICT",
        operationId,
        message: "The deterministic Match ID is already associated with a different operation or payload.",
      });
    }

    const reservation = await ledger.reserveMatchOperation({
      ...descriptor,
      ...(prior?.creationRequestHash && prior.creationRequestHash !== requestHash
        ? { compatibleRequestHashes: [...new Set([...(descriptor.compatibleRequestHashes || []), prior.creationRequestHash])] }
        : {}),
      ...(prior ? { initialStatus: "completed" } : {}),
    });
    ledgerReserved = true;
    if (!reservation.created) return sendExistingOperation(reservation.record);
    if (prior) return sendExistingOperation(reservation.record);

    createData._id = matchId;
    createData.creationOperationId = operationId;
    createData.creationRequestHash = requestHash;
    createWriteLease = await ledger.beginCreateWrite(operationId);
    if (!createWriteLease.acquired) {
      const current = createWriteLease.record || await ledger.loadMatchOperation(operationId);
      if (current) return sendExistingOperation(current);
      const stateError = new Error("Create operation state could not be confirmed");
      stateError.code = "MATCH_OPERATION_OUTCOME_UNKNOWN";
      stateError.uncertain = true;
      stateError.operation = operation;
      throw stateError;
    }

    const alreadyClaimed = await claims.findAssignmentOperationClaims(operationId);
    if (alreadyClaimed.length) {
      await ledger.markCreateWriteUncertain(operationId, createWriteLease.token, "pending");
      return res.status(202).json({
        success: false,
        operationId,
        matchId: String(matchId),
        operation: ledger.publicOperation(await ledger.loadMatchOperation(operationId)),
        assignmentCoordination: assignmentResponse(operation, "write-outcome-unknown", {
          activeTournamentIds: [...new Set(alreadyClaimed.map((claim) => claim.tournamentId))],
        }),
        message: "This operation already has active assignment claims. Do not submit another operation; reconcile its owner and Match state.",
      });
    }

    if (createData.tournament) {
      assignmentClaims = await claims.acquireTournamentAssignmentClaims(operation);
    }

    writeStarted = true;
    try {
      savedMatch = await Match.create(createData);
    } catch (error) {
      if (error?.code !== 11000) throw error;
      let duplicate = null;
      try {
        duplicate = await selectedLean(Match.findById(matchId), "+creationOperationId +creationRequestHash");
      } catch { /* keep the write outcome and any claim unresolved */ }
      if (duplicate?.creationOperationId === operationId &&
          ledger.createRequestHashesMatch(
            { requestHash: duplicate.creationRequestHash },
            descriptor,
          )) {
        savedMatch = duplicate;
        await ledger.finishCreateWrite(operationId, createWriteLease.token, "completed", assignmentClaims ? "pending" : "not-required");
        if (assignmentClaims) {
          await releaseCurrentClaims("match-write-confirmed");
          await ledger.markOperationClaimStatus(operationId, "released");
        }
        const current = await ledger.loadMatchOperation(operationId);
        const pending = ["pending", "release-pending", "unknown"].includes(current?.claimStatus);
        return res.status(pending ? 202 : 201).json({
          success: true,
          match: serializeMatch(savedMatch),
          operation: ledger.publicOperation(current),
          associationStatus: savedMatch.tournament ? "authoritative" : "not-affected",
          assignmentCoordination: assignmentResponse(operation, pending ? "release-pending" : "released"),
          idempotentReplay: true,
        });
      }
      if (duplicate) {
        if (assignmentClaims) await releaseCurrentClaims("write-failed");
        await ledger.finishCreateWrite(operationId, createWriteLease.token, "failed",
          operation.destinationTournamentId ? "released" : "not-required", "ASSIGNMENT_OPERATION_ID_CONFLICT");
        return res.status(409).json({
          success: false,
          code: "ASSIGNMENT_OPERATION_ID_CONFLICT",
          operationId,
          message: "The deterministic Match ID is already owned by another operation.",
        });
      }
      const uncertain = new Error("Duplicate Match write could not be reconciled");
      uncertain.code = "MATCH_CREATE_OUTCOME_UNKNOWN";
      uncertain.uncertain = true;
      throw uncertain;
    }

    await ledger.finishCreateWrite(operationId, createWriteLease.token, "completed", assignmentClaims ? "pending" : "not-required");
    if (assignmentClaims) {
      try {
        await releaseCurrentClaims("match-write-confirmed");
        await ledger.markOperationClaimStatus(operationId, "released");
      } catch (error) {
        try { await ledger.markOperationClaimStatus(operationId, "release-pending"); } catch { /* GET reconciliation repairs this from active claims */ }
        console.error("Tournament assignment claim release is pending after match creation", error.code || "unknown");
      }
    }

    const current = await ledger.loadMatchOperation(operationId);
    const coordinationPending = ["pending", "release-pending", "unknown"].includes(current?.claimStatus);
    const response = {
      success: true,
      match: serializeMatch(savedMatch),
      operation: ledger.publicOperation(current),
      associationStatus: createData.tournament ? "authoritative" : "not-affected",
      assignmentCoordination: assignmentResponse(operation,
        coordinationPending ? "release-pending" :
          createData.tournament ? "released" : "not-required"),
    };
    if (coordinationPending) {
      return res.status(202).json({
        ...response,
        message: "Match creation is confirmed; operation or assignment coordination remains pending. Do not create the match again.",
      });
    }
    return res.status(201).json(response);
  } catch (error) {
    const activeOperation = error.operation || operation;
    if (savedMatch) {
      let reconciled = null;
      try { reconciled = await ledger.reconcileCreateOperation(operation?.operationId); } catch { /* keep the saved operation blocked */ }
      if (reconciled?.kind === "deleted") {
        let releasePending = false;
        if (assignmentClaims) {
          try {
            await assignmentClaims.markState("match-write-confirmed");
            await assignmentClaims.release();
            assignmentClaims = null;
            await ledger.markOperationClaimStatus(operation.operationId, "released");
          } catch {
            releasePending = true;
            try { await ledger.markOperationClaimStatus(operation.operationId, "release-pending"); } catch { /* keep both durable records for reconciliation */ }
          }
        }
        const current = await ledger.loadMatchOperation(operation.operationId).catch(() => reconciled.record);
        return res.status(releasePending ? 202 : 410).json({
          success: false,
          code: "MATCH_CREATE_OPERATION_DELETED",
          operationId: operation.operationId,
          matchId: String(matchId),
          operation: ledger.publicOperation(current),
          assignmentCoordination: assignmentResponse(activeOperation, releasePending ? "release-pending" : "released"),
          message: releasePending
            ? "The Match is deleted and tombstoned, but its assignment claim release remains pending. Reconcile this operation before retrying."
            : "The Match was deleted before create completion could be reported. This operation is tombstoned and cannot recreate it.",
        });
      }
      if (reconciled?.kind === "completed" && assignmentClaims) {
        try {
          await releaseCurrentClaims("match-write-confirmed");
          await ledger.markOperationClaimStatus(operation.operationId, "released");
        } catch {
          try { await ledger.markOperationClaimStatus(operation.operationId, "release-pending"); } catch { /* durable claims remain for reconciliation */ }
        }
      }
      let current = await ledger.loadMatchOperation(operation?.operationId).catch(() => null);
      let claimsPending = !current || !["released", "not-required"].includes(current.claimStatus);
      let operationPending = !current || current.status !== "completed";
      if (reconciled?.kind !== "completed") {
        try { await ledger.markOperationUncertain(operation?.operationId, assignmentClaims ? "pending" : "unknown"); } catch { /* leave unresolved record and claims fail-closed */ }
        current = await ledger.loadMatchOperation(operation?.operationId).catch(() => current);
        claimsPending = !current || !["released", "not-required"].includes(current.claimStatus);
        operationPending = !current || current.status !== "completed";
      }
      const pendingMessage = "Match creation was observed, but operation or assignment coordination remains unconfirmed. Do not create it again; reconcile using this operation ID.";
      const successBody = {
        success: true,
        operationId: operation?.operationId || null,
        matchId: operation?.matchId || String(savedMatch._id),
        match: serializeMatch(savedMatch),
        operation: current ? ledger.publicOperation(current) : null,
        associationStatus: savedMatch.tournament ? "authoritative" : "not-affected",
        assignmentCoordination: assignmentResponse(activeOperation, claimsPending ? "write-outcome-unknown" : "released"),
      };
      if (operationPending || claimsPending) {
        successBody.assignmentCoordination.status = operationPending
          ? "write-outcome-unknown"
          : "release-pending";
        return res.status(202).json({ ...successBody, message: pendingMessage });
      }
      return res.status(201).json({ ...successBody, idempotentReplay: true });
    }
    if (error.code === "MATCH_OPERATION_TRANSITION_CONFLICT" && !writeStarted) {
      const current = await ledger.loadMatchOperation(operation?.operationId).catch(() => null);
      if (current) return sendExistingOperation(current);
    }
    if (error.code === "MATCH_OPERATION_ID_CONFLICT") {
      return res.status(409).json({ success: false, code: error.code, operationId: operation?.operationId, message: error.message });
    }
    if (error.code === "MATCH_OPERATION_OUTCOME_UNKNOWN" || error.code === "MATCH_OPERATION_UPDATE_UNKNOWN") {
      return res.status(202).json({
        success: false,
        operationId: operation?.operationId || error.operation?.operationId || null,
        matchId: operation?.matchId || error.operation?.matchId || (matchId ? String(matchId) : null),
        operation: await ledger.loadMatchOperation(operation?.operationId).then(ledger.publicOperation).catch(() => null),
        assignmentCoordination: assignmentResponse(activeOperation, "write-outcome-unknown"),
        message: "Operation identity or status could not be confirmed. Do not start another create; reconcile using this operation ID.",
      });
    }

    let releaseFailed = error.code === "TOURNAMENT_ASSIGNMENT_CLAIM_RELEASE_FAILED";
    if (error.uncertain) {
      if (assignmentClaims) {
        try { await assignmentClaims.markState("write-outcome-unknown"); } catch { /* retain the durable claim */ }
      }
      if (createWriteLease?.acquired) {
        try { await ledger.markCreateWriteUncertain(operation?.operationId, createWriteLease.token, assignmentClaims ? "pending" : "unknown"); }
        catch { /* retain the create fence and assignment claims */ }
      } else if (ledgerReserved && operation) {
        try { await ledger.markOperationUncertain(operation.operationId, assignmentClaims ? "pending" : "unknown"); }
        catch { /* preserve the reserved operation */ }
      }
      return res.status(202).json({
        success: false,
        operationId: operation?.operationId || activeOperation?.operationId || null,
        matchId: operation?.matchId || activeOperation?.matchId || (matchId ? String(matchId) : null),
        operation: await ledger.loadMatchOperation(operation?.operationId).then(ledger.publicOperation).catch(() => null),
        assignmentCoordination: assignmentResponse(activeOperation, writeStarted ? "write-outcome-unknown" : "claim-outcome-unknown"),
        message: writeStarted
          ? "Match persistence could not be confirmed. Do not create a new operation; reconcile using this operation ID."
          : "Create coordination could not be confirmed. Do not create a new operation; reconcile using this operation ID.",
      });
    }

    if (writeStarted && !knownMatchWriteFailure(error)) {
      if (assignmentClaims) {
        try { await assignmentClaims.markState("write-outcome-unknown"); } catch { /* keep the durable claim */ }
      }
      if (createWriteLease?.acquired) {
        try {
          await ledger.markCreateWriteUncertain(operation?.operationId, createWriteLease.token,
            assignmentClaims ? "pending" : "unknown");
        } catch { /* keep the create fence and any assignment claims */ }
      }
      return res.status(202).json({
        success: false,
        operationId: operation?.operationId,
        matchId: operation?.matchId,
        operation: await ledger.loadMatchOperation(operation?.operationId).then(ledger.publicOperation).catch(() => null),
        assignmentCoordination: assignmentResponse(activeOperation, "write-outcome-unknown"),
        message: "Match persistence could not be confirmed. Do not start another operation; reconcile this operation ID.",
      });
    }

    if (assignmentClaims && writeStarted) {
      try { await releaseCurrentClaims("write-failed"); } catch { releaseFailed = true; }
    } else if (assignmentClaims) {
      try { await assignmentClaims.release(); assignmentClaims = null; } catch { releaseFailed = true; }
    }

    if (ledgerReserved && operation) {
      try {
        const claimStatus = releaseFailed ? "release-pending" : operation.destinationTournamentId
          ? assignmentClaims ? "pending" : "released"
          : "not-required";
        if (createWriteLease?.acquired) {
          await ledger.finishCreateWrite(operation.operationId, createWriteLease.token, "failed", claimStatus,
            error.code || error.name || "MATCH_CREATE_FAILED");
        } else {
          await ledger.markOperationFailed(operation.operationId, error.code || "MATCH_CREATE_FAILED", claimStatus);
        }
      } catch { /* a pending ledger record blocks unsafe retry */ }
    }
    if (releaseFailed) {
      return res.status(202).json({
        success: false,
        operationId: operation?.operationId || activeOperation?.operationId,
        matchId: operation?.matchId || activeOperation?.matchId,
        operation: await ledger.loadMatchOperation(operation?.operationId).then(ledger.publicOperation).catch(() => null),
        assignmentCoordination: assignmentResponse(activeOperation, "release-pending"),
        message: "Match creation was not confirmed, but assignment cleanup remains pending. Reconcile before retrying.",
      });
    }
    if (["TOURNAMENT_ASSIGNMENT_GUARD_INVALID", "TOURNAMENT_DELETION_IN_PROGRESS", "TOURNAMENT_ASSIGNMENT_CLAIM_NOT_ACQUIRED"].includes(error.code)) {
      return res.status(409).json({ success: false, code: error.code, message: error.message });
    }
    if (error.code === "TOURNAMENT_NOT_FOUND") return res.status(404).json({ success: false, message: "Tournament not found" });
    if (error.code === "TOURNAMENT_ASSIGNMENT_OPERATION_ID_REQUIRED") return res.status(400).json({ success: false, code: error.code, message: error.message });
    if (error.name === "ValidationError" || error.name === "CastError") return res.status(400).json({ success: false, message: error.message });
    console.error("Unable to create Match", error.code || error.name || "unknown");
    return res.status(500).json({ success: false, message: "Unable to create match" });
  }
};

module.exports = createMatch;
