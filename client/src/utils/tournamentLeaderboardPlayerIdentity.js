export const tournamentLeaderboardPlayer = (player) => {
  const playerId = String(player?.playerId || "").trim();
  const name = String(player?.nameSnapshot || player?.name || player?.playerName || "").trim();
  if (!playerId || !name) return null;
  return { key: `id:${playerId}`, playerId, name };
};
