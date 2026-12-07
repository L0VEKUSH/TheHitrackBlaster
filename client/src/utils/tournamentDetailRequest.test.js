import test from "node:test";
import assert from "node:assert/strict";
import { requestTournamentDetail, tournamentDetailViewState } from "./tournamentDetailRequest.js";

const tournament = { _id: "tournament-1", name: "Cup", pointsTableStatus: "rebuilt" };

test("tournament detail request preserves successful tournament responses", async () => {
  const result = await requestTournamentDetail(async () => ({
    status: 200,
    data: { success: true, tournament },
  }), "tournament-1");

  assert.deepEqual(result, { kind: "success", tournament });
});

test("tournament detail request distinguishes an actual 404", async () => {
  const result = await requestTournamentDetail(async () => {
    throw { response: { status: 404, data: { success: false } } };
  }, "missing");

  assert.deepEqual(result, { kind: "not-found", tournament: null });
});

test("stale standings 503 never returns a tournament payload", async () => {
  const result = await requestTournamentDetail(async () => {
    throw {
      response: {
        status: 503,
        data: {
          success: false,
          standings: { status: "stale" },
          tournament: { ...tournament, pointsTable: [{ team: "stale" }] },
        },
      },
    };
  }, "tournament-1");

  assert.deepEqual(result, { kind: "stale-standings", tournament: null });
});

test("network and unexpected server failures are reported as unavailable", async () => {
  const networkFailure = await requestTournamentDetail(async () => { throw new Error("offline"); }, "tournament-1");
  const serverFailure = await requestTournamentDetail(async () => {
    throw { response: { status: 500, data: { success: false } } };
  }, "tournament-1");

  assert.deepEqual(networkFailure, { kind: "unavailable", tournament: null });
  assert.deepEqual(serverFailure, { kind: "unavailable", tournament: null });
});

test("retry after a failed detail request can load the tournament", async () => {
  let attempt = 0;
  const getById = async () => {
    attempt += 1;
    if (attempt === 1) throw { response: { status: 503, data: { standings: { status: "stale" } } } };
    return { status: 200, data: { success: true, tournament } };
  };

  const first = await requestTournamentDetail(getById, "tournament-1");
  const retry = await requestTournamentDetail(getById, "tournament-1");

  assert.equal(first.kind, "stale-standings");
  assert.equal(first.tournament, null);
  assert.deepEqual(retry, { kind: "success", tournament });
  assert.equal(attempt, 2);
});

test("a successful response marked stale is withheld from the page", async () => {
  const result = await requestTournamentDetail(async () => ({
    status: 200,
    data: {
      success: true,
      tournament: { ...tournament, pointsTableStatus: "stale", pointsTable: [{ team: "old" }] },
    },
  }), "tournament-1");

  assert.deepEqual(result, { kind: "stale-standings", tournament: null });
});

test("view state preserves successful rendering and hides prior IDs while loading", () => {
  assert.deepEqual(tournamentDetailViewState("tournament-1", {
    id: "tournament-1",
    kind: "success",
    tournament,
  }), { loading: false, tournament, error: null });
  assert.deepEqual(tournamentDetailViewState("tournament-2", {
    id: "tournament-1",
    kind: "success",
    tournament,
  }), { loading: true, tournament: null, error: null });
  assert.deepEqual(tournamentDetailViewState("tournament-1", {
    id: "tournament-1",
    kind: "stale-standings",
    tournament: null,
  }), { loading: false, tournament: null, error: "stale-standings" });
});
