// server/controllers/tournamentController.js
const { Tournament } = require("../models/other");
const Match = require("../models/Match");
const matchController = require("./matchController");
const { serializeMatch } = require("../services/matchSerializer");
const { pick, validationStatus } = require("../utils/input");
const { sendInternalError } = require("../utils/controllerError");
const { buildLegacyOwnerIndex, matchReferenceId, resolveTournamentOwnership } = require("../utils/tournamentMatchOwnership");
const tournamentAssignmentClaims = require("../utils/tournamentAssignmentClaims");

const WRITABLE_FIELDS = [
  "name", "shortName", "logo", "type", "format", "rules", "startDate", "endDate",
  "host", "teams", "isActive", "isFeatured",
];
const POINT_FIELDS = ["team", "played", "won", "lost", "tied", "nr", "points", "nrr"];

exports.getTournaments = async (req, res) => {
  try {
    const { active, featured } = req.query;
    const query = {};
    if (active   !== undefined) query.isActive   = active   === "true";
    if (featured !== undefined) query.isFeatured = featured === "true";
    const tournaments = await Tournament.find(query).sort({ startDate: -1 }).lean();
    // Ownership must be resolved against all tournaments, even when this list
    // is filtered to active or featured entries.
    const ownershipTournaments = Object.keys(query).length
      ? await Tournament.find({}).select("_id matches").lean()
      : tournaments;
    const tournamentIds = tournaments.map((tournament) => tournament._id);
    const legacyOwners = buildLegacyOwnerIndex(ownershipTournaments);
    for (const tournament of tournaments) {
      tournament.matchCount = 0;
      tournament.ambiguousLegacyMatchIds = [];
      tournament.ambiguousLegacyMatchCount = 0;
    }

    const associationClauses = [];
    if (tournamentIds.length) associationClauses.push({ tournament: { $in: tournamentIds } });
    if (legacyOwners.size) {
      associationClauses.push({
        _id: { $in: [...legacyOwners.keys()] },
        tournament: { $exists: false },
      });
    }
    if (associationClauses.length) {
      const matches = await Match.find({ $or: associationClauses }).select("_id tournament").lean();
      const counts = new Map(tournaments.map((tournament) => [String(tournament._id), 0]));
      const ambiguousByTournament = new Map(tournaments.map((tournament) => [String(tournament._id), new Set()]));
      for (const match of matches) {
        const matchId = String(match._id);
        if (Object.prototype.hasOwnProperty.call(match, "tournament")) {
          if (match.tournament != null) {
            const tournamentId = String(match.tournament);
            if (counts.has(tournamentId)) counts.set(tournamentId, counts.get(tournamentId) + 1);
          }
          continue;
        }
        const owners = legacyOwners.get(matchId) || new Set();
        if (owners.size === 1) {
          const [tournamentId] = owners;
          if (counts.has(tournamentId)) counts.set(tournamentId, counts.get(tournamentId) + 1);
        } else if (owners.size > 1) {
          for (const tournamentId of owners) ambiguousByTournament.get(tournamentId)?.add(matchId);
        }
      }
      for (const tournament of tournaments) {
        const id = String(tournament._id);
        tournament.matchCount = counts.get(id) || 0;
        tournament.ambiguousLegacyMatchIds = [...(ambiguousByTournament.get(id) || [])].sort();
        tournament.ambiguousLegacyMatchCount = tournament.ambiguousLegacyMatchIds.length;
      }
    }
    res.json({ success: true, tournaments });
  } catch (err) { sendInternalError(res, "Load tournaments", err); }
};

exports.getTournament = async (req, res) => {
  try {
    const t = await Tournament.findById(req.params.id)
      .populate({
        path: "matches",
        select: "teamA teamB teamAShort teamBShort teamAFlag teamBFlag tournament status phase resultData.type innings1.battingTeam innings1.runs innings1.wickets innings1.balls innings1.isDone innings1.batsmen innings1.bowlers innings2.battingTeam innings2.runs innings2.wickets innings2.balls innings2.isDone innings2.batsmen innings2.bowlers matchDate format result matchTitle target requiredRuns requiredRunRate currentInnings eventSequence",
      })
      .lean();
    if (!t) return res.status(404).json({ success: false, message: "Not found" });
    let rebuiltPointsTable;
    try {
      rebuiltPointsTable = await matchController.rebuildPointsTable(t._id);
    } catch (error) {
      console.error("Failed to refresh tournament standings for detail", error.message);
      return res.status(503).json({
        success: false,
        message: "Tournament standings could not be refreshed. Retry this request to recover them.",
        standings: { status: "stale" },
      });
    }
    t.pointsTable = rebuiltPointsTable;
    t.pointsTableStatus = "rebuilt";
    t.ambiguousLegacyMatchIds = rebuiltPointsTable.ambiguousLegacyMatchIds || [];
    const referencedMatches = Array.isArray(t.matches) ? t.matches : [];
    const referencedIds = [...new Set(referencedMatches
      .filter(Boolean)
      .map((match) => String(match?._id || match)))];
    const referencedIdSet = new Set(referencedIds);
    const missingFieldReferences = referencedMatches.filter((match) =>
      match && typeof match === "object" && match._id != null &&
      !Object.prototype.hasOwnProperty.call(match, "tournament"));
    let legacyOwners = new Map();
    if (missingFieldReferences.length) {
      const ownerDocs = await Tournament.find({
        matches: { $in: [...new Set(missingFieldReferences.map((match) => matchReferenceId(match))) ] },
      }).select("_id matches").lean();
      legacyOwners = buildLegacyOwnerIndex(ownerDocs);
    }
    const unreferencedMatches = await Match.find({
      tournament: t._id,
      _id: { $nin: referencedIds },
    })
      .select("teamA teamB teamAShort teamBShort teamAFlag teamBFlag tournament status phase resultData.type innings1.battingTeam innings1.runs innings1.wickets innings1.balls innings1.isDone innings1.batsmen innings1.bowlers innings2.battingTeam innings2.runs innings2.wickets innings2.balls innings2.isDone innings2.batsmen innings2.bowlers matchDate format result matchTitle target requiredRuns requiredRunRate currentInnings eventSequence")
      .lean();
    const seenMatchIds = new Set();
    t.matches = [...referencedMatches, ...unreferencedMatches]
      .filter((match) => {
        const matchId = match?._id == null ? "" : String(match._id);
        if (!matchId || seenMatchIds.has(matchId)) return false;
        seenMatchIds.add(matchId);
        if (Object.prototype.hasOwnProperty.call(match, "tournament")) {
          return match.tournament != null && String(match.tournament) === String(t._id);
        }
        const ownership = resolveTournamentOwnership(match, t._id, legacyOwners);
        if (ownership.kind === "ambiguous" && ownership.tournamentIds.includes(String(t._id))) {
          t.ambiguousLegacyMatchIds = [...new Set([...(t.ambiguousLegacyMatchIds || []), matchId])].sort();
        }
        return referencedIdSet.has(matchId) && ownership.kind === "legacy";
      })
      .map(serializeMatch);
    res.json({ success: true, tournament: t });
  } catch (err) { sendInternalError(res, "Load tournament", err); }
};

exports.createTournament = async (req, res) => {
  try {
    const t = await Tournament.create(pick(req.body, WRITABLE_FIELDS));
    res.status(201).json({ success: true, tournament: t });
  } catch (err) {
    const status = validationStatus(err);
    res.status(status).json({ success: false, message: status === 500 ? "Unable to create tournament" : err.message });
  }
};

exports.updateTournament = async (req, res) => {
  try {
    const t = await Tournament.findByIdAndUpdate(
      req.params.id,
      pick(req.body, WRITABLE_FIELDS),
      { new: true, runValidators: true, context: "query" },
    );
    if (!t) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true, tournament: t });
  } catch (err) {
    const status = validationStatus(err);
    res.status(status).json({ success: false, message: status === 500 ? "Unable to update tournament" : err.message });
  }
};

exports.deleteTournament = async (req, res) => {
  const operationId = tournamentAssignmentClaims.newAssignmentOperationId();
  const ownerInstanceId = tournamentAssignmentClaims.processInstanceId;
  try {
    const lifecycleResult = await Tournament.updateOne({
      _id: req.params.id,
      $or: [
        { activeMatchAssignmentClaims: 0 },
        { activeMatchAssignmentClaims: { $exists: false } },
      ],
      "assignmentClaims.0": { $exists: false },
      "assignmentLifecycle.status": { $ne: "deleting" },
    }, {
      $set: {
        assignmentLifecycle: {
          status: "deleting",
          operationId,
          acquiredAt: new Date(),
          ownerInstanceId,
          ownerProcessId: process.pid,
        },
      },
    }, { writeConcern: { w: "majority" } });
    if (lifecycleResult?.acknowledged !== true) {
      return res.status(202).json({
        success: false,
        deletion: { status: "unknown", operationId, tournamentId: req.params.id },
        message: "Tournament deletion coordination could not be confirmed. Check its lifecycle before retrying.",
      });
    }
    if (lifecycleResult.matchedCount !== 1 || lifecycleResult.modifiedCount !== 1) {
      if (lifecycleResult.matchedCount !== 0 || lifecycleResult.modifiedCount !== 0) {
        return res.status(202).json({
          success: false,
          deletion: { status: "unknown", operationId, tournamentId: req.params.id },
          message: "Tournament lifecycle coordination returned an unexpected result.",
        });
      }
      const existing = await Tournament.findById(req.params.id)
        .select("+activeMatchAssignmentClaims +assignmentClaims +assignmentLifecycle")
        .lean();
      if (!existing) return res.status(404).json({ success: false, message: "Not found" });
      const claims = Array.isArray(existing.assignmentClaims) ? existing.assignmentClaims : [];
      if (existing.assignmentLifecycle?.status === "deleting") {
        return res.status(409).json({
          success: false,
          code: "TOURNAMENT_DELETION_IN_PROGRESS",
          deletion: {
            status: "pending",
            operationId: existing.assignmentLifecycle.operationId,
            tournamentId: String(existing._id),
            acquiredAt: existing.assignmentLifecycle.acquiredAt,
            ownerInstanceId: existing.assignmentLifecycle.ownerInstanceId,
            ownerProcessId: existing.assignmentLifecycle.ownerProcessId,
          },
          message: "Tournament deletion is already being reconciled. Do not start another deletion operation.",
        });
      }
      return res.status(409).json({
        success: false,
        code: Number(existing.activeMatchAssignmentClaims || 0) !== 0 || claims.length
          ? "TOURNAMENT_ASSIGNMENT_IN_PROGRESS"
          : "TOURNAMENT_ASSIGNMENT_GUARD_INVALID",
        activeOperationIds: [...new Set(claims.map((claim) => claim.operationId))],
        activeAssignments: claims.map((claim) => ({
          operationId: claim.operationId,
          operationType: claim.operationType,
          matchId: claim.matchId ? String(claim.matchId) : null,
          sourceTournamentId: claim.sourceTournamentId ? String(claim.sourceTournamentId) : null,
          destinationTournamentId: claim.destinationTournamentId ? String(claim.destinationTournamentId) : null,
          acquiredAt: claim.acquiredAt,
          ownerInstanceId: claim.ownerInstanceId,
          state: claim.state,
        })),
        message: "Tournament deletion is blocked until assignment coordination is clear.",
      });
    }

    const assignedMatchCount = await Match.countDocuments({ tournament: req.params.id });
    if (assignedMatchCount > 0) {
      const released = await Tournament.updateOne(
        { _id: req.params.id, "assignmentLifecycle.operationId": operationId },
        { $unset: { assignmentLifecycle: 1 } },
        { writeConcern: { w: "majority" } },
      );
      if (released?.acknowledged !== true || released.matchedCount !== 1 || released.modifiedCount !== 1) {
        return res.status(202).json({
          success: false,
          deletion: { status: "pending", operationId, tournamentId: req.params.id, assignedMatchCount },
          message: "Tournament remains protected while its assignments are inspected, but lifecycle cleanup could not be confirmed.",
        });
      }
      return res.status(409).json({
        success: false,
        code: "TOURNAMENT_HAS_ASSIGNED_MATCHES",
        assignedMatchCount,
        message: "Reassign or detach every match before deleting this tournament.",
      });
    }

    const result = await Tournament.deleteOne({
      _id: req.params.id,
      "assignmentLifecycle.operationId": operationId,
      "assignmentClaims.0": { $exists: false },
      $or: [
        { activeMatchAssignmentClaims: 0 },
        { activeMatchAssignmentClaims: { $exists: false } },
      ],
    }, { writeConcern: { w: "majority" } });
    if (result?.acknowledged !== true) {
      return res.status(202).json({
        success: false,
        deletion: { status: "unknown", operationId, tournamentId: req.params.id },
        message: "Tournament deletion could not be confirmed. Its assignment lifecycle remains blocked for reconciliation.",
      });
    }
    if (result.deletedCount === 1) {
      return res.json({ success: true, message: "Deleted", deletion: { status: "deleted", operationId, tournamentId: req.params.id } });
    }
    if (result.deletedCount !== 0) {
      return res.status(409).json({
        success: false,
        code: "TOURNAMENT_DELETION_OUTCOME_UNKNOWN",
        deletion: { status: "unknown", operationId, tournamentId: req.params.id },
        message: "Tournament deletion returned an unexpected result. Check its state before retrying.",
      });
    }
    const existing = await Tournament.findById(req.params.id).lean();
    if (!existing) return res.json({ success: true, deletion: { status: "deleted", operationId, tournamentId: req.params.id } });
    return res.status(202).json({
      success: false,
      code: "TOURNAMENT_DELETION_OPERATION_LOST",
      deletion: { status: "pending", operationId, tournamentId: req.params.id },
      message: "Tournament remains protected, but this deletion operation no longer owns its lifecycle record.",
    });
  } catch (err) {
    console.error("Tournament deletion outcome could not be confirmed", err.name || "unknown", err.code || "unknown");
    if (err.name === "CastError" || err.name === "ValidationError") {
      return res.status(400).json({ success: false, message: "Invalid tournament ID or lifecycle data" });
    }
    return res.status(202).json({
      success: false,
      deletion: { status: "pending", operationId, tournamentId: req.params.id },
      message: "Tournament deletion outcome could not be confirmed. Its lifecycle remains guarded for operator reconciliation.",
    });
  }
};

exports.updatePointsTable = async (req, res) => {
  try {
    if (!Array.isArray(req.body.pointsTable) || req.body.pointsTable.length > 100) {
      return res.status(400).json({ success: false, message: "pointsTable must contain at most 100 rows" });
    }
    const pointsTable = req.body.pointsTable.map((row) => pick(row, POINT_FIELDS));
    const t = await Tournament.findByIdAndUpdate(
      req.params.id,
      { pointsTable },
      { new: true, runValidators: true, context: "query" }
    );
    if (!t) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true, tournament: t });
  } catch (err) { sendInternalError(res, "Update tournament points table", err); }
};

exports.getLeaderboards = async (req, res) => {
  try {
    const result = await matchController.getPlayerLeaderboards(req.params.id);
    if (!result || result.publication?.reason === "tournament-not-found") {
      return res.status(404).json({ success: false, message: "Not found" });
    }
    if (result.publication?.status === "failed") {
      return res.status(503).json({
        success: false,
        message: "Tournament leaderboards could not be calculated.",
        publication: result.publication,
      });
    }
    const { publication, ...leaderboards } = result;
    res.json({ success: true, leaderboards, publication });
  } catch (err) { sendInternalError(res, "Load tournament leaderboards", err); }
};

exports.rebuildLeaderboards = async (req, res) => {
  try {
    const result = await matchController.rebuildPlayerLeaderboards(req.params.id);
    if (result?.publication?.reason === "tournament-not-found" || result?.publication?.reason === "invalid-tournament-id") {
      return res.status(404).json({ success: false, message: "Tournament not found" });
    }
    if (result?.publication?.status === "failed") {
      return res.status(503).json({
        success: false,
        message: "Tournament leaderboard projection was not published.",
        publication: result.publication,
      });
    }
    const { publication, ...leaderboards } = result;
    if (publication?.status !== "published") {
      return res.status(202).json({
        success: true,
        message: "Leaderboard values were calculated, but the projection was not published.",
        leaderboards,
        publication,
      });
    }
    res.json({ success: true, leaderboards, publication });
  } catch (err) { sendInternalError(res, "Rebuild tournament leaderboards", err); }
};
