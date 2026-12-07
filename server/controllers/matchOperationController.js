"use strict";

const claims = require("../utils/tournamentAssignmentClaims");
const ledger = require("../utils/matchOperationLedger");

exports.getMatchOperation = async (req, res) => {
  const operationId = String(req.params.operationId || "").toLowerCase();
  if (!claims.isAssignmentOperationId(operationId)) {
    return res.status(400).json({ success: false, code: "INVALID_OPERATION_ID", message: "Invalid operation ID" });
  }

  try {
    const current = await ledger.loadMatchOperation(operationId);
    if (!current) {
      return res.status(404).json({
        success: false,
        code: "MATCH_OPERATION_NOT_FOUND",
        operation: { operationId, status: "not-found" },
        message: "No durable operation record is visible. This does not prove that an uncertain write never persisted; keep the operation blocked and reconcile it.",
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
      return res.status(202).json({
        success: false,
        operation: publicRecord,
        message: "The operation remains pending or uncertain. Do not submit a new operation ID for this action.",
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
