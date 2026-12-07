"use strict";

const { isNoResultOutcome } = require("./matchResultClassification");

const isEligibleTournamentLeaderboardMatch = (match) => {
  if (match?.status !== "completed") return false;

  if (isNoResultOutcome(match.phase)) return false;
  if (isNoResultOutcome(match.resultData?.type)) return false;
  if (isNoResultOutcome(match.result)) return false;

  return true;
};

module.exports = { isEligibleTournamentLeaderboardMatch };
