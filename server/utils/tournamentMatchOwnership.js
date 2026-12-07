"use strict";

const matchReferenceId = (reference) => {
  const value = reference?._id || reference;
  return value == null ? "" : String(value).trim();
};

const buildLegacyOwnerIndex = (tournaments = []) => {
  const ownersByMatchId = new Map();
  for (const tournament of tournaments) {
    const tournamentId = tournament?._id == null ? "" : String(tournament._id).trim();
    if (!tournamentId) continue;
    for (const reference of Array.isArray(tournament.matches) ? tournament.matches : []) {
      const matchId = matchReferenceId(reference);
      if (!matchId) continue;
      const owners = ownersByMatchId.get(matchId) || new Set();
      owners.add(tournamentId);
      ownersByMatchId.set(matchId, owners);
    }
  }
  return ownersByMatchId;
};

const resolveTournamentOwnership = (match, tournamentId, ownersByMatchId) => {
  const requestedId = String(tournamentId == null ? "" : tournamentId).trim();
  const matchId = matchReferenceId(match);
  if (!requestedId || !matchId) return { kind: "unowned" };

  if (Object.prototype.hasOwnProperty.call(match, "tournament")) {
    if (match.tournament != null && String(match.tournament) === requestedId) {
      return { kind: "assigned", tournamentId: requestedId };
    }
    return { kind: "unowned" };
  }

  const owners = ownersByMatchId.get(matchId) || new Set();
  if (owners.size === 1 && owners.has(requestedId)) {
    return { kind: "legacy", tournamentId: requestedId };
  }
  if (owners.size > 1) {
    return { kind: "ambiguous", tournamentIds: [...owners].sort() };
  }
  return { kind: "unowned" };
};

module.exports = { buildLegacyOwnerIndex, matchReferenceId, resolveTournamentOwnership };
