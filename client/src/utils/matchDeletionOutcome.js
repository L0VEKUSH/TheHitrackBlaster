const associationStatuses = new Set(["cleaned", "not-affected", "pending"]);
const standingsStatuses = new Set(["rebuilt", "not-affected", "stale"]);
const leaderboardStatuses = new Set(["rebuilt", "not-affected", "pending"]);
const playerStatisticsStatuses = new Set(["rebuilt", "not-affected", "pending", "failed"]);

const normalizeId = (value) => {
  const id = value && typeof value === "object" ? value._id || value.id : value;
  return id == null ? "" : String(id).trim();
};

const tournamentIdsFrom = (data, fallbackTournamentId) => [...new Set([
  ...(Array.isArray(data?.affectedTournamentIds) ? data.affectedTournamentIds : []),
  fallbackTournamentId,
].map(normalizeId).filter(Boolean))];

const deletionOutcome = (kind, details = {}) => ({
  kind,
  removeRow: false,
  blockRetry: false,
  needsReconciliation: false,
  pending: [],
  tournamentIds: [],
  message: "",
  ...details,
});

const pendingOperations = (data) => [
  ...(data?.associationStatus === "pending" ? ["tournament association cleanup"] : []),
  ...(data?.affectedTournamentIdsComplete === false ? ["affected tournament list verification"] : []),
  ...(data?.standings?.status === "stale" ? ["points table"] : []),
  ...(data?.leaderboards?.status === "pending" ? ["player leaderboard"] : []),
  ...(data?.playerStatistics?.status === "pending" || data?.playerStatistics?.status === "failed"
    ? ["player statistics"]
    : []),
];

const leaderboardPublicationIsConsistent = (leaderboards) => {
  if (leaderboards?.status === "rebuilt") {
    return leaderboards.publication?.status === "published";
  }
  if (leaderboards?.status === "pending") {
    return ["failed", "skipped"].includes(leaderboards.publication?.status);
  }
  return leaderboards?.status === "not-affected" && leaderboards.publication == null;
};

const confirmsMatchNotFound = (response) =>
  response?.status === 404 &&
  response.data !== null &&
  typeof response.data === "object" &&
  !Array.isArray(response.data) &&
  response.data.success === false &&
  response.data.code === "MATCH_NOT_FOUND";

export const classifyMatchDeletionResponse = (response, fallbackTournamentId = "") => {
  const status = response?.status;
  const data = response?.data;
  const tournamentIds = tournamentIdsFrom(data, fallbackTournamentId);

  if (status === 404) {
    return deletionOutcome("uncertain", {
      blockRetry: true,
      needsReconciliation: true,
      tournamentIds,
      message: "The delete endpoint did not confirm deletion. The match status is being checked before the row is removed.",
    });
  }

  const deletionConfirmed = data?.success === true && data?.deleted === true;
  if ((status === 200 || status === 202) && deletionConfirmed) {
    const associationStatus = data.associationStatus;
    const standingsStatus = data.standings?.status;
    const leaderboardStatus = data.leaderboards?.status;
    const statusesValid = Array.isArray(data.affectedTournamentIds) &&
      associationStatuses.has(associationStatus) &&
      standingsStatuses.has(standingsStatus) &&
      leaderboardStatuses.has(leaderboardStatus) &&
      playerStatisticsStatuses.has(data.playerStatistics?.status) &&
      leaderboardPublicationIsConsistent(data.leaderboards);
    const pending = pendingOperations(data);

    if (status === 200 && statusesValid && pending.length === 0) {
      return deletionOutcome("deleted", {
        removeRow: true,
        tournamentIds,
        message: "Match deleted and all reported tournament follow-up work completed.",
      });
    }

    if (status === 202 && statusesValid && pending.length > 0) {
      return deletionOutcome("deleted-pending", {
        removeRow: true,
        tournamentIds,
        pending,
        message: `Match deleted. Pending follow-up work: ${pending.join(", ")}. Do not delete the match again.`,
      });
    }

    return deletionOutcome("deleted-incomplete", {
      removeRow: true,
      tournamentIds,
      pending,
      message: "Match deletion is confirmed, but the server did not provide complete follow-up status. Do not delete it again; inspect the affected tournament state.",
    });
  }

  if (status === 202 || status === 200 || status == null || status === 408 || status === 409 || status >= 500) {
    return deletionOutcome("uncertain", {
      blockRetry: true,
      needsReconciliation: true,
      tournamentIds,
      message: "The server did not confirm whether the match was deleted. The row is retained while its status is checked.",
    });
  }

  return deletionOutcome("rejected", {
    tournamentIds,
    message: data?.message || "The server rejected the deletion; the match remains in the list.",
  });
};

export const classifyMatchDeletionError = (error, fallbackTournamentId = "") =>
  classifyMatchDeletionResponse(error?.response, fallbackTournamentId);

export const reconcileMatchDeletion = async (getById, matchId, fallbackTournamentId = "") => {
  try {
    const response = await getById(matchId);
    if (confirmsMatchNotFound(response)) {
      return deletionOutcome("absent", {
        removeRow: true,
        tournamentIds: tournamentIdsFrom(response.data, fallbackTournamentId),
        message: "The match is absent from the server; its stale row was removed from the list.",
      });
    }

    const match = response?.data?.match;
    const returnedId = normalizeId(match?._id || match?.id);
    if (response?.status === 200 && response.data?.success === true && match && returnedId === String(matchId)) {
      return deletionOutcome("exists", {
        tournamentIds: tournamentIdsFrom(response.data, fallbackTournamentId || match.tournament),
        message: "The match still exists on the server. It remains in the list and can be deleted again if needed.",
      });
    }
  } catch (error) {
    if (confirmsMatchNotFound(error?.response)) {
      return deletionOutcome("absent", {
        removeRow: true,
        tournamentIds: tournamentIdsFrom(error.response.data, fallbackTournamentId),
        message: "The match is absent from the server; its stale row was removed from the list.",
      });
    }
  }

  return deletionOutcome("uncertain", {
    blockRetry: true,
    needsReconciliation: true,
    tournamentIds: [normalizeId(fallbackTournamentId)].filter(Boolean),
    message: "The match status could not be reconciled. Its row is retained and deletion stays disabled until the status check succeeds.",
  });
};

export const executeMatchDeletion = async (
  removeMatch,
  getById,
  matchId,
  fallbackTournamentId = "",
  onUncertain = () => {},
) => {
  let outcome;
  try {
    const response = await removeMatch(matchId);
    outcome = classifyMatchDeletionResponse(response, fallbackTournamentId);
  } catch (error) {
    outcome = classifyMatchDeletionError(error, fallbackTournamentId);
  }

  if (!outcome.needsReconciliation) return outcome;
  onUncertain(outcome);
  return reconcileMatchDeletion(getById, matchId, fallbackTournamentId);
};

export const applyMatchDeletionOutcomeToRows = (matches, matchId, outcome) =>
  outcome?.removeRow
    ? matches.filter((match) => String(match?._id) !== String(matchId))
    : matches;

export const canDeleteMatch = (matches, matchId, deletingId, uncertainIds) =>
  !deletingId &&
  Array.isArray(matches) && matches.some((match) => String(match?._id) === String(matchId)) &&
  !(uncertainIds instanceof Set ? uncertainIds.has(String(matchId)) : uncertainIds?.includes?.(String(matchId)));
