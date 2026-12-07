"use strict";

const mongoose = require("mongoose");

// The MongoDB _id index is the global uniqueness boundary for match-assignment
// operation IDs. Records are deliberately retained after Match deletion.
const matchOperationSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  operationType: {
    type: String,
    enum: ["match-create", "match-reassign", "match-detach"],
    required: true,
  },
  requestHash: { type: String, required: true, select: false },
  // Older Match documents used insertion-order JSON hashing. Keep that hash
  // private as a compatibility alias when adopting their create operation.
  compatibleRequestHashes: { type: [String], default: [], select: false },
  // Immutable hashes accepted for create identity, captured at initial ledger
  // reservation. Later Match edits cannot broaden replay identity.
  creationIdentityHashes: { type: [String], default: [], select: false },
  matchId: { type: mongoose.Schema.Types.ObjectId, required: true, ref: "Match" },
  sourceTournamentId: { type: mongoose.Schema.Types.ObjectId, ref: "Tournament", default: null },
  destinationTournamentId: { type: mongoose.Schema.Types.ObjectId, ref: "Tournament", default: null },
  status: {
    type: String,
    enum: ["pending", "creating", "deleting", "completed", "deleted", "uncertain", "failed"],
    required: true,
  },
  // A state token fences create persistence and Match deletion against each
  // other. It is intentionally private and has no automatic expiry.
  stateToken: { type: String, default: "", select: false },
  stateAction: { type: String, enum: ["", "create-write", "match-delete"], default: "", select: false },
  resumeStatus: {
    type: String,
    enum: ["pending", "creating", "deleting", "completed", "deleted", "uncertain", "failed", ""],
    default: "",
    select: false,
  },
  stateVersion: { type: Number, min: 0, default: 0 },
  claimStatus: {
    type: String,
    enum: ["not-required", "pending", "released", "release-pending", "unknown"],
    default: "not-required",
    required: true,
  },
  terminalCode: { type: String, default: "", select: false },
}, {
  timestamps: true,
  versionKey: false,
  collection: "match_operation_ledger",
});

module.exports = mongoose.models.MatchOperation || mongoose.model("MatchOperation", matchOperationSchema);
