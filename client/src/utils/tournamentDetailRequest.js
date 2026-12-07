export const requestTournamentDetail = async (getById, id) => {
  try {
    const response = await getById(id);
    const data = response?.data;
    const status = response?.status;

    if (status === 404) return { kind: "not-found", tournament: null };

    const tournament = data?.tournament;
    if (data?.standings?.status === "stale" || tournament?.pointsTableStatus === "stale") {
      return { kind: "stale-standings", tournament: null };
    }

    if (!tournament || typeof tournament !== "object" || data?.success === false) {
      return { kind: "unavailable", tournament: null };
    }

    return { kind: "success", tournament };
  } catch (error) {
    const status = error?.response?.status;
    const data = error?.response?.data;
    if (status === 404) return { kind: "not-found", tournament: null };
    if (status === 503 && data?.standings?.status === "stale") {
      return { kind: "stale-standings", tournament: null };
    }
    return { kind: "unavailable", tournament: null };
  }
};

export const tournamentDetailViewState = (currentId, state) => {
  const matchesCurrentId = state?.id === currentId;
  const loading = !matchesCurrentId || state?.kind === "loading";
  return {
    loading,
    tournament: matchesCurrentId && state?.kind === "success" ? state.tournament : null,
    error: matchesCurrentId && !loading && state?.kind !== "success" ? state.kind : null,
  };
};
