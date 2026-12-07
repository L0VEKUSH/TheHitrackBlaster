export const isEligibleTournamentLeaderboardMatch = (match) => {
  if (match?.status !== "completed") return false;

  const normalizeOutcome = (value) => String(value || "").toLowerCase().replace(/[^a-z]/g, "");
  const isInvalidOutcome = (value) => {
    const outcome = normalizeOutcome(value);
    return outcome.includes("noresult") || outcome.includes("abandon") || outcome.includes("cancel");
  };
  if (isInvalidOutcome(match.phase)) return false;
  if (isInvalidOutcome(match.resultData?.type)) return false;
  if (isInvalidOutcome(match.result)) return false;

  return true;
};
