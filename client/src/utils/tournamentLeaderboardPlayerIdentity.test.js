import test from "node:test";
import assert from "node:assert/strict";
import { tournamentLeaderboardPlayer } from "./tournamentLeaderboardPlayerIdentity.js";

test("leaderboard rows require a stable playerId and a display name", () => {
  assert.equal(tournamentLeaderboardPlayer({ name: "Alex", team: "A" }), null);
  assert.equal(tournamentLeaderboardPlayer({ _id: "statistics-row-id", name: "Alex" }), null);
  assert.equal(tournamentLeaderboardPlayer({ playerId: "player-a", name: " " }), null);
  assert.deepEqual(tournamentLeaderboardPlayer({ playerId: "player-a", name: "Alex" }), {
    key: "id:player-a",
    playerId: "player-a",
    name: "Alex",
  });
  assert.equal(
    tournamentLeaderboardPlayer({ playerId: "player-a", playerName: "Alex" }).name,
    "Alex",
  );
  assert.notEqual(
    tournamentLeaderboardPlayer({ playerId: "player-a", name: "Alex" }).key,
    tournamentLeaderboardPlayer({ playerId: "player-b", name: "Alex" }).key,
  );
});
