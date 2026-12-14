"use strict";

const mongoose = require("mongoose");
const Match = require("../models/Match");
const claims = require("../utils/tournamentAssignmentClaims");
const ledger = require("../utils/matchOperationLedger");

const deterministicMatchIdForOperation = (operationId) =>
  new mongoose.Types.ObjectId(operationId.replace(/-/g, "").slice(0, 24));

exports.getMatchOperation = async (req, res) => {
  const operationId = String(req.params.operationId || "").toLowerCase();
  if (!claims.isAssignmentOperationId(operationId)) {
    return res.status(400).json({ success: false, code: "INVALID_OPERATION_ID", message: "Invalid operation ID" });
  }

  try {
    const current = await ledger.loadMatchOperation(operationId);
    if (!current) {
      const deterministicId = deterministicMatchIdForOperation(operationId);
      const existingMatch = await Match.findOne({
        $or: [{ _id: deterministicId }, { creationOperationId: operationId }],
      })
        .select("_id tournament creationOperationId")
        .lean();

      if (existingMatch) {
        if (existingMatch.creationOperationId && existingMatch.creationOperationId !== operationId) {
          return res.status(409).json({
            success: false,
            code: "MATCH_OPERATION_CONFLICT",
            operation: { operationId, matchId: String(existingMatch._id), status: "conflict", claimStatus: "unknown" },
            message: "The deterministic Match ID belongs to a different operation.",
          });
        }
        const activeClaims = await claims.findAssignmentOperationClaims(operationId);
        const claimStatus = activeClaims.length
          ? "release-pending"
          : existingMatch.tournament ? "released" : "not-required";
        const recoveredOp = {
          operationId,
          operationType: "match-create",
          matchId: String(existingMatch._id),
          sourceTournamentId: null,
          destinationTournamentId: existingMatch.tournament ? String(existingMatch.tournament) : null,
          status: "completed",
          claimStatus,
        };
        if (claimStatus === "release-pending") {
          return res.status(202).json({
            success: true,
            operation: recoveredOp,
            match: { _id: String(existingMatch._id) },
            message: "The Match exists, but assignment claim release remains pending.",
          });
        }
        return res.json({
          success: true,
          operation: recoveredOp,
          match: { _id: String(existingMatch._id) },
        });
      }

      return res.status(404).json({
        success: false,
        code: "MATCH_OPERATION_NOT_FOUND",
        operation: { operationId, status: "not-found" },
        matchExists: false,
        message: "No durable operation record or Match was found for this operation ID.",
      });
    }

    let outcome = null;
    if (current.operationType === "match-create") {
      outcome = await ledger.reconcileCreateOperation(operationId);
    }
    const record = outcome?.record || current;
    const publicRecord = ledger.publicOperation(record);
    if (outcome?.kind === "conflict") {
      return res.status(409).json({
        success: false,
        code: "MATCH_OPERATION_CONFLICT",
        operation: publicRecord,
        message: "The operation record does not agree with the persisted Match. Operator reconciliation is required.",
      });
    }
    if (["pending", "uncertain", "creating", "deleting"].includes(outcome?.kind || record.status)) {
      const retryableReservation = outcome?.kind === "pending" &&
        outcome.record?.status === "pending" && !outcome.record?.stateToken && !outcome.match;
      return res.status(202).json({
        success: false,
        operation: publicRecord,
        retryable: retryableReservation,
        message: retryableReservation
          ? "No Match write lease or Match is present. Retry the same operation ID with the original payload; changed payloads remain a conflict."
          : "The operation remains pending or uncertain. Do not submit a new operation ID for this action.",
      });
    }

    return res.json({
      success: true,
      operation: publicRecord,
      match: outcome?.kind === "completed" ? { _id: String(outcome.match._id) } : null,
    });
  } catch (error) {
    console.error("Match operation reconciliation failed", error.code || error.name || "unknown");
    return res.status(503).json({
      success: false,
      code: "MATCH_OPERATION_RECONCILIATION_UNAVAILABLE",
      operation: { operationId, status: "uncertain" },
      message: "Operation status could not be reconciled. Keep the pending operation blocked and retry status checking later.",
    });
  }
};
