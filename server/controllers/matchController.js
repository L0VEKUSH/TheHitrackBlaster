// server/controllers/matchController.js
const Match      = require("../models/Match");
const mongoose   = require("mongoose");
const { createHash } = require("crypto");
const Player     = require("../models/Player");
const { getLivePredictions } = require("../ai/predictionEngine");
const { Tournament } = require("../models/other");
const playerController = require("./playerController");
const { serializeMatch } = require("../services/matchSerializer");
const { sendInternalError } = require("../utils/controllerError");
const { isEligibleTournamentLeaderboardMatch } = require("../utils/tournamentLeaderboardEligibility");
const { classifyMatchResult } = require("../utils/matchResultClassification");
const { buildLegacyOwnerIndex, resolveTournamentOwnership } = require("../utils/tournamentMatchOwnership");
const tournamentAssignmentClaims = require("../utils/tournamentAssignmentClaims");
const matchOperationLedger = require("../utils/matchOperationLedger");
const {
  participantIds,
  playerIdOf,
  resolveParticipantEntries,
  snapshotOf,
} = require("../utils/playingXIResolver");
const {
  getMaxWicketsFromPlayingXI,
  getPlayingXIForTeam,
  normalizeParticipant,
  participantKey,
} = require("../utils/playerIdentity");

let _io;
exports.setSocket = (io) => { _io = io; };

const emit = (matchId, match) => {
  if (_io) _io.to(String(matchId)).emit("scoreUpdate", serializeMatch(match));
};

/* Public match reads */

exports.getMatches = async (req, res) => {
  try {
    const { status, tournament, series } = req.query;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const page = Math.max(1, Number(req.query.page) || 1);
    const query = {};
    if (status)     query.status     = status;
    if (series)     query.series     = series;

    if (tournament) {
      if (!mongoose.Types.ObjectId.isValid(tournament)) {
        return res.status(400).json({ success: false, message: "Invalid Tournament ID" });
      }
      const tournamentId = String(new mongoose.Types.ObjectId(String(tournament)));
      const tournamentDocument = await Tournament.findById(tournamentId)
        .select("_id name shortName matches")
        .lean();
      const legacyReferenceIds = [...new Set((tournamentDocument?.matches || [])
        .map((reference) => String(reference?._id || reference))
        .filter((id) => mongoose.Types.ObjectId.isValid(id)))];
      const explicitMatches = await Match.find({ ...query, tournament: tournamentId })
        .select("-innings1.events -innings1.historyBase -innings1.redoStack -innings2.events -innings2.historyBase -innings2.redoStack -superOverInnings1.events -superOverInnings1.historyBase -superOverInnings1.redoStack -superOverInnings2.events -superOverInnings2.historyBase -superOverInnings2.redoStack -processedActions -redoStack")
        .lean();
      const legacyMatches = legacyReferenceIds.length
        ? await Match.find({
          ...query,
          _id: { $in: legacyReferenceIds },
          tournament: { $exists: false },
        }).select("-innings1.events -innings1.historyBase -innings1.redoStack -innings2.events -innings2.historyBase -innings2.redoStack -superOverInnings1.events -superOverInnings1.historyBase -superOverInnings1.redoStack -superOverInnings2.events -superOverInnings2.historyBase -superOverInnings2.redoStack -processedActions -redoStack")
          .lean()
        : [];
      const candidateIds = [...new Set(legacyMatches.map((match) => String(match._id)))];
      const ownerDocuments = candidateIds.length
        ? await Tournament.find({ matches: { $in: candidateIds } }).select("_id matches").lean()
        : [];
      const legacyOwners = buildLegacyOwnerIndex(ownerDocuments);
      const selectedById = new Map();
      for (const match of explicitMatches) {
        if (resolveTournamentOwnership(match, tournamentId, legacyOwners).kind === "assigned") {
          selectedById.set(String(match._id), match);
        }
      }
      const tournamentSummary = tournamentDocument
        ? { _id: tournamentDocument._id, name: tournamentDocument.name, shortName: tournamentDocument.shortName }
        : null;
      for (const match of legacyMatches) {
        if (resolveTournamentOwnership(match, tournamentId, legacyOwners).kind !== "legacy") continue;
        selectedById.set(String(match._id), { ...match, tournament: tournamentSummary });
      }

      const direction = status === "upcoming" ? 1 : -1;
      const matches = [...selectedById.values()].sort((left, right) => {
        const leftTime = left.matchDate ? new Date(left.matchDate).getTime() : 0;
        const rightTime = right.matchDate ? new Date(right.matchDate).getTime() : 0;
        return (leftTime - rightTime) * direction || String(left._id).localeCompare(String(right._id));
      });
      const total = matches.length;
      const pageMatches = matches.slice((page - 1) * limit, page * limit);
      if (tournamentSummary) {
        for (const match of pageMatches) {
          if (match.tournament != null && String(match.tournament?._id || match.tournament) === tournamentId) {
            match.tournament = tournamentSummary;
          }
        }
      }
      return res.json({ success: true, total, page, matches: pageMatches.map(serializeMatch) });
    }

    const total   = await Match.countDocuments(query);
    const matches = await Match.find(query)
      .sort({ matchDate: status === "upcoming" ? 1 : -1 })
      .select("-innings1.events -innings1.historyBase -innings1.redoStack -innings2.events -innings2.historyBase -innings2.redoStack -superOverInnings1.events -superOverInnings1.historyBase -superOverInnings1.redoStack -superOverInnings2.events -superOverInnings2.historyBase -superOverInnings2.redoStack -processedActions -redoStack")
      .limit(limit)
      .skip((page - 1) * limit)
      .populate("tournament", "name shortName")
      .lean();

    res.json({ success: true, total, page, matches: matches.map(serializeMatch) });
  } catch (err) { sendInternalError(res, "Load matches", err); }
};

exports.getMatch = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid Match ID" });
    }
    const match = await Match.findById(req.params.id).populate("tournament", "name shortName logo");
    if (!match) return res.status(404).json({ success: false, message: "Match not found", code: "MATCH_NOT_FOUND" });

    res.json({ success: true, match: serializeMatch(match) });
  } catch (err) { sendInternalError(res, "Load match", err); }
};

exports.getLiveMatches = async (req, res) => {
  try {
    const matches = await Match.find({ status: "live" })
      .select("teamA teamB teamAShort teamBShort teamAFlag teamBFlag innings1.battingTeam innings1.runs innings1.wickets innings1.balls innings1.isDone innings2.battingTeam innings2.runs innings2.wickets innings2.balls innings2.isDone currentInnings recentBalls currentBatsmen currentBowler isFeatured matchTitle format videoUrl status phase target requiredRuns requiredRunRate result eventSequence")
      .lean();
    res.json({ success: true, matches: matches.map(serializeMatch) });
  } catch (err) { sendInternalError(res, "Load live matches", err); }
};

const PLAYING_XI_SIDES = ["teamAPlayingXI", "teamBPlayingXI"];

const maxWicketsForTeam = (match, team) => getMaxWicketsFromPlayingXI(
  getPlayingXIForTeam(match, team, { legacyFallback: false }),
  10,
);

const duplicateIds = (participants) => {
  const seen = new Set();
  const duplicates = new Set();
  for (const participant of participants || []) {
    const playerId = String(participant?.playerId || "");
    if (!playerId) continue;
    if (seen.has(playerId)) duplicates.add(playerId);
    seen.add(playerId);
  }
  return [...duplicates];
};

const preparePlayingXI = ({ side, input, players, selectedAt }) => {
  const validationIssues = [];
  const resolutionIssues = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      roster: null,
      validationIssues: [{ side, code: "INVALID_PLAYING_XI", message: `${side} must be an object` }],
      resolutionIssues,
    };
  }

  const playingXI = input.playingXI;
  const substitutes = input.substitutes == null ? [] : input.substitutes;
  if (!Array.isArray(playingXI)) {
    validationIssues.push({ side, list: "playingXI", code: "PLAYING_XI_REQUIRED", message: "playingXI must be an array" });
  } else if (playingXI.length < 2 || playingXI.length > 11) {
    validationIssues.push({ side, list: "playingXI", code: "INVALID_PLAYING_XI_SIZE", message: "playingXI must contain between 2 and 11 players" });
  }
  if (!Array.isArray(substitutes)) {
    validationIssues.push({ side, list: "substitutes", code: "INVALID_SUBSTITUTES", message: "substitutes must be an array" });
  }
  if (validationIssues.length > 0) return { roster: null, validationIssues, resolutionIssues };

  const resolvedXI = resolveParticipantEntries({ entries: playingXI, players, side, list: "playingXI" });
  const resolvedSubstitutes = resolveParticipantEntries({ entries: substitutes, players, side, list: "substitutes" });
  validationIssues.push(...resolvedXI.validationIssues, ...resolvedSubstitutes.validationIssues);
  resolutionIssues.push(...resolvedXI.resolutionIssues, ...resolvedSubstitutes.resolutionIssues);

  const xiDuplicates = duplicateIds(resolvedXI.participants);
  const substituteDuplicates = duplicateIds(resolvedSubstitutes.participants);
  if (xiDuplicates.length > 0) {
    validationIssues.push({ side, list: "playingXI", code: "DUPLICATE_PLAYING_XI_PLAYER", message: "playingXI contains duplicate players", playerIds: xiDuplicates });
  }
  if (substituteDuplicates.length > 0) {
    validationIssues.push({ side, list: "substitutes", code: "DUPLICATE_SUBSTITUTE", message: "substitutes contains duplicate players", playerIds: substituteDuplicates });
  }

  const xiIds = new Set(participantIds(resolvedXI.participants));
  const rosterOverlap = participantIds(resolvedSubstitutes.participants).filter((playerId) => xiIds.has(playerId));
  if (rosterOverlap.length > 0) {
    validationIssues.push({ side, code: "PLAYING_XI_SUBSTITUTE_OVERLAP", message: "A substitute cannot also be in the Playing XI", playerIds: [...new Set(rosterOverlap)] });
  }

  const playersById = new Map((players || []).map((player) => [playerIdOf(player), player]));
  const validateRole = (field, label) => {
    const playerId = String(input[field] || "").trim();
    if (!playerId) return { playerId: "", nameSnapshot: "" };
    if (!mongoose.Types.ObjectId.isValid(playerId)) {
      validationIssues.push({ side, field, code: "INVALID_PLAYER_ID", message: `${label} must be a valid playerId` });
      return { playerId: "", nameSnapshot: "" };
    }
    if (!xiIds.has(playerId)) {
      validationIssues.push({ side, field, code: `${field === "captainId" ? "CAPTAIN" : "WICKET_KEEPER"}_NOT_IN_PLAYING_XI`, message: `${label} must be a member of the Playing XI` });
      return { playerId: "", nameSnapshot: "" };
    }
    const player = playersById.get(playerId);
    return { playerId, nameSnapshot: snapshotOf(player) };
  };

  const captain = validateRole("captainId", "Captain");
  const wicketKeeper = validateRole("wicketKeeperId", "Wicket keeper");
  const roster = {
    playingXI: resolvedXI.participants,
    substitutes: resolvedSubstitutes.participants,
    captainId: captain.playerId,
    captainName: captain.nameSnapshot,
    captainNameSnapshot: captain.nameSnapshot,
    wicketKeeperId: wicketKeeper.playerId,
    wicketKeeperName: wicketKeeper.nameSnapshot,
    wicketKeeperNameSnapshot: wicketKeeper.nameSnapshot,
    selectedAt,
  };
  return { roster, validationIssues, resolutionIssues };
};

const rosterPlayerIds = (roster) => new Set([
  ...participantIds(roster?.playingXI),
  ...participantIds(roster?.substitutes),
]);

exports.updatePlayingXI = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid Match ID", code: "INVALID_MATCH_ID" });
    }
    const requestedSides = PLAYING_XI_SIDES.filter((side) => Object.prototype.hasOwnProperty.call(req.body || {}, side));
    if (requestedSides.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Provide teamAPlayingXI, teamBPlayingXI, or both",
        code: "PLAYING_XI_REQUIRED",
      });
    }

    const match = await Match.findById(req.params.id);
    if (!match) return res.status(404).json({ success: false, message: "Match not found", code: "MATCH_NOT_FOUND" });
    if (match.status !== "upcoming" || match.innings1) {
      return res.status(409).json({
        success: false,
        message: "Playing XI cannot be changed after scoring has started",
        code: "PLAYING_XI_LOCKED",
      });
    }

    const players = await Player.find({}).select("_id name fullName team role photo").lean();
    const selectedAt = new Date();
    const prepared = new Map();
    const validationIssues = [];
    const resolutionIssues = [];
    for (const side of requestedSides) {
      const result = preparePlayingXI({ side, input: req.body[side], players, selectedAt });
      prepared.set(side, result.roster);
      validationIssues.push(...result.validationIssues);
      resolutionIssues.push(...result.resolutionIssues);
    }
    if (validationIssues.length > 0) {
      return res.status(400).json({
        success: false,
        message: "Playing XI validation failed",
        code: "INVALID_PLAYING_XI",
        validationIssues,
      });
    }
    if (resolutionIssues.length > 0) {
      return res.status(409).json({
        success: false,
        message: "Player resolution requires confirmation",
        code: "PLAYER_RESOLUTION_REQUIRED",
        resolutionIssues,
      });
    }

    const effectiveA = prepared.get("teamAPlayingXI") || match.teamAPlayingXI;
    const effectiveB = prepared.get("teamBPlayingXI") || match.teamBPlayingXI;
    const teamAIds = rosterPlayerIds(effectiveA);
    const crossTeamIds = [...rosterPlayerIds(effectiveB)].filter((playerId) => teamAIds.has(playerId));
    if (crossTeamIds.length > 0) {
      return res.status(400).json({
        success: false,
        message: "A player cannot be selected for both teams",
        code: "PLAYER_ON_BOTH_TEAMS",
        validationIssues: [{ code: "PLAYER_ON_BOTH_TEAMS", playerIds: crossTeamIds }],
      });
    }

    for (const [side, roster] of prepared) {
      match[side] = roster;
      match[side === "teamAPlayingXI" ? "teamAParticipants" : "teamBParticipants"] =
        roster.playingXI.map((participant) => ({ ...participant }));
    }
    const saved = await match.save();
    emit(saved._id, saved);
    return res.json({ success: true, match: serializeMatch(saved) });
  } catch (err) {
    if (err.name === "VersionError") {
      return res.status(409).json({ success: false, message: "Match changed while the Playing XI was being edited", code: "PLAYING_XI_CONFLICT" });
    }
    const status = err.name === "ValidationError" || err.name === "CastError" ? 400 : 500;
    return res.status(status).json({
      success: false,
      message: status === 500 ? "Unable to update Playing XI" : err.message,
      code: status === 500 ? "PLAYING_XI_UPDATE_FAILED" : "INVALID_PLAYING_XI",
    });
  }
};

exports._playingXITest = {
  duplicateIds,
  maxWicketsForTeam,
  preparePlayingXI,
  rosterPlayerIds,
};

/* Admin match metadata CRUD */

// Match.tournament is the writable association. Tournament.matches remains a
// read-only compatibility index for legacy matches whose tournament field is absent.

const knownMatchWriteFailure = (error) => [
  "ValidationError", "CastError", "VersionError", "DocumentNotFoundError",
].includes(error?.name) || error?.code === 11000;

const assignmentOperationResponse = (operation, status, extra = {}) => ({
  status,
  operationId: operation?.operationId || null,
  operationType: operation?.operationType || null,
  matchId: operation?.matchId || null,
  sourceTournamentId: operation?.sourceTournamentId || null,
  destinationTournamentId: operation?.destinationTournamentId || null,
  ...extra,
});

const objectIdForOperation = (operationId) => new mongoose.Types.ObjectId(
  operationId.replace(/-/g, "").slice(0, 24),
);
const canonicalObjectId = (value) => value == null
  ? null
  : /^[0-9a-f]{24}$/i.test(String(value))
    ? String(new mongoose.Types.ObjectId(String(value)))
    : String(value);

const assignmentClaimsMatchOperation = (claims, operation) =>
  claims.every((claim) => claim.matchId == null || String(claim.matchId) === String(operation.matchId)) &&
  claims.every((claim) => claim.operationType === operation.operationType) &&
  claims.every((claim) => (claim.sourceTournamentId == null ? null : String(claim.sourceTournamentId)) === operation.sourceTournamentId) &&
  claims.every((claim) => (claim.destinationTournamentId == null ? null : String(claim.destinationTournamentId)) === operation.destinationTournamentId);

const selectIfSupported = (query, selection) =>
  query && typeof query.select === "function" ? query.select(selection) : query;

const leanIfSupported = async (query) =>
  query && typeof query.lean === "function" ? query.lean() : query;

exports.createMatch = require("./matchCreateController");

exports.updateMatch = async (req, res) => {
  let assignmentClaims = null;
  let assignmentOperation = null;
  let operationLedgerReserved = false;
  let savedMatch = null;
  let assignmentCoordinationPending = false;
  let matchWriteStarted = false;
  try {
    // Whitelist allowed fields for update
    const allowed = [
      "teamA", "teamB", "teamAShort", "teamBShort", "teamAFlag", "teamBFlag", "matchTitle", "series",
      "format", "venue", "city", "matchDate", "matchNumber", "overs",
      "videoUrl", "isFeatured", "tournament", "squadA", "squadB"
    ];
    const updateData = {};
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(req.body, key)) updateData[key] = req.body[key];
    }

    const existingMatch = await selectIfSupported(
      Match.findById(req.params.id),
      "+lastTournamentAssignmentOperationId +lastTournamentAssignmentRequestHash +lastTournamentAssignmentSourceId +lastTournamentAssignmentDestinationId",
    );
    if (!existingMatch) return res.status(404).json({ success: false, message: "Match not found" });
    const previousTournamentId = existingMatch.tournament ? String(existingMatch.tournament) : null;
    const tournamentWasSpecified = Object.prototype.hasOwnProperty.call(req.body, "tournament");
    const nextTournamentId = tournamentWasSpecified
      ? canonicalObjectId(req.body.tournament)
      : previousTournamentId;
    const operationId = String(req.body.assignmentOperationId || "").toLowerCase();
    const requestHash = createHash("sha256").update(JSON.stringify({
      updateData,
      expectedStateVersion: req.body.expectedStateVersion ?? null,
    })).digest("hex");

    if (tournamentAssignmentClaims.isAssignmentOperationId(operationId) &&
        existingMatch.lastTournamentAssignmentOperationId === operationId) {
      const persistedDestinationId = existingMatch.lastTournamentAssignmentDestinationId
        ? String(existingMatch.lastTournamentAssignmentDestinationId)
        : null;
      if (existingMatch.lastTournamentAssignmentRequestHash !== requestHash ||
          previousTournamentId !== persistedDestinationId) {
        return res.status(409).json({
          success: false,
          code: "ASSIGNMENT_OPERATION_ID_CONFLICT",
          operationId,
          message: "This operation ID was already applied to a different or superseded match update.",
        });
      }
      assignmentOperation = {
        operationId,
        operationType: persistedDestinationId ? "reassign" : "detach",
        matchId: String(existingMatch._id),
        sourceTournamentId: existingMatch.lastTournamentAssignmentSourceId
          ? String(existingMatch.lastTournamentAssignmentSourceId)
          : null,
        destinationTournamentId: persistedDestinationId,
      };
      const activeClaims = await tournamentAssignmentClaims.findAssignmentOperationClaims(operationId);
      const reservation = await matchOperationLedger.reserveMatchOperation({
        operationId,
        operationType: persistedDestinationId ? "match-reassign" : "match-detach",
        requestHash,
        matchId: existingMatch._id,
        sourceTournamentId: assignmentOperation.sourceTournamentId,
        destinationTournamentId: persistedDestinationId,
        initialStatus: "completed",
        claimStatus: activeClaims.length ? "release-pending" : "released",
      });
      operationLedgerReserved = true;
      if (["deleted", "failed"].includes(reservation.record.status)) {
        return res.status(409).json({
          success: false,
          code: "MATCH_OPERATION_TERMINAL_CONFLICT",
          operation: matchOperationLedger.publicOperation(reservation.record),
          message: "The Match operation ledger records a conflicting terminal outcome.",
        });
      }
      if (["pending", "uncertain"].includes(reservation.record.status)) {
        await matchOperationLedger.markOperationCompleted(operationId, activeClaims.length ? "release-pending" : "released");
      }
      const affectedTournamentIds = [...new Set([
        existingMatch.lastTournamentAssignmentSourceId,
        existingMatch.lastTournamentAssignmentDestinationId,
      ].filter(Boolean).map(String))];
      const completed = existingMatch.status === "completed";
      const projectionsNeedRecovery = completed && affectedTournamentIds.length > 0;
      const coordinationPending = activeClaims.length > 0;
      const status = projectionsNeedRecovery || coordinationPending ? 202 : 200;
      return res.status(status).json({
        success: true,
        ...(status === 202 ? {
          message: "This assignment operation already saved the match. Do not submit it again; verify pending coordination and projection status.",
        } : {}),
        match: serializeMatch(existingMatch),
        operation: matchOperationLedger.publicOperation(await matchOperationLedger.loadMatchOperation(operationId)),
        associationStatus: "authoritative",
        assignmentCoordination: assignmentOperationResponse(assignmentOperation,
          coordinationPending ? "release-pending" : "released"),
        standings: {
          status: projectionsNeedRecovery ? "stale" : "not-affected",
          refreshedTournamentIds: [],
          staleTournamentIds: projectionsNeedRecovery ? affectedTournamentIds : [],
        },
        leaderboards: {
          status: projectionsNeedRecovery ? "pending" : "not-affected",
          refreshedTournamentIds: [],
          pendingTournamentIds: projectionsNeedRecovery ? affectedTournamentIds : [],
          outcomes: [],
        },
        playerStatistics: { status: completed ? "pending" : "not-affected", ...(completed ? { reason: "operation-replay-recovery-required" } : {}) },
      });
    }

    const tournamentChanged = tournamentWasSpecified && nextTournamentId !== previousTournamentId;
    if (tournamentChanged) {
      if (!tournamentAssignmentClaims.isAssignmentOperationId(operationId)) {
        return res.status(400).json({
          success: false,
          code: "TOURNAMENT_ASSIGNMENT_OPERATION_ID_REQUIRED",
          message: "A stable assignment operation ID is required to change tournament ownership",
        });
      }
      assignmentOperation = {
        operationId,
        operationType: nextTournamentId ? "reassign" : "detach",
        matchId: String(existingMatch._id),
        sourceTournamentId: previousTournamentId,
        destinationTournamentId: nextTournamentId,
      };

      const expectedStateVersion = Number(req.body.expectedStateVersion);
      if (!Number.isInteger(expectedStateVersion) || expectedStateVersion !== Number(existingMatch.__v || 0)) {
        return res.status(409).json({
          success: false,
          code: "MATCH_VERSION_CONFLICT",
          message: "Match changed since it was loaded. Reload it before changing tournament ownership.",
        });
      }

      const activeClaims = await tournamentAssignmentClaims.findAssignmentOperationClaims(operationId);
      if (activeClaims.length) {
        if (!assignmentClaimsMatchOperation(activeClaims, assignmentOperation)) {
          return res.status(409).json({
            success: false,
            code: "ASSIGNMENT_OPERATION_ID_CONFLICT",
            operationId,
            message: "This operation ID is already bound to a different match assignment.",
          });
        }
        return res.status(202).json({
          success: false,
          operationId,
          matchId: String(existingMatch._id),
          assignmentCoordination: assignmentOperationResponse(assignmentOperation, "write-outcome-unknown", {
            activeTournamentIds: [...new Set(activeClaims.map((claim) => claim.tournamentId))],
          }),
          message: "This assignment operation is already active. Do not submit it as a new operation.",
        });
      }
    }

    if (existingMatch.innings1) {
      for (const field of ["teamA", "teamB", "format", "overs", "squadA", "squadB"]) {
        if (Object.prototype.hasOwnProperty.call(updateData, field) && JSON.stringify(updateData[field]) !== JSON.stringify(existingMatch[field])) {
          return res.status(409).json({ success: false, message: `${field} cannot be changed after scoring has started` });
        }
      }
    }

    if (tournamentChanged) {
      const ledgerOperationType = nextTournamentId ? "match-reassign" : "match-detach";
      const reservation = await matchOperationLedger.reserveMatchOperation({
        operationId,
        operationType: ledgerOperationType,
        requestHash,
        matchId: existingMatch._id,
        sourceTournamentId: previousTournamentId,
        destinationTournamentId: nextTournamentId,
        claimStatus: "pending",
      });
      operationLedgerReserved = true;
      if (!reservation.created) {
        if (reservation.record.status === "pending" || reservation.record.status === "uncertain") {
          return res.status(202).json({
            success: false,
            operationId,
            matchId: String(existingMatch._id),
            operation: matchOperationLedger.publicOperation(reservation.record),
            assignmentCoordination: assignmentOperationResponse(assignmentOperation, "write-outcome-unknown"),
            message: "This operation ID is already pending or uncertain. Do not start another assignment; reconcile the saved Match and operation record.",
          });
        }
        if (reservation.record.status === "deleted") {
          return res.status(410).json({ success: false, code: "MATCH_OPERATION_DELETED", operation: matchOperationLedger.publicOperation(reservation.record) });
        }
        return res.status(409).json({
          success: false,
          code: "MATCH_OPERATION_ID_CONFLICT",
          operation: matchOperationLedger.publicOperation(reservation.record),
          message: "This operation ID was already used and cannot be applied again.",
        });
      }
      assignmentClaims = await tournamentAssignmentClaims.acquireTournamentAssignmentClaims(assignmentOperation);
    }

    existingMatch.set(updateData);
    if (tournamentChanged) {
      existingMatch.lastTournamentAssignmentOperationId = operationId;
      existingMatch.lastTournamentAssignmentRequestHash = requestHash;
      existingMatch.lastTournamentAssignmentSourceId = previousTournamentId;
      existingMatch.lastTournamentAssignmentDestinationId = nextTournamentId;
    }
    matchWriteStarted = true;
    const match = await existingMatch.save();
    savedMatch = match;
    if (operationLedgerReserved) {
      await matchOperationLedger.markOperationCompleted(operationId, assignmentClaims ? "pending" : "released");
    }
    if (assignmentClaims) {
      try {
        await assignmentClaims.markState("match-write-confirmed");
        await assignmentClaims.release();
        assignmentClaims = null;
        await matchOperationLedger.markOperationClaimStatus(operationId, "released");
      } catch (error) {
        assignmentCoordinationPending = true;
        try { await matchOperationLedger.markOperationClaimStatus(operationId, "release-pending"); } catch { /* GET/manual reconciliation retains the operation record */ }
        console.error("Tournament assignment claim release is pending after match update", error.code || "unknown");
      }
    }

    // No cross-document association write follows this versioned Match save.
    emit(match._id, match);
    const standings = { status: "not-affected", refreshedTournamentIds: [], staleTournamentIds: [] };
    const leaderboards = { status: "not-affected", refreshedTournamentIds: [], pendingTournamentIds: [], outcomes: [] };
    let playerStatisticsFailed = false;
    if (match.status === "completed") {
      try {
        const rebuilt = await playerController.rebuildAllPlayerStats();
        if (rebuilt !== true) playerStatisticsFailed = true;
      } catch (error) {
        playerStatisticsFailed = true;
        console.error("Failed to rebuild player statistics after match update");
      }
      const tournamentIds = new Set([
        previousTournamentId,
        match.tournament ? String(match.tournament) : null,
      ].filter(Boolean));
      if (tournamentChanged) {
        standings.status = "rebuilt";
      }
      if (tournamentIds.size > 0) leaderboards.status = "rebuilt";
      for (const tournamentId of tournamentIds) {
        if (tournamentChanged) {
          try {
            await rebuildPointsTable(tournamentId);
            standings.refreshedTournamentIds.push(tournamentId);
          } catch (error) {
            standings.status = "stale";
            standings.staleTournamentIds.push(tournamentId);
            console.error("Failed to rebuild reassigned match tournament standings", error.message);
          }
        }
        try {
          const rebuildOutcome = await exports.rebuildPlayerLeaderboards(tournamentId);
          const publicationStatus = rebuildOutcome?.publication?.status || "failed";
          leaderboards.outcomes.push({
            tournamentId,
            publicationStatus,
            reason: rebuildOutcome?.publication?.reason,
          });
          if (publicationStatus === "published") {
            leaderboards.refreshedTournamentIds.push(tournamentId);
          } else {
            leaderboards.status = "pending";
            leaderboards.pendingTournamentIds.push(tournamentId);
            console.error("Tournament leaderboard projection was not published", publicationStatus);
          }
        } catch (error) {
          leaderboards.status = "pending";
          leaderboards.pendingTournamentIds.push(tournamentId);
          leaderboards.outcomes.push({ tournamentId, publicationStatus: "failed", reason: "rebuild-failed" });
          console.error("Failed to rebuild completed match tournament leaderboard");
        }
      }
    }
    const associationStatus = tournamentChanged ? "authoritative" : "unchanged";
    const playerStatistics = {
      status: match.status !== "completed"
        ? "not-affected"
        : playerStatisticsFailed ? "pending" : "rebuilt",
      ...(playerStatisticsFailed ? { reason: "rebuild-failed" } : {}),
    };
    if (standings.status === "stale" || leaderboards.status === "pending" || playerStatisticsFailed || assignmentCoordinationPending) {
      return res.status(202).json({
        success: true,
        message: "Match saved; one or more projections need recovery.",
        match: serializeMatch(match),
        ...(operationLedgerReserved ? { operation: matchOperationLedger.publicOperation(await matchOperationLedger.loadMatchOperation(operationId)) } : {}),
        associationStatus,
        assignmentCoordination: assignmentOperationResponse(assignmentOperation,
          assignmentCoordinationPending ? "release-pending" : tournamentChanged ? "released" : "not-required", {
            tournamentId: nextTournamentId || null,
          }),
        standings,
        leaderboards,
        playerStatistics,
      });
    }
    res.json({
      success: true,
      match: serializeMatch(match),
      ...(operationLedgerReserved ? { operation: matchOperationLedger.publicOperation(await matchOperationLedger.loadMatchOperation(operationId)) } : {}),
      associationStatus,
      assignmentCoordination: assignmentOperationResponse(assignmentOperation,
        tournamentChanged ? "released" : "not-required", { tournamentId: nextTournamentId || null }),
      standings,
      leaderboards,
      playerStatistics,
    });
  } catch (err) {
    if (err.code === "TOURNAMENT_ASSIGNMENT_CLAIM_RELEASE_FAILED" && !savedMatch) {
      if (operationLedgerReserved && assignmentOperation) {
        try { await matchOperationLedger.markOperationFailed(operationLedger.operationId, err.code, "release-pending"); } catch { /* pending/failed ledger remains an operator recovery record */ }
      }
      return res.status(202).json({
        success: false,
        operationId: assignmentOperation?.operationId || err.operation?.operationId,
        matchId: assignmentOperation?.matchId || err.operation?.matchId,
        ...(operationLedgerReserved ? { operation: await matchOperationLedger.loadMatchOperation(assignmentOperation.operationId).then(matchOperationLedger.publicOperation).catch(() => null) } : {}),
        assignmentCoordination: assignmentOperationResponse(err.operation || assignmentOperation, "release-pending", {
          failedTournamentIds: err.failedTournamentIds || [],
        }),
        message: "Match update did not start, but assignment coordination remains pending release.",
      });
    }
    if (err.uncertain && !savedMatch) {
      if (assignmentClaims) {
        try { await assignmentClaims.markState("write-outcome-unknown"); } catch { /* retain the claim as the durable barrier */ }
      }
      if (operationLedgerReserved && assignmentOperation) {
        try { await matchOperationLedger.markOperationUncertain(assignmentOperation.operationId, assignmentClaims ? "pending" : "unknown"); } catch { /* retain the operation record */ }
      }
      return res.status(202).json({
        success: false,
        operationId: err.operation?.operationId || assignmentOperation?.operationId || null,
        matchId: err.operation?.matchId || assignmentOperation?.matchId || req.params.id,
        ...(operationLedgerReserved ? { operation: await matchOperationLedger.loadMatchOperation(assignmentOperation.operationId).then(matchOperationLedger.publicOperation).catch(() => null) } : {}),
        assignmentCoordination: assignmentOperationResponse(err.operation || assignmentOperation, matchWriteStarted ? "write-outcome-unknown" : "claim-outcome-unknown", {
          failedTournamentIds: err.failedTournamentIds || err.acquiredTournamentIds || [],
        }),
        message: matchWriteStarted
          ? "Match persistence could not be confirmed. Do not submit a new operation; reconcile using this operation ID."
          : "Assignment claim acquisition could not be confirmed and the match write did not start. Reconcile using this operation ID before retrying.",
      });
    }
    if (!savedMatch && assignmentClaims && matchWriteStarted) {
      if (knownMatchWriteFailure(err)) {
        try { await assignmentClaims.markState("write-failed"); } catch { /* release remains operation-owned */ }
        try {
          await assignmentClaims.release();
          assignmentClaims = null;
        } catch (releaseError) {
          if (operationLedgerReserved && assignmentOperation) {
            try { await matchOperationLedger.markOperationFailed(assignmentOperation.operationId, err.code || err.name, "release-pending"); } catch { /* preserve unresolved ledger */ }
          }
          return res.status(202).json({
            success: false,
            operationId: assignmentOperation?.operationId,
            matchId: assignmentOperation?.matchId,
            ...(operationLedgerReserved ? { operation: await matchOperationLedger.loadMatchOperation(assignmentOperation.operationId).then(matchOperationLedger.publicOperation).catch(() => null) } : {}),
            assignmentCoordination: assignmentOperationResponse(assignmentOperation, "release-pending"),
            message: "Match update failed, but assignment coordination could not be released. Do not retry until the operation is reconciled.",
          });
        }
        if (operationLedgerReserved && assignmentOperation) {
          try { await matchOperationLedger.markOperationFailed(assignmentOperation.operationId, err.code || err.name, "released"); } catch { /* a pending ledger blocks reuse */ }
        }
      } else {
        try { await assignmentClaims.markState("write-outcome-unknown"); } catch { /* retain the claims */ }
        if (operationLedgerReserved && assignmentOperation) {
          try { await matchOperationLedger.markOperationUncertain(assignmentOperation.operationId, "pending"); } catch { /* keep the assignment operation reserved */ }
        }
        return res.status(202).json({
          success: false,
          operationId: assignmentOperation?.operationId,
          matchId: assignmentOperation?.matchId,
          ...(operationLedgerReserved ? { operation: await matchOperationLedger.loadMatchOperation(assignmentOperation.operationId).then(matchOperationLedger.publicOperation).catch(() => null) } : {}),
          assignmentCoordination: assignmentOperationResponse(assignmentOperation, "write-outcome-unknown"),
          message: "Match persistence could not be confirmed. Do not submit a new operation; reconcile using this operation ID.",
        });
      }
    } else if (!savedMatch && assignmentClaims && !matchWriteStarted) {
      try {
        await assignmentClaims.release();
        assignmentClaims = null;
      } catch (releaseError) {
        if (operationLedgerReserved && assignmentOperation) {
          try { await matchOperationLedger.markOperationFailed(assignmentOperation.operationId, err.code || err.name, "release-pending"); } catch { /* preserve unresolved operation */ }
        }
        return res.status(202).json({
          success: false,
          operationId: assignmentOperation?.operationId,
          matchId: assignmentOperation?.matchId,
          ...(operationLedgerReserved ? { operation: await matchOperationLedger.loadMatchOperation(assignmentOperation.operationId).then(matchOperationLedger.publicOperation).catch(() => null) } : {}),
          assignmentCoordination: assignmentOperationResponse(assignmentOperation, "release-pending"),
          message: "The match write did not start, but assignment coordination could not be released.",
        });
      }
      if (operationLedgerReserved && assignmentOperation) {
        try { await matchOperationLedger.markOperationFailed(assignmentOperation.operationId, err.code || err.name, "released"); } catch { /* operation remains reserved if status cannot be confirmed */ }
      }
    } else if (!savedMatch && matchWriteStarted && assignmentOperation && !knownMatchWriteFailure(err) && ![
      "TOURNAMENT_NOT_FOUND", "TOURNAMENT_ASSIGNMENT_GUARD_INVALID", "TOURNAMENT_ASSIGNMENT_CLAIM_NOT_ACQUIRED",
      "TOURNAMENT_ASSIGNMENT_OPERATION_ID_REQUIRED", "TOURNAMENT_ASSIGNMENT_OPERATION_TYPE_INVALID",
    ].includes(err.code)) {
      return res.status(202).json({
        success: false,
        operationId: assignmentOperation.operationId,
        matchId: assignmentOperation.matchId,
        assignmentCoordination: assignmentOperationResponse(assignmentOperation, "write-outcome-unknown"),
        message: "Match persistence could not be confirmed. Retry only with this same operation ID after reconciliation.",
      });
    }
    if (savedMatch) {
      console.error("Match was saved but a later update response step failed");
      return res.status(202).json({
        success: true,
        message: "Match saved; follow-up status could not be confirmed. Do not submit the match again.",
        match: serializeMatch(savedMatch),
        ...(operationLedgerReserved && assignmentOperation ? {
          operation: await matchOperationLedger.loadMatchOperation(assignmentOperation.operationId).then(matchOperationLedger.publicOperation).catch(() => null),
        } : {}),
        associationStatus: "pending",
        assignmentCoordination: { status: "unknown", tournamentId: savedMatch.tournament ? String(savedMatch.tournament) : null },
        standings: { status: "stale", refreshedTournamentIds: [], staleTournamentIds: [savedMatch.tournament].filter(Boolean).map(String) },
        leaderboards: { status: "pending", refreshedTournamentIds: [], pendingTournamentIds: [savedMatch.tournament].filter(Boolean).map(String), outcomes: [] },
        playerStatistics: { status: "pending", reason: "follow-up-status-unconfirmed" },
      });
    }
    if (err.code === "MATCH_OPERATION_ID_CONFLICT" || err.code === "MATCH_OPERATION_TRANSITION_CONFLICT") {
      return res.status(409).json({ success: false, code: err.code, operationId: assignmentOperation?.operationId, message: err.message });
    }
    if (err.code === "TOURNAMENT_ASSIGNMENT_GUARD_INVALID") {
      return res.status(409).json({ success: false, code: err.code, message: err.message });
    }
    if (err.code === "TOURNAMENT_DELETION_IN_PROGRESS" || err.code === "TOURNAMENT_ASSIGNMENT_CLAIM_NOT_ACQUIRED") {
      return res.status(409).json({ success: false, code: err.code, message: err.message });
    }
    if (err.code === "TOURNAMENT_ASSIGNMENT_OPERATION_ID_REQUIRED") return res.status(400).json({ success: false, code: err.code, message: err.message });
    if (err.code === "TOURNAMENT_NOT_FOUND") return res.status(404).json({ success: false, message: "Tournament not found" });
    if (err.name === "VersionError") return res.status(409).json({ success: false, message: "Match changed while it was being edited" });
    const status = err.name === "ValidationError" || err.name === "CastError" ? 400 : 500;
    res.status(status).json({ success: false, message: status === 500 ? "Unable to update match" : err.message });
  }
};

const findTournamentReferencesForMatch = (matchId) =>
  Tournament.find({ matches: matchId }).select("_id").sort({ _id: 1 }).lean();

const cleanupTournamentReferencesForDeletedMatch = async (matchId, currentTournamentId) => {
  const affectedIds = new Set();
  const remainingIds = new Set();
  const currentId = currentTournamentId == null
    ? ""
    : String(currentTournamentId?._id || currentTournamentId).trim();
  if (currentId) affectedIds.add(currentId);

  let discoveryFailed = false;
  let cleanupFailed = false;
  let verificationFailed = false;

  try {
    const references = await findTournamentReferencesForMatch(matchId);
    if (!Array.isArray(references)) throw new Error("Tournament reference query returned an invalid result");
    for (const tournament of references) {
      const id = tournament?._id == null ? "" : String(tournament._id).trim();
      if (id) affectedIds.add(id);
    }
  } catch (error) {
    discoveryFailed = true;
    console.error("Failed to discover tournament references for deleted match");
  }

  try {
    const result = await Tournament.updateMany(
      { matches: matchId },
      { $pull: { matches: matchId } },
    );
    if (!result || result.acknowledged !== true) {
      throw new Error("Tournament reference cleanup was not acknowledged");
    }
  } catch (error) {
    cleanupFailed = true;
    console.error("Failed to remove deleted match from tournament references");
  }

  try {
    const remaining = await findTournamentReferencesForMatch(matchId);
    if (!Array.isArray(remaining)) throw new Error("Tournament reference verification returned an invalid result");
    for (const tournament of remaining) {
      const id = tournament?._id == null ? "" : String(tournament._id).trim();
      if (id) {
        affectedIds.add(id);
        remainingIds.add(id);
      }
    }
  } catch (error) {
    verificationFailed = true;
    console.error("Failed to verify tournament reference cleanup for deleted match");
  }

  return {
    affectedTournamentIds: [...affectedIds],
    affectedTournamentIdsComplete: !discoveryFailed && !verificationFailed,
    remainingTournamentIds: [...remainingIds],
    remainingTournamentIdsComplete: !verificationFailed,
    failed: discoveryFailed || cleanupFailed || verificationFailed || remainingIds.size > 0,
  };
};

exports.deleteMatch = async (req, res) => {
  try {
    const lookupQuery = selectIfSupported(
      Match.findById(req.params.id),
      "+creationOperationId +creationRequestHash",
    );
    const initialMatch = await lookupQuery;
    if (!initialMatch) {
      return res.status(404).json({
        success: false,
        deleted: false,
        message: "Match not found",
        code: "MATCH_NOT_FOUND",
      });
    }

    let createDeletion = null;
    let createOperationTombstone = null;
    let createOperationTombstoneFailed = false;
    if (initialMatch.creationOperationId) {
      try {
        createDeletion = await matchOperationLedger.beginCreateOperationDeletion({
          operationId: initialMatch.creationOperationId,
          matchId: initialMatch._id,
          requestHash: initialMatch.creationRequestHash,
          destinationTournamentId: initialMatch.tournament || null,
        });
      } catch (error) {
        const current = await matchOperationLedger.loadMatchOperation(initialMatch.creationOperationId).catch(() => null);
        return res.status(202).json({
          success: false,
          deleted: false,
          code: error.code || "MATCH_DELETE_COORDINATION_PENDING",
          matchId: String(initialMatch._id),
          createOperation: current ? matchOperationLedger.publicOperation(current) : {
            operationId: initialMatch.creationOperationId,
            operationType: "match-create",
            matchId: String(initialMatch._id),
            status: "uncertain",
            claimStatus: "unknown",
          },
          message: "Match deletion did not proceed because its create operation could not be safely fenced. Reconcile the operation before retrying.",
        });
      }
      if (!createDeletion.acquired) {
        return res.status(202).json({
          success: false,
          deleted: false,
          code: "MATCH_CREATE_OPERATION_BUSY",
          matchId: String(initialMatch._id),
          createOperation: matchOperationLedger.publicOperation(createDeletion.record),
          message: "A create or deletion transition owns this operation. No Match deletion was attempted; reconcile and retry after it is terminal.",
        });
      }
    }

    let match = null;
    let deleteOutcomeUncertain = false;
    try {
      const deletionQuery = selectIfSupported(
        Match.findByIdAndDelete(initialMatch._id),
        "+creationOperationId +creationRequestHash",
      );
      match = await deletionQuery;
    } catch (error) {
      // A network or database error may arrive after the delete was applied.
      // Keep the deleting fence until absence or a successful delete is confirmed.
      const check = await Match.findById(initialMatch._id).select("_id").lean().catch(() => undefined);
      if (check) {
        deleteOutcomeUncertain = true;
      } else if (check === undefined) {
        deleteOutcomeUncertain = true;
      } else {
        match = initialMatch;
      }
      if (deleteOutcomeUncertain) {
        const current = initialMatch.creationOperationId
          ? await matchOperationLedger.loadMatchOperation(initialMatch.creationOperationId).catch(() => null)
          : null;
        return res.status(202).json({
          success: false,
          deleted: null,
          code: "MATCH_DELETE_OUTCOME_UNKNOWN",
          matchId: String(initialMatch._id),
          ...(current ? { createOperation: matchOperationLedger.publicOperation(current) } : {}),
          message: "The delete outcome could not be confirmed. The Match will not be reported as deleted until its absence and operation tombstone are reconciled.",
        });
      }
      console.error("Match deletion was confirmed by a follow-up absence check", error.code || error.name || "unknown");
    }

    if (!match) {
      const check = await Match.findById(initialMatch._id).select("_id").lean().catch(() => undefined);
      if (check) {
        if (createDeletion?.acquired) {
          try { await matchOperationLedger.restoreCreateOperationAfterDeleteFailure(initialMatch.creationOperationId, createDeletion.token); }
          catch { /* retain the deleting fence if restoration cannot be confirmed */ }
        }
        return res.status(409).json({
          success: false,
          deleted: false,
          code: "MATCH_DELETE_NOT_APPLIED",
          matchId: String(initialMatch._id),
          message: "The Match still exists; deletion was not confirmed. Reload it before retrying.",
        });
      }
      if (check === undefined) {
        return res.status(202).json({
          success: false,
          deleted: null,
          code: "MATCH_DELETE_OUTCOME_UNKNOWN",
          matchId: String(initialMatch._id),
          message: "The Match is absent or unavailable to verify. Deletion remains pending reconciliation.",
        });
      }
      // Another deletion won after our initial read. Treat the confirmed
      // absence as success and finish this operation's tombstone below.
      match = initialMatch;
    }

    if (createDeletion?.acquired) {
      try {
        const tombstone = await matchOperationLedger.finishCreateOperationDeletion(
          initialMatch.creationOperationId,
          createDeletion.token,
          "deleted",
        );
        createOperationTombstone = matchOperationLedger.publicOperation(tombstone);
      } catch (error) {
        createOperationTombstoneFailed = true;
        const current = await matchOperationLedger.loadMatchOperation(initialMatch.creationOperationId).catch(() => null);
        createOperationTombstone = current ? matchOperationLedger.publicOperation(current) : {
          operationId: initialMatch.creationOperationId,
          operationType: "match-create",
          matchId: String(initialMatch._id),
          status: "deleting",
          claimStatus: "unknown",
        };
        console.error("Match was deleted but its create-operation tombstone remains pending", error.code || "unknown");
      }
    }

    const association = await cleanupTournamentReferencesForDeletedMatch(match._id, match.tournament);
    const deletionDetails = {
      deleted: true,
      matchId: String(match._id),
      affectedTournamentIds: association.affectedTournamentIds,
      affectedTournamentIdsComplete: association.affectedTournamentIdsComplete,
      remainingTournamentIds: association.remainingTournamentIds,
      remainingTournamentIdsComplete: association.remainingTournamentIdsComplete,
      ...(createOperationTombstone ? { createOperation: createOperationTombstone } : {}),
    };
    let standingsFailed = false;
    let leaderboardFailed = false;
    let playerStatisticsFailed = false;
    const standings = {
      status: association.affectedTournamentIds.length ? "rebuilt" : "not-affected",
      refreshedTournamentIds: [],
      staleTournamentIds: [],
    };
    const leaderboards = {
      status: "not-affected",
      refreshedTournamentIds: [],
      pendingTournamentIds: [],
      outcomes: [],
      publication: null,
    };

    for (const tournamentId of association.affectedTournamentIds) {
      try {
        await exports.rebuildPointsTable(tournamentId);
        standings.refreshedTournamentIds.push(tournamentId);
      } catch (error) {
        standingsFailed = true;
        standings.staleTournamentIds.push(tournamentId);
        console.error("Failed to rebuild tournament standings after match deletion");
      }

      if (match.status === "completed") {
        leaderboards.status = "rebuilt";
        try {
          const result = await exports.rebuildPlayerLeaderboards(tournamentId);
          const publication = result?.publication || { status: "failed", reason: "rebuild-failed" };
          leaderboards.outcomes.push({ tournamentId, publication });
          if (publication.status === "published") {
            leaderboards.refreshedTournamentIds.push(tournamentId);
          } else {
            leaderboardFailed = true;
            leaderboards.pendingTournamentIds.push(tournamentId);
          }
        } catch (error) {
          leaderboardFailed = true;
          leaderboards.pendingTournamentIds.push(tournamentId);
          leaderboards.outcomes.push({
            tournamentId,
            publication: { status: "failed", reason: "rebuild-failed" },
          });
          console.error("Failed to rebuild tournament leaderboard after match deletion");
        }
      }
    }

    if (match.status === "completed") {
      try {
        const rebuilt = await playerController.rebuildAllPlayerStats();
        if (rebuilt !== true) playerStatisticsFailed = true;
      } catch (error) {
        playerStatisticsFailed = true;
        console.error("Failed to rebuild player statistics after match deletion");
      }
    }

    if (leaderboards.status === "rebuilt") {
      const publications = leaderboards.outcomes.map(({ publication }) => publication.status);
      leaderboards.status = leaderboardFailed ? "pending" : "rebuilt";
      const aggregatePublication = publications.includes("failed")
        ? "failed"
        : publications.includes("skipped")
          ? "skipped"
          : "published";
      leaderboards.publication = {
        status: aggregatePublication,
        outcomes: leaderboards.outcomes,
      };
    }

    standings.status = standingsFailed ? "stale" : standings.status;
    const playerStatistics = {
      status: match.status !== "completed"
        ? "not-affected"
        : playerStatisticsFailed ? "pending" : "rebuilt",
      ...(playerStatisticsFailed ? { reason: "rebuild-failed" } : {}),
    };
    const followUpPending = association.failed || standingsFailed || leaderboardFailed || playerStatisticsFailed || createOperationTombstoneFailed;
    const associationStatus = association.failed
      ? "pending"
      : association.affectedTournamentIds.length ? "cleaned" : "not-affected";
    const responseBody = {
      success: true,
      ...deletionDetails,
      associationStatus,
      standings,
      leaderboards,
      playerStatistics,
    };

    if (followUpPending) {
      return res.status(202).json({
        ...responseBody,
        message: "Match deleted; one or more follow-up operations are pending recovery.",
      });
    }
    return res.json({
      ...responseBody,
      message: "Match deleted and all reported follow-up work completed.",
    });
  } catch (err) { sendInternalError(res, "Delete match", err); }
};


/* Live scoring mutations are implemented exclusively in liveScoringController.js. */

const inferResultState = classifyMatchResult;

async function rebuildPointsTable(tournamentId) {
  if (!tournamentId) throw new Error("A tournament ID is required to rebuild standings");
  const tourney = await Tournament.findById(tournamentId);
  if (!tourney) throw new Error("Tournament not found while rebuilding standings");
  if (!Array.isArray(tourney.teams)) throw new Error("Tournament teams are invalid; standings were not rebuilt");

  const referenceIds = [...new Set((Array.isArray(tourney.matches) ? tourney.matches : [])
    .filter(Boolean)
    .map((match) => String(match?._id || match)))];
  const legacyOwnerDocuments = referenceIds.length
    ? await Tournament.find({ matches: { $in: referenceIds } }).select("_id matches").lean()
    : [];
  const legacyOwners = buildLegacyOwnerIndex(legacyOwnerDocuments);
  // The authoritative branch recovers assigned matches even when the legacy
  // array is missing them. The compatibility branch only admits a genuinely
  // absent database field; explicit nulls and other tournament IDs are excluded.
  const candidates = await Match.find({
    status: "completed",
    $or: [
      { tournament: tourney._id },
      { _id: { $in: referenceIds }, tournament: { $exists: false } },
    ],
  }).lean();
  const seenMatchIds = new Set();
  const ambiguousLegacyMatchIds = new Set();
  const tournamentMatches = candidates.filter((match) => {
    const matchId = match?._id == null ? "" : String(match._id);
    if (!matchId || seenMatchIds.has(matchId) || match.status !== "completed") return false;
    seenMatchIds.add(matchId);
    const ownership = resolveTournamentOwnership(match, tourney._id, legacyOwners);
    if (ownership.kind === "ambiguous") ambiguousLegacyMatchIds.add(matchId);
    return ownership.kind === "assigned" || ownership.kind === "legacy";
  });

  const table = {};
  tourney.teams.forEach(t => {
    table[t] = { team: t, played: 0, won: 0, lost: 0, tied: 0, nr: 0, points: 0, nrr: "0.000", totalRuns: 0, totalBalls: 0, totalRunsConceded: 0, totalBallsBowled: 0 };
  });

  tournamentMatches.forEach(m => {
    if (!m || m.status !== "completed") return;

    const result = inferResultState(m);
    if (!["win", "tie", "no-result"].includes(result.kind)) return;

    const tA = m.teamA;
    const tB = m.teamB;
    if (!table[tA]) table[tA] = { team: tA, played: 0, won: 0, lost: 0, tied: 0, nr: 0, points: 0, nrr: "0.000", totalRuns: 0, totalBalls: 0, totalRunsConceded: 0, totalBallsBowled: 0 };
    if (!table[tB]) table[tB] = { team: tB, played: 0, won: 0, lost: 0, tied: 0, nr: 0, points: 0, nrr: "0.000", totalRuns: 0, totalBalls: 0, totalRunsConceded: 0, totalBallsBowled: 0 };

    table[tA].played++;
    table[tB].played++;

    if (result.kind === "win" && result.winner === tA) { table[tA].won++; table[tA].points += 2; table[tB].lost++; }
    else if (result.kind === "win" && result.winner === tB) { table[tB].won++; table[tB].points += 2; table[tA].lost++; }
    else if (result.kind === "tie") { table[tA].tied++; table[tB].tied++; table[tA].points += 1; table[tB].points += 1; }
    else if (result.kind === "no-result") { table[tA].nr++; table[tB].nr++; }

    // No-result matches have no valid score comparison or net run rate.
    if (result.kind === "no-result") return;

    const inn1 = m.innings1;
    const inn2 = m.innings2;
    if (inn1 && inn1.balls > 0) {
      const batTeam = inn1.battingTeam === tA ? tA : tB;
      const bowlTeam = batTeam === tA ? tB : tA;
      const maxWicketsForNRR = maxWicketsForTeam(m, batTeam);
      let b = inn1.balls;
      if (inn1.wickets >= maxWicketsForNRR) b = (m.overs || 20) * 6;
      table[batTeam].totalRuns += inn1.runs;
      table[batTeam].totalBalls += b;
      table[bowlTeam].totalRunsConceded += inn1.runs;
      table[bowlTeam].totalBallsBowled += b;
    }
    if (inn2 && inn2.balls > 0) {
      const batTeam = inn2.battingTeam === tA ? tA : tB;
      const bowlTeam = batTeam === tA ? tB : tA;
      const maxWicketsForNRR = maxWicketsForTeam(m, batTeam);
      let b = inn2.balls;
      if (inn2.wickets >= maxWicketsForNRR) b = (m.overs || 20) * 6;
      table[batTeam].totalRuns += inn2.runs;
      table[batTeam].totalBalls += b;
      table[bowlTeam].totalRunsConceded += inn2.runs;
      table[bowlTeam].totalBallsBowled += b;
    }
  });

  Object.values(table).forEach(row => {
    const scoredOvers = row.totalBalls / 6;
    const concededOvers = row.totalBallsBowled / 6;
    const scoredRate = scoredOvers > 0 ? row.totalRuns / scoredOvers : 0;
    const concededRate = concededOvers > 0 ? row.totalRunsConceded / concededOvers : 0;
    const nrr = scoredRate - concededRate;
    row.nrr = (nrr > 0 ? "+" : "") + nrr.toFixed(3);
  });

  tourney.pointsTable = Object.values(table).sort((a, b) =>
    b.points - a.points ||
    b.won - a.won ||
    parseFloat(b.nrr) - parseFloat(a.nrr)
  );
  tourney.ambiguousLegacyMatchIds = [...ambiguousLegacyMatchIds].sort();
  await tourney.save();
  Object.defineProperty(tourney.pointsTable, "ambiguousLegacyMatchIds", {
    value: tourney.ambiguousLegacyMatchIds,
    enumerable: false,
  });
  return tourney.pointsTable;
}

// Rebuild player leaderboards (tournament-level) by aggregating match.statistics
const LEADERBOARD_SOURCE_FIELDS = "_id tournament status phase result resultData.type updatedAt __v";
const LEADERBOARD_MATCH_FIELDS = [
  LEADERBOARD_SOURCE_FIELDS,
  "statistics.players",
  "innings1.batsmen innings1.bowlers",
  "innings2.batsmen innings2.bowlers",
].join(" ");
const LEADERBOARD_CATEGORIES = ["overall", "sixes", "fours", "strike", "economy", "average", "bowlingAverage"];

const referencedMatchIds = (tournament) => [...new Set(
  (Array.isArray(tournament.matches) ? tournament.matches : [])
    .filter(Boolean)
    .map((match) => String(match?._id || match)),
)];

const loadTournamentMatches = async (tournament, select) => {
  const referenceIds = referencedMatchIds(tournament);
  const candidates = await Match.find({
    status: "completed",
    $or: [
      { tournament: tournament._id },
      { _id: { $in: referenceIds } },
    ],
  }).select(select).lean();
  const missingFieldIds = candidates
    .filter((match) => match && !Object.prototype.hasOwnProperty.call(match, "tournament"))
    .map((match) => String(match._id));
  const ownerDocuments = missingFieldIds.length
    ? await Tournament.find({ matches: { $in: missingFieldIds } }).select("_id matches").lean()
    : [];
  const legacyOwners = buildLegacyOwnerIndex(ownerDocuments);
  const seen = new Set();
  return candidates.filter((match) => {
    const id = match?._id == null ? "" : String(match._id);
    if (!id || seen.has(id) || !isEligibleTournamentLeaderboardMatch(match)) return false;
    const ownership = resolveTournamentOwnership(match, tournament._id, legacyOwners);
    if (ownership.kind !== "assigned" && ownership.kind !== "legacy") return false;
    seen.add(id);
    return true;
  });
};

const sourceHashForMatches = (matches) => {
  if (!Array.isArray(matches) || matches.some((match) =>
    !Number.isInteger(match?.__v) || match.__v < 0 ||
    match.updatedAt == null || !Number.isFinite(new Date(match.updatedAt).getTime()))) {
    return null;
  }
  const source = matches.map((match) => [
    String(match._id),
    String(match.tournament || ""),
    match.__v,
    new Date(match.updatedAt).toISOString(),
    match.status,
    match.phase,
    match.result,
    match.resultData?.type,
  ]).sort((a, b) => a[0].localeCompare(b[0]));
  return createHash("sha256").update(JSON.stringify(source)).digest("hex");
};

const hasCompleteLeaderboardProjection = (leaderboards) =>
  Boolean(leaderboards && LEADERBOARD_CATEGORIES.every((category) => Array.isArray(leaderboards[category])));

const statNumber = (value, label) => {
  if (value == null || value === "") return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`Invalid ${label} in tournament player statistics`);
  }
  return number;
};

const normalizeInningsForStatistics = (innings, inningsName) => {
  if (innings == null) return innings;
  if (typeof innings !== "object" || Array.isArray(innings)) {
    throw new Error(`Invalid ${inningsName} data for tournament player statistics`);
  }
  const normalizeRows = (rows, fields, label) => {
    if (rows == null) return [];
    if (!Array.isArray(rows)) throw new Error(`Invalid ${label} rows for tournament player statistics`);
    return rows.map((row, index) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        throw new Error(`Invalid ${label} row ${index} for tournament player statistics`);
      }
      const normalized = { ...row };
      if (!String(row.playerId || "").trim()) delete normalized._id;
      fields.forEach((field) => {
        normalized[field] = statNumber(row[field], `${label}.${field}`);
      });
      return normalized;
    });
  };
  const commentary = Array.isArray(innings.commentary)
    ? innings.commentary.map((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error(`Invalid ${inningsName} commentary row ${index} for tournament player statistics`);
      }
      return {
        ...entry,
        runs: statNumber(entry.runs, `${inningsName}.commentary.runs`),
        ...(entry.batsmanRuns == null ? {} : {
          batsmanRuns: statNumber(entry.batsmanRuns, `${inningsName}.commentary.batsmanRuns`),
        }),
      };
    })
    : innings.commentary;
  return {
    ...innings,
    batsmen: normalizeRows(innings.batsmen, ["runs", "balls", "fours", "sixes"], `${inningsName}.batsmen`),
    bowlers: normalizeRows(innings.bowlers, ["wickets", "balls", "runs", "maidens"], `${inningsName}.bowlers`),
    commentary,
  };
};

const statisticsPlayersForMatch = (match) => {
  const existingPlayers = match.statistics?.players;
  if (Array.isArray(existingPlayers) && existingPlayers.length > 0) return existingPlayers;

  if (!["innings1", "innings2"].some((key) => match[key] != null)) return [];

  const fallbackMatch = {
    ...match,
    innings1: normalizeInningsForStatistics(match.innings1, "innings1"),
    innings2: normalizeInningsForStatistics(match.innings2, "innings2"),
  };
  const hasInningsPlayers = ["innings1", "innings2"].some((key) =>
    fallbackMatch[key] && (fallbackMatch[key].batsmen.length > 0 || fallbackMatch[key].bowlers.length > 0));
  if (!hasInningsPlayers) return [];
  const players = computeMatchStatistics(fallbackMatch).players;
  const dismissalStateByPlayer = new Map();
  for (const key of ["innings1", "innings2"]) {
    for (const batter of fallbackMatch[key]?.batsmen || []) {
      const participant = normalizeParticipant(batter);
      const playerKey = participantKey(participant);
      if (!playerKey) continue;
      const known = typeof batter.isOut === "boolean";
      dismissalStateByPlayer.set(playerKey, (dismissalStateByPlayer.get(playerKey) ?? true) && known);
    }
  }
  return players.map((player) => {
    const playerKey = participantKey(normalizeParticipant(player));
    if (dismissalStateByPlayer.get(playerKey) !== false) return player;
    const { outs: _outs, ...playerWithoutDismissalCount } = player;
    return playerWithoutDismissalCount;
  });
};

const loadLegacyLeaderboardCommentary = async (matches) => {
  const fallbackIds = matches
    .filter((match) => (!Array.isArray(match.statistics?.players) || match.statistics.players.length === 0) &&
      ["innings1", "innings2"].some((key) =>
        Array.isArray(match[key]?.batsmen) && match[key].batsmen.length > 0 ||
        Array.isArray(match[key]?.bowlers) && match[key].bowlers.length > 0))
    .map((match) => match._id);
  if (fallbackIds.length === 0) return matches;

  const commentaryMatches = await Match.find({ _id: { $in: fallbackIds } })
    .select("innings1.commentary innings2.commentary")
    .lean();
  const commentaryById = new Map(commentaryMatches.map((match) => [String(match._id), match]));
  const fallbackIdSet = new Set(fallbackIds.map(String));
  return matches.map((match) => {
    if (!fallbackIdSet.has(String(match._id))) return match;
    const source = commentaryById.get(String(match._id));
    if (!source) return match;
    return {
      ...match,
      innings1: match.innings1 ? { ...match.innings1, commentary: source.innings1?.commentary } : match.innings1,
      innings2: match.innings2 ? { ...match.innings2, commentary: source.innings2?.commentary } : match.innings2,
    };
  });
};

const calculatePlayerLeaderboards = (matches) => {
  const aggregate = new Map();
  for (const match of matches) {
    const players = statisticsPlayersForMatch(match);
    for (const player of players) {
      if (!player || typeof player !== "object" || Array.isArray(player)) {
        throw new Error("Invalid player row in tournament statistics");
      }
      const participant = normalizeParticipant(player);
      const stablePlayerId = String(player.playerId || "").trim();
      if (!stablePlayerId || !participant.nameSnapshot) continue;

      const fields = ["runs", "balls", "fours", "sixes", "wickets", "ballsBowled", "runsConceded", "maidens", "points"];
      const values = Object.fromEntries(fields.map((field) => [
        field,
        statNumber(player[field], `players.${field}`),
      ]));
      const hasOuts = player.outs != null && player.outs !== "";
      const outs = hasOuts ? statNumber(player.outs, "players.outs") : 0;
      const id = stablePlayerId;
      const destination = aggregate.get(id) || {
        playerId: id,
        _id: id,
        name: participant.nameSnapshot,
        nameSnapshot: participant.nameSnapshot,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        wickets: 0,
        ballsBowled: 0,
        runsConceded: 0,
        maidens: 0,
        points: 0,
        outs: 0,
        outsKnown: true,
      };
      if (!destination.nameSnapshot && participant.nameSnapshot) {
        destination.name = participant.nameSnapshot;
        destination.nameSnapshot = participant.nameSnapshot;
      }
      fields.forEach((field) => { destination[field] += values[field]; });
      if (hasOuts) destination.outs += outs;
      else destination.outsKnown = false;
      aggregate.set(id, destination);
    }
  }

  const players = [...aggregate.values()].map((player) => {
    const strikeRate = player.balls > 0 ? (player.runs / player.balls) * 100 : 0;
    const overs = player.ballsBowled / 6;
    const economy = player.ballsBowled > 0 ? player.runsConceded / overs : null;
    const battingAverage = player.outsKnown
      ? (player.outs > 0 ? player.runs / player.outs : player.runs)
      : null;
    const bowlingAverage = player.wickets > 0 ? player.runsConceded / player.wickets : null;
    const { outs: _outs, outsKnown: _outsKnown, ...publicPlayer } = player;
    return {
      ...publicPlayer,
      strikeRate: Math.round(strikeRate),
      economy: economy === null ? null : Number(economy.toFixed(2)),
      overs: Number(overs.toFixed(2)),
      average: battingAverage === null ? null : Number(battingAverage.toFixed(2)),
      battingAverage: battingAverage === null ? null : Number(battingAverage.toFixed(2)),
      bowlingAverage: bowlingAverage === null ? null : Number(bowlingAverage.toFixed(2)),
    };
  });

  const overall = players.filter((player) => player.points > 0)
    .sort((a, b) => b.points - a.points || b.wickets - a.wickets || b.runs - a.runs).slice(0, 50);
  const sixes = players.filter((player) => player.sixes > 0)
    .sort((a, b) => b.sixes - a.sixes || b.runs - a.runs).slice(0, 20);
  const fours = players.filter((player) => player.fours > 0)
    .sort((a, b) => b.fours - a.fours || b.runs - a.runs).slice(0, 20);
  const strike = players.filter((player) => player.balls >= 10)
    .sort((a, b) => b.strikeRate - a.strikeRate).slice(0, 20);
  const economy = players.filter((player) => player.ballsBowled >= 6)
    .sort((a, b) => (a.economy ?? 999) - (b.economy ?? 999)).slice(0, 20);
  const average = players.filter((player) => player.runs >= 20 && player.battingAverage !== null)
    .sort((a, b) => b.battingAverage - a.battingAverage || b.runs - a.runs).slice(0, 20);
  const bowlingAverage = players.filter((player) => player.wickets > 0)
    .sort((a, b) => a.bowlingAverage - b.bowlingAverage || b.wickets - a.wickets).slice(0, 20);
  return { overall, sixes, fours, strike, economy, average, bowlingAverage };
};

const persistPlayerLeaderboardSnapshot = async (tournament, leaderboards, sourceHash) => {
  if (!sourceHash) return false;
  const revision = Number(tournament.playerLeaderboardRevision) || 0;
  const filter = { _id: tournament._id };
  if (Array.isArray(tournament.matches)) filter.matches = tournament.matches;
  filter.playerLeaderboardRevision = revision === 0 ? { $in: [0, null] } : revision;
  const result = await Tournament.updateOne(filter, {
    $set: { playerLeaderboards: leaderboards, playerLeaderboardSourceHash: sourceHash },
    $inc: { playerLeaderboardRevision: 1 },
  });
  return (result.matchedCount || result.n || 0) > 0;
};

const invalidatePlayerLeaderboardSnapshot = async (tournamentId, revision, sourceHash) => {
  const result = await Tournament.updateOne({
    _id: tournamentId,
    playerLeaderboardRevision: revision,
    playerLeaderboardSourceHash: sourceHash,
  }, {
    $set: { playerLeaderboardSourceHash: "" },
  });
  return (result.matchedCount || result.n || 0) > 0;
};

const leaderboardRebuildResult = (status, leaderboards, details = {}) => ({
  ...(leaderboards || {}),
  publication: { status, ...details },
});

exports.rebuildPlayerLeaderboards = async (tournamentId, { persist = true } = {}) => {
  if (!tournamentId) return leaderboardRebuildResult("failed", null, { reason: "invalid-tournament-id" });
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const tourney = await Tournament.findById(tournamentId)
        .select("matches +playerLeaderboardRevision")
        .lean();
      if (!tourney) return leaderboardRebuildResult("failed", null, { reason: "tournament-not-found" });
      const matches = await loadLegacyLeaderboardCommentary(
        await loadTournamentMatches(tourney, LEADERBOARD_MATCH_FIELDS),
      );
      const leaderboards = calculatePlayerLeaderboards(matches);
      if (!persist) return leaderboardRebuildResult("calculated", leaderboards, { reason: "persistence-disabled" });

      const sourceHash = sourceHashForMatches(matches);
      if (!sourceHash) {
        return leaderboardRebuildResult("skipped", leaderboards, { reason: "invalid-source-markers" });
      }
      const currentSourceMatches = await loadTournamentMatches(tourney, LEADERBOARD_SOURCE_FIELDS);
      if (sourceHashForMatches(currentSourceMatches) !== sourceHash) continue;
      const publishedRevision = (Number(tourney.playerLeaderboardRevision) || 0) + 1;
      if (await persistPlayerLeaderboardSnapshot(tourney, leaderboards, sourceHash)) {
        const verifiedSourceMatches = await loadTournamentMatches(tourney, LEADERBOARD_SOURCE_FIELDS);
        if (sourceHashForMatches(verifiedSourceMatches) === sourceHash) {
          return leaderboardRebuildResult("published", leaderboards, {
            sourceHash,
            revision: publishedRevision,
          });
        }
        await invalidatePlayerLeaderboardSnapshot(tournamentId, publishedRevision, sourceHash);
      }
    }
    const error = new Error("Tournament leaderboard changed during repeated rebuild attempts");
    error.code = "SOURCE_CHANGED_DURING_REBUILD";
    throw error;
  } catch (e) {
    console.error("rebuildPlayerLeaderboards failed");
    return leaderboardRebuildResult("failed", null, {
      reason: e?.code === "SOURCE_CHANGED_DURING_REBUILD" ? "source-changed-during-rebuild" : "rebuild-failed",
    });
  }
};

exports.getPlayerLeaderboards = async (tournamentId) => {
  if (!tournamentId) return null;
  const tourney = await Tournament.findById(tournamentId)
    .select("matches playerLeaderboards +playerLeaderboardRevision +playerLeaderboardSourceHash")
    .lean();
  if (!tourney) return null;
  const matches = await loadTournamentMatches(tourney, LEADERBOARD_SOURCE_FIELDS);
  const sourceHash = sourceHashForMatches(matches);
  if (sourceHash && tourney.playerLeaderboardSourceHash === sourceHash &&
      hasCompleteLeaderboardProjection(tourney.playerLeaderboards)) {
    return leaderboardRebuildResult("published", tourney.playerLeaderboards, {
      sourceHash,
      revision: Number(tourney.playerLeaderboardRevision) || 0,
      cached: true,
    });
  }
  return exports.rebuildPlayerLeaderboards(tournamentId);
};

exports._leaderboardTest = {
  calculatePlayerLeaderboards,
  hasCompleteLeaderboardProjection,
  isEligibleTournamentLeaderboardMatch,
  loadTournamentMatches,
  persistPlayerLeaderboardSnapshot,
  dataProjection: LEADERBOARD_MATCH_FIELDS,
  metadataProjection: LEADERBOARD_SOURCE_FIELDS,
  loadLegacyLeaderboardCommentary,
  rebuildPointsTable,
  sourceHashForMatches,
  statisticsPlayersForMatch,
};

// Compute per-match statistics and decide Man of the Match
function computeMatchStatistics(match) {
  if (!match) return {
    players: [],
    manOfTheMatch: null,
    sixerKing: null,
    fourKing: null,
    highestScore: null,
    bestBowling: null,
    bestEconomy: null,
    highestStrikeRate: null,
    bestStrikeRate: null,
    bestBowlingAverage: null,
    bestBattingAverage: null
  };
  const players = new Map(); // immutable player identity -> aggregated stats

  const ensureStatisticsPlayer = (entry) => {
    const participant = normalizeParticipant(entry);
    const key = participantKey(participant);
    if (!key || !participant.nameSnapshot) return null;
    if (!players.has(key)) {
      players.set(key, {
        playerId: participant.playerId,
        _id: participant.playerId || undefined,
        name: participant.nameSnapshot,
        nameSnapshot: participant.nameSnapshot,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        outs: 0,
        wickets: 0,
        ballsBowled: 0,
        runsConceded: 0,
        maidens: 0,
        identityKey: key,
      });
    }
    return players.get(key);
  };

  const ingestInnings = (inn) => {
    if (!inn) return;
    if (Array.isArray(inn.batsmen)) {
      inn.batsmen.forEach(b => {
        const p = ensureStatisticsPlayer(b);
        if (!p) return;
        p.runs += (b.runs || 0);
        p.balls += (b.balls || 0);
        p.fours += (b.fours || 0);
        p.sixes += (b.sixes || 0);
        if (b.isOut) p.outs += 1;
      });
    }
    if (Array.isArray(inn.bowlers)) {
      inn.bowlers.forEach(b => {
        const p = ensureStatisticsPlayer(b);
        if (!p) return;
        p.wickets += (b.wickets || 0);
        p.ballsBowled += (b.balls || 0);
        p.runsConceded += (b.runs || 0);
        p.maidens += (b.maidens || 0);
      });
    }
  };

  // Use main innings (ignore super over for awards by default)
  ingestInnings(match.innings1);
  ingestInnings(match.innings2);

  // Recent (finisher) stats: collect last N balls faced per player (from commentary)
  const recentMap = new Map(); // immutable player identity -> recent legal-ball runs
  const collectRecentFrom = (inn, maxBalls = 6) => {
    if (!inn || !Array.isArray(inn.commentary)) return;
    for (const c of inn.commentary) {
      if (!c || !c.batterName) continue;
      const participant = normalizeParticipant({
        playerId: c.batterId,
        nameSnapshot: c.batterNameSnapshot || c.batterName,
      });
      const key = participantKey(participant);
      if (!key) continue;
      if (c.extraType === "wide") continue;
      const recordedBatsmanRuns = c.batsmanRuns == null
        ? (c.extraType === "noBall" ? 0 : c.runs)
        : c.batsmanRuns;
      const runsOffBat = (c.extraType === "bye" || c.extraType === "legBye")
        ? 0
        : (Number(recordedBatsmanRuns) || 0);
      const recent = recentMap.get(key) || [];
      if (recent.length < maxBalls) recent.push(runsOffBat);
      recentMap.set(key, recent);
    }
  };
  collectRecentFrom(match.innings1, 6);
  collectRecentFrom(match.innings2, 6);

  // Calculate derived metrics and points
  const playerList = [...players.values()].map(p => {
    const strikeRate = p.balls > 0 ? (p.runs / p.balls) * 100 : 0;
    const overs = p.ballsBowled ? (p.ballsBowled / 6) : 0;
    const oversDisplay = `${Math.floor((p.ballsBowled || 0) / 6)}.${(p.ballsBowled || 0) % 6}`;
    const economy = p.ballsBowled > 0 ? (p.runsConceded / overs) : null;
    const average = p.outs > 0 ? (p.runs / p.outs) : (p.runs || 0);

    // Points formula (simple heuristic)
    let points = 0;
    points += (p.runs || 0) * 1;              // 1 pt per run
    points += (p.fours || 0) * 1;             // 1 pt per four
    points += (p.sixes || 0) * 2;             // 2 pt per six
    if ((p.runs || 0) >= 50) points += 10;    // fifty bonus
    if ((p.runs || 0) >= 100) points += 20;   // century bonus
    points += (p.wickets || 0) * 25;         // 25 pt per wicket
    if ((p.wickets || 0) >= 3) points += 10;  // 3+ wicket bonus
    // Strike rate bonus requires a minimum balls faced
    const minBallsForSRBonus = 10;
    if (p.balls >= minBallsForSRBonus) {
      if (strikeRate >= 150) points += 10;
      else if (strikeRate >= 130) points += 5;
    }
    if (economy !== null) {
      if (economy < 6) points += 10;
      else if (economy < 8) points += 5;
    }

    // Finisher bonus: player's recent strike rate in last up-to-6 balls they faced
    const recent = recentMap.get(p.identityKey) || [];
    if (recent.length >= 3) {
      const recentRuns = recent.reduce((a,b) => a + (b || 0), 0);
      const recentSR = (recentRuns / recent.length) * 100;
      if (recentSR >= 200) points += 8;    // explosive finisher
      else if (recentSR >= 175) points += 5;
    }

    const { identityKey: _identityKey, ...publicPlayer } = p;
    return Object.assign({}, publicPlayer, { strikeRate: Math.round(strikeRate), economy: economy === null ? null : parseFloat(economy.toFixed(2)), overs: oversDisplay, average: parseFloat(average.toFixed(2)), points });
  });

  const emptyStatistics = {
    players: [],
    manOfTheMatch: null,
    sixerKing: null,
    fourKing: null,
    highestScore: null,
    bestBowling: null,
    bestEconomy: null,
    highestStrikeRate: null,
    bestStrikeRate: null,
    bestBowlingAverage: null,
    bestBattingAverage: null
  };

  if (playerList.length === 0) {
    match.statistics = emptyStatistics;
    return match.statistics;
  }

  // Top performers
  const sixerCandidates = playerList.slice().filter(p => (p.sixes || 0) > 0);
  const sixerKing = sixerCandidates.sort((a,b) => b.sixes - a.sixes || b.runs - a.runs)[0] || null;
  const maxSixes = sixerKing?.sixes || 0;
  const tiedSixerKings = maxSixes > 0 ? sixerCandidates.filter(p => p.sixes === maxSixes) : [];

  const fourCandidates = playerList.slice().filter(p => (p.fours || 0) > 0);
  const fourKing = fourCandidates.sort((a,b) => b.fours - a.fours || b.runs - a.runs)[0] || null;
  const maxFours = fourKing?.fours || 0;
  const tiedFourKings = maxFours > 0 ? fourCandidates.filter(p => p.fours === maxFours) : [];

  const topScore = playerList.slice().filter(p => (p.runs || 0) > 0).sort((a,b) => b.runs - a.runs || b.strikeRate - a.strikeRate)[0] || null;
  const mostHundreds = playerList.slice().filter(p => p.runs >= 100).sort((a,b) => b.runs - a.runs || b.sixes - a.sixes)[0] || null;
  const mostFifties = playerList.slice().filter(p => p.runs >= 50).sort((a,b) => b.runs - a.runs || b.fours - a.fours)[0] || null;
  const mostThirties = playerList.slice().filter(p => p.runs >= 30 && p.runs < 50).sort((a,b) => b.runs - a.runs || b.fours - a.fours)[0] || null;
  const mostFours = fourKing;
  const mostSixes = sixerKing;
  const highestStrike = playerList.slice().filter(p => p.balls > 0 && (p.runs || 0) > 0).sort((a,b) => b.strikeRate - a.strikeRate || b.runs - a.runs)[0] || null;
  const mostWickets = playerList.slice().filter(p => (p.wickets || 0) > 0).sort((a,b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded)[0] || null;
  const bestBowlingAverage = playerList.slice().filter(p => p.wickets > 0).sort((a,b) => (a.runsConceded / a.wickets) - (b.runsConceded / b.wickets) || b.wickets - a.wickets)[0] || null;
  const bestBowling = playerList.slice().filter(p => p.wickets > 0).sort((a,b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded)[0] || null;
  const mostThreeWicketsHaul = playerList.slice().filter(p => p.wickets >= 3).sort((a,b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded)[0] || null;
  const mostFiveWicketsHaul = playerList.slice().filter(p => p.wickets >= 5).sort((a,b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded)[0] || null;
  const bestEconomy = playerList.slice().filter(p => p.ballsBowled >= 6).sort((a,b) => (a.economy === null ? 1 : a.economy) - (b.economy === null ? 1 : b.economy) || b.wickets - a.wickets)[0] || null;
  const bestAverage = playerList.slice().filter(p => p.runs > 0).sort((a,b) => b.average - a.average || b.runs - a.runs)[0] || null;

  // Man of the Match by positive points, tiebreaker wickets then runs
  const mom = playerList
    .slice()
    .filter((p) => (Number(p?.points) || 0) > 0)
    .sort((a, b) => (b.points || 0) - (a.points || 0) || (b.wickets || 0) - (a.wickets || 0) || (b.runs || 0) - (a.runs || 0))[0] || null;

  const performer = (player, fields, extra = {}) => player ? {
    playerId: player.playerId || "",
    _id: player.playerId || undefined,
    name: player.nameSnapshot || player.name,
    nameSnapshot: player.nameSnapshot || player.name,
    ...Object.fromEntries(fields.map((field) => [field, player[field]])),
    ...extra,
  } : null;

  const existingMoM = match.statistics?.manOfTheMatch;
  let momSelection = null;
  if (existingMoM?.selectedByAdmin) {
    const matched = playerList.find((p) => (p.playerId && p.playerId === existingMoM.playerId) || p.name === existingMoM.name);
    momSelection = {
      ...existingMoM,
      points: matched?.points != null ? matched.points : (existingMoM.points ?? 0),
      reason: existingMoM.reason || (matched ? `${matched.points} match pts` : "Selected by admin"),
    };
  } else if (mom) {
    momSelection = { ...performer(mom, ["points", "runs", "wickets"]), reason: mom.points, points: mom.points };
  }

  const stats = {
    players: playerList,
    manOfTheMatch: momSelection,
    sixerKing: performer(sixerKing, ["sixes"], {
      tiedNames: tiedSixerKings.length > 1 ? tiedSixerKings.map(p => p.nameSnapshot || p.name) : []
    }),
    fourKing: performer(fourKing, ["fours"], {
      tiedNames: tiedFourKings.length > 1 ? tiedFourKings.map(p => p.nameSnapshot || p.name) : []
    }),
    highestScore: performer(topScore, ["runs", "balls"]),
    bestBattingAverage: performer(bestAverage, ["average", "runs", "outs"]),
    bestStrikeRate: performer(highestStrike, ["strikeRate", "runs", "balls"]),
    highestStrikeRate: performer(highestStrike, ["strikeRate", "runs", "balls"]),
    mostHundreds: performer(mostHundreds, ["runs"]),
    mostFifties: performer(mostFifties, ["runs"]),
    mostThirties: performer(mostThirties, ["runs"]),
    mostFours: performer(mostFours, ["fours"]),
    mostSixes: performer(mostSixes, ["sixes"]),
    mostWickets: performer(mostWickets, ["wickets", "runsConceded"]),
    bestBowlingAverage: bestBowlingAverage ? {
      ...performer(bestBowlingAverage, ["wickets", "runsConceded"]),
      average: parseFloat((bestBowlingAverage.runsConceded / bestBowlingAverage.wickets).toFixed(2)),
    } : null,
    bestBowling: performer(bestBowling, ["wickets", "runsConceded"]),
    mostThreeWicketsHaul: performer(mostThreeWicketsHaul, ["wickets", "runsConceded"]),
    mostFiveWicketsHaul: performer(mostFiveWicketsHaul, ["wickets", "runsConceded"]),
    bestEconomy: performer(bestEconomy, ["economy", "overs", "runsConceded", "wickets"]),
  };
  match.statistics = stats;
  return stats;
};

const predictionsCache = new Map();
const PREDICTIONS_TTL = 30000; // 30 seconds TTL for AI predictions

exports.getMatchPredictions = async (req, res) => {
  try {
    const matchId = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(matchId)) {
      return res.status(400).json({ success: false, message: "Invalid Match ID" });
    }
    const now = Date.now();

    if (predictionsCache.has(matchId)) {
      const cached = predictionsCache.get(matchId);
      if (now - cached.timestamp < PREDICTIONS_TTL) {
        return res.json({ success: true, data: cached.data });
      }
    }

    const match = await Match.findById(matchId);
    if (!match) return res.status(404).json({ success: false, message: "Match not found" });
    const predictions = await getLivePredictions(match);
    
    for (const [key, cached] of predictionsCache) {
      if (now - cached.timestamp >= PREDICTIONS_TTL) predictionsCache.delete(key);
    }
    if (predictionsCache.size >= 1000) predictionsCache.delete(predictionsCache.keys().next().value);
    predictionsCache.set(matchId, { data: predictions, timestamp: now });

    res.json({ success: true, data: predictions });
  } catch (err) {
    sendInternalError(res, "Load match predictions", err);
  }
};

// Shared post-commit projections used by the event-based live scoring controller.
exports.computeMatchStatistics = computeMatchStatistics;
exports.rebuildPointsTable = rebuildPointsTable;
