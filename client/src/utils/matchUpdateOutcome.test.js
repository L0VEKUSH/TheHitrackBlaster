import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyMatchCreateResponse,
  classifyMatchUpdateResponse,
  matchUpdateOutcomeMessage,
  tournamentIdFromMatch,
} from "./matchUpdateOutcome.js";

const response202 = (overrides = {}) => ({
  status: 202,
  data: {
    success: true,
    match: { _id: "match-1", tournament: "tournament-1" },
    associationStatus: "authoritative",
    standings: { status: "rebuilt", staleTournamentIds: [] },
    leaderboards: { status: "rebuilt", pendingTournamentIds: [], outcomes: [] },
    playerStatistics: { status: "rebuilt" },
    ...overrides,
  },
});

test("ordinary successful match updates keep the normal success path", () => {
  assert.deepEqual(classifyMatchUpdateResponse({ status: 200, data: { success: true } }), {
    kind: "complete",
    blockResubmission: false,
  });
});

test("202 with stale standings reports the saved match and pending points table", () => {
  const result = classifyMatchUpdateResponse(response202({
    standings: { status: "stale", staleTournamentIds: ["tournament-1"] },
  }));
  assert.equal(result.kind, "partial");
  assert.equal(result.confirmedSaved, true);
  assert.equal(result.blockResubmission, true);
  assert.deepEqual(result.pending, ["points table"]);
  assert.match(matchUpdateOutcomeMessage(result), /Match saved/);
  assert.match(matchUpdateOutcomeMessage(result), /Do not submit/);
});

test("202 with unpublished leaderboard reports pending publication", () => {
  const result = classifyMatchUpdateResponse(response202({
    leaderboards: {
      status: "pending",
      pendingTournamentIds: ["tournament-1"],
      outcomes: [{ tournamentId: "tournament-1", publicationStatus: "skipped", reason: "invalid-source-markers" }],
    },
  }));
  assert.equal(result.kind, "partial");
  assert.deepEqual(result.pending, ["player leaderboard"]);
  assert.equal(result.publicationOutcomes[0].reason, "invalid-source-markers");
});

test("202 with pending legacy association cleanup reports that the saved match needs recovery", () => {
  const result = classifyMatchUpdateResponse(response202({ associationStatus: "pending" }));
  assert.equal(result.kind, "partial");
  assert.deepEqual(result.pending, ["tournament association"]);
});

test("202 with failed player-statistics rebuild prevents resubmission and reports pending stats", () => {
  const result = classifyMatchUpdateResponse(response202({
    playerStatistics: { status: "pending", reason: "rebuild-failed" },
  }));
  assert.equal(result.kind, "partial");
  assert.equal(result.confirmedSaved, true);
  assert.equal(result.blockResubmission, true);
  assert.equal(result.playerStatisticsStatus, "pending");
  assert.deepEqual(result.pending, ["player statistics"]);
  assert.equal(result.tournamentRecoveryNeeded, false);
  assert.match(matchUpdateOutcomeMessage(result), /career statistics/);
  assert.match(matchUpdateOutcomeMessage(result), /Automatic retry is not available/);
  assert.doesNotMatch(matchUpdateOutcomeMessage(result), /tournament state below/);
});

test("claim-release failure is distinguished from tournament projection recovery", () => {
  const result = classifyMatchUpdateResponse(response202({
    assignmentCoordination: { status: "release-pending", tournamentId: "tournament-1" },
  }));
  assert.equal(result.kind, "partial");
  assert.deepEqual(result.pending, ["tournament assignment coordination"]);
  assert.equal(result.tournamentRecoveryNeeded, false);
  assert.match(matchUpdateOutcomeMessage(result), /operator recovery/);
});

test("202 reports every pending operation when several projections are stale", () => {
  const result = classifyMatchUpdateResponse(response202({
    associationStatus: "pending",
    standings: { status: "stale", staleTournamentIds: ["tournament-1"] },
    leaderboards: { status: "pending", pendingTournamentIds: ["tournament-1"], outcomes: [] },
  }));
  assert.deepEqual(result.pending, ["tournament association", "points table", "player leaderboard"]);
  assert.equal(result.tournamentRecoveryNeeded, true);
});

test("a saved create with pending assignment coordination blocks duplicate creation", () => {
  const result = classifyMatchCreateResponse({
    status: 202,
    data: {
      success: true,
      match: { _id: "created-match", tournament: "tournament-1" },
      assignmentCoordination: { status: "release-pending", tournamentId: "tournament-1" },
    },
  });
  assert.equal(result.kind, "partial");
  assert.equal(result.confirmedSaved, true);
  assert.equal(result.blockResubmission, true);
  assert.deepEqual(result.pending, ["tournament assignment coordination"]);
  assert.equal(result.tournamentRecoveryNeeded, false);
  assert.match(matchUpdateOutcomeMessage(result), /operator recovery/);
});

test("an incomplete create 202 blocks submission until match persistence is checked", () => {
  const result = classifyMatchCreateResponse({ status: 202, data: { success: true } });
  assert.equal(result.kind, "uncertain");
  assert.equal(result.confirmedSaved, false);
  assert.equal(result.blockResubmission, true);
});

test("malformed 202 payloads never become full success", () => {
  const incomplete = classifyMatchUpdateResponse(response202({ leaderboards: undefined }));
  const unconfirmed = classifyMatchUpdateResponse({ status: 202, data: { success: true } });
  assert.equal(incomplete.kind, "incomplete");
  assert.equal(incomplete.confirmedSaved, true);
  assert.equal(incomplete.blockResubmission, true);
  assert.equal(unconfirmed.kind, "uncertain");
  assert.equal(unconfirmed.confirmedSaved, false);
  assert.equal(unconfirmed.blockResubmission, true);
  assert.match(matchUpdateOutcomeMessage(unconfirmed), /Check the match list/);
});

test("tournament links accept string and populated association values", () => {
  assert.equal(tournamentIdFromMatch({ tournament: "tournament-1" }), "tournament-1");
  assert.equal(tournamentIdFromMatch({ tournament: { _id: "tournament-2" } }), "tournament-2");
  assert.equal(tournamentIdFromMatch({ tournament: null }), "");
});
