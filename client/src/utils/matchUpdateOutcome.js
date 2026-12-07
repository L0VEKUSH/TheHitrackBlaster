const associationStatuses = new Set(["pending", "indexed", "authoritative", "unchanged"]);
const standingsStatuses = new Set(["not-affected", "rebuilt", "stale"]);
const leaderboardStatuses = new Set(["not-affected", "rebuilt", "pending"]);
const playerStatisticsStatuses = new Set(["not-affected", "rebuilt", "pending", "failed"]);

export const tournamentIdFromMatch = (match) => {
  const value = match?.tournament;
  const id = value && typeof value === "object" ? value._id || value.id : value;
  return id == null ? "" : String(id).trim();
};

const tournamentIdsFromResponse = (body, match) => [...new Set([
  tournamentIdFromMatch(match),
  body?.assignmentCoordination?.tournamentId,
  ...(Array.isArray(body?.standings?.staleTournamentIds) ? body.standings.staleTournamentIds : []),
  ...(Array.isArray(body?.leaderboards?.pendingTournamentIds) ? body.leaderboards.pendingTournamentIds : []),
].map((id) => String(id || "").trim()).filter(Boolean))];

export const classifyMatchUpdateResponse = (response) => {
  if (response?.status !== 202) return { kind: "complete", blockResubmission: false };

  const body = response?.data;
  const match = body?.match;
  const matchId = match?._id || match?.id;
  const confirmedSaved = body?.success === true && Boolean(matchId);
  if (!confirmedSaved) {
    return {
      kind: "uncertain",
      confirmedSaved: false,
      blockResubmission: true,
      matchId: matchId ? String(matchId) : "",
      tournamentId: tournamentIdFromMatch(match) ||
        body?.standings?.staleTournamentIds?.[0] ||
        body?.leaderboards?.pendingTournamentIds?.[0] || "",
      tournamentIds: tournamentIdsFromResponse(body, match),
    };
  }

  const associationStatus = body.associationStatus;
  const standingsStatus = body.standings?.status;
  const leaderboardStatus = body.leaderboards?.status;
  const assignmentCoordinationStatus = body.assignmentCoordination?.status;
  const statusesValid = associationStatuses.has(associationStatus) &&
    standingsStatuses.has(standingsStatus) && leaderboardStatuses.has(leaderboardStatus) &&
    playerStatisticsStatuses.has(body.playerStatistics?.status) &&
    Array.isArray(body.standings?.staleTournamentIds) &&
    Array.isArray(body.leaderboards?.pendingTournamentIds) &&
    Array.isArray(body.leaderboards?.outcomes);

  const outcome = {
    kind: "incomplete",
    confirmedSaved: true,
    blockResubmission: true,
    matchId: String(matchId),
    tournamentId: tournamentIdFromMatch(match) ||
      body.standings?.staleTournamentIds?.[0] ||
      body.leaderboards?.pendingTournamentIds?.[0] || "",
    tournamentIds: tournamentIdsFromResponse(body, match),
  };
  if (!statusesValid) return outcome;

  const pending = [];
  if (assignmentCoordinationStatus === "release-pending" || assignmentCoordinationStatus === "unknown") {
    pending.push("tournament assignment coordination");
  }
  if (associationStatus === "pending") pending.push("tournament association");
  if (standingsStatus === "stale") pending.push("points table");
  if (leaderboardStatus === "pending") pending.push("player leaderboard");
  if (["pending", "failed"].includes(body.playerStatistics?.status)) pending.push("player statistics");
  if (pending.length === 0) return outcome;

  return {
    ...outcome,
    kind: "partial",
    associationStatus,
    assignmentCoordinationStatus,
    standingsStatus,
    leaderboardStatus,
    playerStatisticsStatus: body.playerStatistics.status,
    publicationOutcomes: body.leaderboards.outcomes,
    pending,
    tournamentRecoveryNeeded: associationStatus === "pending" || standingsStatus === "stale" || leaderboardStatus === "pending",
  };
};

export const classifyMatchCreateResponse = (response) => {
  if (response?.status !== 202) return { kind: "complete", blockResubmission: false };
  const body = response?.data;
  const match = body?.match;
  const operation = body?.operation;
  const operationId = operation?.operationId || body?.operationId || "";
  const matchId = match?._id || match?.id || operation?.matchId || body?.matchId;
  const confirmedSaved = body?.success === true && Boolean(matchId) && Boolean(match);
  if (!confirmedSaved) {
    return {
      kind: "uncertain",
      confirmedSaved: false,
      blockResubmission: true,
      operationId: String(operationId),
      matchId: matchId ? String(matchId) : "",
      tournamentIds: tournamentIdsFromResponse(body, match),
      tournamentRecoveryNeeded: false,
    };
  }

  return {
    kind: "partial",
    confirmedSaved: true,
    blockResubmission: true,
    operationId: String(operationId),
    matchId: String(matchId),
    tournamentId: tournamentIdFromMatch(match),
    tournamentIds: tournamentIdsFromResponse(body, match),
    pending: ["tournament assignment coordination"],
    tournamentRecoveryNeeded: false,
    assignmentCoordinationStatus: body.assignmentCoordination?.status || "unknown",
  };
};

export const matchUpdateOutcomeMessage = (outcome) => {
  if (outcome?.kind === "partial") {
    if (outcome.pending?.length === 1 && outcome.pending[0] === "player statistics") {
      return "Match saved. Player career statistics are pending. Automatic retry is not available; do not submit the match again. Contact an operator for recovery.";
    }
    if (outcome.pending?.includes("player statistics")) {
      return `Match saved. Pending work: ${outcome.pending.join(", ")}. Player career statistics have no automatic retry; do not submit the match again. Use tournament recovery links only for the listed tournament projections.`;
    }
    if (outcome.pending?.includes("tournament assignment coordination")) {
      return "Match saved. Tournament assignment coordination is pending operator recovery. Do not submit the match again.";
    }
    if (outcome.pending.length === 0) {
      return "The match was saved and all reported follow-up work has since completed. Do not submit it again.";
    }
    return `Match saved. Pending work: ${outcome.pending.join(", ")}. Do not submit the match again; inspect or retry the tournament state below.`;
  }
  if (outcome?.kind === "incomplete") {
    return "Match saved, but the server did not provide complete follow-up statuses. Do not submit it again; inspect the match list and contact an operator if the pending work is unclear.";
  }
  if (outcome?.kind === "uncertain") {
    if (outcome.operationId || outcome.matchId) {
      return "The server did not confirm whether this match creation completed. The operation is saved locally; reconcile it before starting another create.";
    }
    return "The server accepted the update but did not confirm whether the match was saved. Check the match list before making another change.";
  }
  return "";
};
