"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Match = require("../models/Match");
const playerController = require("../controllers/playerController");
const matchController = require("../controllers/matchController");
const { installInMemoryMatchOperationLedger } = require("./helpers/inMemoryMatchOperationLedger");
installInMemoryMatchOperationLedger();

const originalFindById = Match.findById;
const originalRebuild = playerController.rebuildAllPlayerStats;
const originalConsoleError = console.error;

const responseRecorder = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test("a completed match remains saved and HTTP 202 reports false or thrown player-stat rebuilds", async () => {
  console.error = () => {};
  try {
    for (const rebuild of [async () => false, async () => { throw new Error("mocked rebuild rejection"); }]) {
      const match = {
        _id: "completed-match",
        tournament: null,
        status: "completed",
        matchTitle: "Before",
        set(fields) { Object.assign(this, fields); },
        async save() { this.saved = true; return this; },
      };
      Match.findById = async () => match;
      playerController.rebuildAllPlayerStats = rebuild;
      const response = responseRecorder();

      await matchController.updateMatch({
        params: { id: "completed-match" },
        body: { matchTitle: "After" },
      }, response);

      assert.equal(response.statusCode, 202);
      assert.equal(response.body.success, true);
      assert.equal(match.saved, true);
      assert.equal(match.matchTitle, "After");
      assert.deepEqual(response.body.playerStatistics, { status: "pending", reason: "rebuild-failed" });
    }
  } finally {
    Match.findById = originalFindById;
    playerController.rebuildAllPlayerStats = originalRebuild;
    console.error = originalConsoleError;
  }
});
