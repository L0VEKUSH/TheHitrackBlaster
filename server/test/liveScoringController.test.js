"use strict";

const assert = require("node:assert/strict");
const { after, describe, test } = require("node:test");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const Match = require("../models/Match");
const Player = require("../models/Player");
const { Admin } = require("../models/other");
const playerController = require("../controllers/playerController");
const liveScoringController = require("../controllers/liveScoringController");
const matchRoutes = require("../routes/matchRoutes");
const { classifyMatchResult } = require("../utils/matchResultClassification");
const {
  BALL,
  ADD_BATTER,
  ADD_BOWLER,
  END_INNINGS,
  activeBatters,
  canonicalizeBallEvent,
  clone,
  createControlEvent,
  rebuildInnings,
} = require("../services/scoringEngine");

const FIXED_TIME = "2026-08-30T12:00:00.000Z";
const MATCH_ID = "507f1f77bcf86cd799439011";

const playerIdsByName = new Map();
const playerNamesById = new Map();
const playerIdForName = (name) => {
  if (!playerIdsByName.has(name)) {
    const suffix = (playerIdsByName.size + 100).toString(16).padStart(8, "0");
    const playerId = `507f1f77bcf86cd7${suffix}`;
    playerIdsByName.set(name, playerId);
    playerNamesById.set(playerId, name);
  }
  return playerIdsByName.get(name);
};

const participantForName = (name) => ({
  playerId: playerIdForName(name),
  nameSnapshot: name,
});

const playingXIForNames = (names, substitutes = []) => ({
  playingXI: names.map(participantForName),
  substitutes: substitutes.map(participantForName),
});

// Completed scoring mutations schedule a derived-stat rebuild. Stub that external
// database job so this controller suite remains hermetic and never opens MongoDB.
const originalRebuildAllPlayerStats = playerController.rebuildAllPlayerStats;
const originalPlayerFindById = Player.findById;
playerController.rebuildAllPlayerStats = async () => true;
Player.findById = (playerId) => ({
  select() { return this; },
  async lean() {
    const id = String(playerId);
    const name = playerNamesById.get(id);
    return name ? { _id: id, name } : null;
  },
});
after(async () => {
  await new Promise((resolve) => setImmediate(resolve));
  playerController.rebuildAllPlayerStats = originalRebuildAllPlayerStats;
  Player.findById = originalPlayerFindById;
});

class EventHistory {
  constructor({ battingTeam, bowlingTeam, inningsNumber, startSequence = 0 }) {
    this.battingTeam = battingTeam;
    this.bowlingTeam = bowlingTeam;
    this.inningsNumber = inningsNumber;
    this.sequence = startSequence;
    this.events = [];
    this.addBatter(`${battingTeam} Batter 1`, true);
    this.addBatter(`${battingTeam} Batter 2`, false);
    this.addBowler(`${bowlingTeam} Bowler 1`);
  }

  metadata(prefix) {
    this.sequence += 1;
    return {
      actionId: `${prefix}-${this.inningsNumber}-${this.sequence}`,
      sequence: this.sequence,
      inningsNumber: this.inningsNumber,
      createdAt: FIXED_TIME,
    };
  }

  addBatter(name, isStriker) {
    const event = createControlEvent(ADD_BATTER, {
      ...this.metadata("setup-batter"),
      name,
      playerId: playerIdForName(name),
      nameSnapshot: name,
      isStriker,
    });
    this.events.push(event);
    return event;
  }

  addBowler(name) {
    const event = createControlEvent(ADD_BOWLER, {
      ...this.metadata("setup-bowler"),
      name,
      playerId: playerIdForName(name),
      nameSnapshot: name,
    });
    this.events.push(event);
    return event;
  }

  state(options = {}) {
    return rebuildInnings({
      battingTeam: this.battingTeam,
      bowlingTeam: this.bowlingTeam,
      events: this.events,
      ...options,
    });
  }

  ball(input = {}) {
    const state = this.state();
    const active = activeBatters(state);
    const striker = input.batterName || active.find((item) => item.isStriker)?.name;
    const event = canonicalizeBallEvent({
      ...this.metadata("history-ball"),
      batterName: striker,
      batterId: active.find((item) => item.name === striker)?.playerId || playerIdForName(striker),
      nonStrikerName: input.nonStrikerName || active.find((item) => item.name !== striker)?.name,
      nonStrikerId: active.find((item) => item.name !== striker)?.playerId || "",
      bowlerName: input.bowlerName || state.currentBowler,
      bowlerId: state.bowlers.find((item) => item.name === (input.bowlerName || state.currentBowler))?.playerId || "",
      batsmanRuns: 0,
      extraRuns: 0,
      ...input,
    });
    this.events.push(event);
    return event;
  }

  end() {
    const event = createControlEvent(END_INNINGS, {
      ...this.metadata("history-end"),
      reason: "declared",
    });
    this.events.push(event);
    return event;
  }

  project(options = {}) {
    return { ...this.state(options), events: clone(this.events), historyBase: null, redoStack: [], rulesVersion: 1 };
  }
}

const makeDocument = (fields = {}, saveImplementation) => {
  const document = {
    _id: MATCH_ID,
    teamA: "Team A",
    teamB: "Team B",
    format: "T20",
    overs: 2,
    status: "live",
    phase: "firstInnings",
    currentInnings: 1,
    eventSequence: 3,
    processedActions: [],
    redoStack: [],
    __v: 0,
    saveCount: 0,
    ...fields,
  };

  Object.defineProperties(document, {
    markModified: {
      value() {},
      enumerable: false,
    },
    toObject: {
      value() {
        return JSON.parse(JSON.stringify(this));
      },
      enumerable: false,
    },
    save: {
      value: async function save() {
        this.saveCount += 1;
        if (saveImplementation) return saveImplementation.call(this);
        this.__v += 1;
        return this;
      },
      enumerable: false,
    },
  });
  return document;
};

const makeLiveDocument = (fields = {}, saveImplementation) => {
  const history = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
  return makeDocument({
    innings1: history.project(),
    eventSequence: history.sequence,
    ...fields,
  }, saveImplementation);
};

const persistedFields = (document) => JSON.parse(JSON.stringify(document));

const request = ({ body = {}, headers = {}, id = MATCH_ID } = {}) => {
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
  );
  return {
    params: { id },
    body,
    get(name) {
      return normalizedHeaders[String(name).toLowerCase()];
    },
  };
};

const responseRecorder = () => ({
  statusCode: 200,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const scoreRequest = ({ actionId, expectedVersion, runs = 1 } = {}) => request({
  headers: {
    "Idempotency-Key": actionId,
    "If-Match-Version": expectedVersion,
  },
  body: {
    inningsNum: 1,
    batterName: "Team A Batter 1",
    nonStrikerName: "Team A Batter 2",
    bowlerName: "Team B Bowler 1",
    batsmanRuns: runs,
    extraRuns: 0,
  },
});

const withFindById = async (implementation, work) => {
  const original = Match.findById;
  Match.findById = implementation;
  try {
    return await work();
  } finally {
    Match.findById = original;
  }
};

describe("liveScoringController without a database", { concurrency: false }, () => {
  test("requires a valid idempotency key and expected version before loading a match", async () => {
    let databaseReads = 0;
    await withFindById(async () => {
      databaseReads += 1;
      return makeLiveDocument();
    }, async () => {
      const noActionResponse = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({ actionId: "", expectedVersion: 0 }), noActionResponse);
      assert.equal(noActionResponse.statusCode, 400);
      assert.equal(noActionResponse.body.code, "ACTION_ID_REQUIRED");

      const noVersionResponse = responseRecorder();
      const noVersionRequest = scoreRequest({ actionId: "score-action-no-version", expectedVersion: 0 });
      delete noVersionRequest.get;
      noVersionRequest.get = (name) => name.toLowerCase() === "idempotency-key" ? "score-action-no-version" : undefined;
      await liveScoringController.updateScore(noVersionRequest, noVersionResponse);
      assert.equal(noVersionResponse.statusCode, 428);
      assert.equal(noVersionResponse.body.code, "VERSION_REQUIRED");
    });
    assert.equal(databaseReads, 0);
  });

  test("the authenticated score route accepts the admin flat payload contract", async () => {
    const match = makeLiveDocument();
    const originalFindById = Match.findById;
    const originalAdminFindById = Admin.findById;
    const originalJwtSecret = process.env.JWT_SECRET;
    const jwtSecret = "route-test-jwt-secret-that-is-long-enough";
    let server;

    try {
      process.env.JWT_SECRET = jwtSecret;
      Match.findById = async () => match;
      Admin.findById = () => ({
        select: async () => ({ _id: MATCH_ID, isActive: true, role: "admin" }),
      });

      const app = express();
      app.use(express.json());
      app.use("/api/matches", matchRoutes);
      server = await new Promise((resolve) => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
      });
      const address = server.address();
      const token = jwt.sign({ id: MATCH_ID, type: "admin" }, jwtSecret, { algorithm: "HS256" });
      const response = await fetch(`http://127.0.0.1:${address.port}/api/matches/${MATCH_ID}/score`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "route-flat-score-0001",
          "If-Match-Version": "0",
        },
        body: JSON.stringify({
          inningsNum: 1,
          runs: 1,
          isWicket: false,
          extraType: "",
          batterName: "Team A Batter 1",
          bowlerName: "Team B Bowler 1",
        }),
      });
      const payload = await response.json();

      assert.equal(response.status, 200);
      assert.equal(payload.success, true);
      assert.equal(payload.match.innings1.runs, 1);
      assert.notEqual(payload.message, "Action required");
    } finally {
      if (server) await new Promise((resolve) => server.close(resolve));
      Match.findById = originalFindById;
      Admin.findById = originalAdminFindById;
      if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = originalJwtSecret;
    }
  });

  test("one score persists once; retry is idempotent; reused IDs and stale versions conflict", async () => {
    const match = makeLiveDocument();
    const actionId = "score-action-0001";

    await withFindById(async () => match, async () => {
      const firstResponse = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({ actionId, expectedVersion: 0 }), firstResponse);
      assert.equal(firstResponse.statusCode, 200);
      assert.equal(firstResponse.body.success, true);
      assert.equal(firstResponse.body.duplicate, false);
      assert.equal(firstResponse.body.match.innings1.runs, 1);
      assert.equal(firstResponse.body.match.stateVersion, 1);
      assert.equal(match.saveCount, 1);
      assert.equal(match.innings1.events.filter((event) => event.type === "BALL").length, 1);

      const retryResponse = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({ actionId, expectedVersion: 0 }), retryResponse);
      assert.equal(retryResponse.statusCode, 200);
      assert.equal(retryResponse.body.duplicate, true);
      assert.equal(retryResponse.body.match.innings1.runs, 1);
      assert.equal(match.saveCount, 1);
      assert.equal(match.innings1.events.filter((event) => event.type === "BALL").length, 1);

      const payloadMismatchResponse = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId,
        expectedVersion: 1,
        runs: 2,
      }), payloadMismatchResponse);
      assert.equal(payloadMismatchResponse.statusCode, 409);
      assert.equal(payloadMismatchResponse.body.code, "ACTION_ID_PAYLOAD_MISMATCH");
      assert.equal(match.innings1.runs, 1);
      assert.equal(match.saveCount, 1);

      const reusedResponse = responseRecorder();
      await liveScoringController.undoLastAction(request({
        headers: { "Idempotency-Key": actionId, "If-Match-Version": 1 },
      }), reusedResponse);
      assert.equal(reusedResponse.statusCode, 409);
      assert.equal(reusedResponse.body.code, "ACTION_ID_REUSED");
      assert.equal(match.innings1.runs, 1);

      const staleResponse = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "score-action-0002",
        expectedVersion: 0,
      }), staleResponse);
      assert.equal(staleResponse.statusCode, 409);
      assert.equal(staleResponse.body.code, "STALE_MATCH_VERSION");
      assert.equal(match.innings1.events.filter((event) => event.type === "BALL").length, 1);
    });
  });

  test("squad-backed matches allow adjustments and non-delivery dismissals without a bowler", async () => {
    const squads = {
      squadA: ["Team A Batter 1", "Team A Batter 2"],
      squadB: ["Team B Bowler 1"],
    };

    for (const extraType of ["bonus", "penalty"]) {
      const adjustmentMatch = makeLiveDocument(squads);
      await withFindById(async () => adjustmentMatch, async () => {
        const adjustmentResponse = responseRecorder();
        await liveScoringController.updateScore(request({
          headers: {
            "Idempotency-Key": `${extraType}-adjustment-0001`,
            "If-Match-Version": 0,
          },
          body: {
            inningsNum: 1,
            runs: 5,
            extraType,
          },
        }), adjustmentResponse);

        assert.equal(adjustmentResponse.statusCode, 200);
        assert.equal(adjustmentResponse.body.match.innings1.runs, 5);
        assert.equal(adjustmentResponse.body.match.innings1.extras, 5);
        assert.equal(adjustmentResponse.body.match.innings1.balls, 0);
      });
    }

    const dismissalMatch = makeLiveDocument(squads);
    await withFindById(async () => dismissalMatch, async () => {
      const dismissalResponse = responseRecorder();
      await liveScoringController.updateScore(request({
        headers: {
          "Idempotency-Key": "timed-out-action-0001",
          "If-Match-Version": 0,
        },
        body: {
          inningsNum: 1,
          batterName: "Team A Batter 1",
          outPlayerName: "Team A Batter 2",
          runs: 0,
          isWicket: true,
          wicketType: "timedOut",
        },
      }), dismissalResponse);

      assert.equal(dismissalResponse.statusCode, 200);
      assert.equal(dismissalResponse.body.match.innings1.wickets, 1);
      assert.equal(dismissalResponse.body.match.innings1.balls, 0);
      assert.equal(
        dismissalResponse.body.match.innings1.batsmen.find((batter) => batter.name === "Team A Batter 2").isOut,
        true,
      );
    });

    for (const invalidRequest of [
      {
        actionId: "invalid-adjustment-player-0001",
        body: {
          inningsNum: 1,
          runs: 5,
          extraType: "bonus",
          batterName: "Outside Batter",
        },
        expectedCode: "INVALID_ADJUSTMENT",
      },
      {
        actionId: "invalid-retirement-bowler-0001",
        body: {
          inningsNum: 1,
          batterName: "Team A Batter 1",
          bowlerName: "Outside Bowler",
          outPlayerName: "Team A Batter 2",
          runs: 0,
          isWicket: true,
          wicketType: "retiredOut",
        },
        expectedCode: "INVALID_BOWLER",
      },
    ]) {
      const invalidMatch = makeLiveDocument(squads);
      await withFindById(async () => invalidMatch, async () => {
        const invalidResponse = responseRecorder();
        await liveScoringController.updateScore(request({
          headers: {
            "Idempotency-Key": invalidRequest.actionId,
            "If-Match-Version": 0,
          },
          body: invalidRequest.body,
        }), invalidResponse);

        assert.equal(invalidResponse.statusCode, 422);
        assert.equal(invalidResponse.body.code, invalidRequest.expectedCode);
        assert.equal(invalidMatch.saveCount, 0);
      });
    }
  });

  test("configured Playing XIs reject substitutes and non-XI bowlers", async () => {
    const batterMatch = makeLiveDocument({
      teamAPlayingXI: playingXIForNames(
        ["Team A Batter 1", "Team A Reserve"],
        ["Team A Batter 2"],
      ),
      teamBPlayingXI: playingXIForNames(["Team B Bowler 1", "Team B Reserve"]),
    });

    await withFindById(async () => batterMatch, async () => {
      const response = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "reject-substitute-batter-0001",
        expectedVersion: 0,
      }), response);

      assert.equal(response.statusCode, 422);
      assert.equal(response.body.code, "PLAYER_NOT_IN_PLAYING_XI");
      assert.match(response.body.message, /cannot bat/i);
      assert.equal(batterMatch.saveCount, 0);
    });

    const bowlerMatch = makeLiveDocument({
      teamAPlayingXI: playingXIForNames(["Team A Batter 1", "Team A Batter 2"]),
      teamBPlayingXI: playingXIForNames(
        ["Team B Reserve 1", "Team B Reserve 2"],
        ["Team B Bowler 1"],
      ),
    });

    await withFindById(async () => bowlerMatch, async () => {
      const response = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "reject-substitute-bowler-0001",
        expectedVersion: 0,
      }), response);

      assert.equal(response.statusCode, 422);
      assert.equal(response.body.code, "PLAYER_NOT_IN_PLAYING_XI");
      assert.match(response.body.message, /cannot bowl/i);
      assert.equal(bowlerMatch.saveCount, 0);
    });
  });

  test("new scoring requires existing player IDs and duplicate names require explicit confirmation", async () => {
    const missingIdMatch = makeLiveDocument();
    const firstBatterEvent = missingIdMatch.innings1.events.find((event) => event.type === ADD_BATTER);
    firstBatterEvent.playerId = "";

    await withFindById(async () => missingIdMatch, async () => {
      const response = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "reject-missing-player-id-0001",
        expectedVersion: 0,
      }), response);

      assert.equal(response.statusCode, 422);
      assert.equal(response.body.code, "PLAYER_ID_REQUIRED");
      assert.equal(missingIdMatch.saveCount, 0);
    });

    const unknownIdMatch = makeLiveDocument();
    const unknownBatterEvent = unknownIdMatch.innings1.events.find((event) => event.type === ADD_BATTER);
    unknownBatterEvent.playerId = "507f1f77bcf86cd7deadbeef";

    await withFindById(async () => unknownIdMatch, async () => {
      const response = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "reject-unknown-player-id-0001",
        expectedVersion: 0,
      }), response);

      assert.equal(response.statusCode, 422);
      assert.equal(response.body.code, "PLAYER_NOT_FOUND");
      assert.equal(unknownIdMatch.saveCount, 0);
    });

    const duplicateNameMatch = makeLiveDocument();
    const batterEvents = duplicateNameMatch.innings1.events.filter((event) => event.type === ADD_BATTER);
    batterEvents[1].playerName = batterEvents[0].playerName;
    batterEvents[1].nameSnapshot = batterEvents[0].nameSnapshot;

    await withFindById(async () => duplicateNameMatch, async () => {
      const ambiguousResponse = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "duplicate-name-needs-id-0001",
        expectedVersion: 0,
      }), ambiguousResponse);

      assert.equal(ambiguousResponse.statusCode, 409);
      assert.equal(ambiguousResponse.body.code, "PLAYER_CONFIRMATION_REQUIRED");
      assert.equal(ambiguousResponse.body.details.candidates.length, 2);
      assert.notEqual(
        ambiguousResponse.body.details.candidates[0].playerId,
        ambiguousResponse.body.details.candidates[1].playerId,
      );
      assert.equal(duplicateNameMatch.saveCount, 0);

      const confirmedResponse = responseRecorder();
      await liveScoringController.updateScore(request({
        headers: {
          "Idempotency-Key": "duplicate-name-confirmed-0001",
          "If-Match-Version": 0,
        },
        body: {
          inningsNum: 1,
          batterName: batterEvents[0].nameSnapshot,
          batterId: batterEvents[0].playerId,
          nonStrikerName: batterEvents[1].nameSnapshot,
          nonStrikerId: batterEvents[1].playerId,
          bowlerName: "Team B Bowler 1",
          bowlerId: playerIdForName("Team B Bowler 1"),
          batsmanRuns: 1,
          extraRuns: 0,
        },
      }), confirmedResponse);

      assert.equal(confirmedResponse.statusCode, 200);
      assert.equal(confirmedResponse.body.match.innings1.runs, 1);
      assert.equal(duplicateNameMatch.saveCount, 1);
    });
  });

  test("a no-ball creates an authoritative free hit and a delivery wicket cannot be saved", async () => {
    const match = makeLiveDocument();

    await withFindById(async () => match, async () => {
      const noBallResponse = responseRecorder();
      await liveScoringController.updateScore(request({
        headers: {
          "Idempotency-Key": "controller-no-ball-free-hit-0001",
          "If-Match-Version": 0,
        },
        body: {
          inningsNum: 1,
          batterName: "Team A Batter 1",
          nonStrikerName: "Team A Batter 2",
          bowlerName: "Team B Bowler 1",
          batsmanRuns: 0,
          extraRuns: 1,
          extraType: "noBall",
          isFreeHit: true,
        },
      }), noBallResponse);

      assert.equal(noBallResponse.statusCode, 200);
      assert.equal(noBallResponse.body.freeHitPending, true);
      assert.equal(noBallResponse.body.match.innings1.freeHitPending, true);
      assert.equal(match.innings1.events.at(-1).isFreeHit, false, "the no-ball itself is not the resulting free hit");

      const wicketResponse = responseRecorder();
      await liveScoringController.updateScore(request({
        headers: {
          "Idempotency-Key": "controller-free-hit-wicket-0001",
          "If-Match-Version": 1,
        },
        body: {
          inningsNum: 1,
          batterName: "Team A Batter 1",
          nonStrikerName: "Team A Batter 2",
          bowlerName: "Team B Bowler 1",
          batsmanRuns: 0,
          extraRuns: 0,
          isWicket: true,
          wicketType: "bowled",
          outPlayerName: "Team A Batter 1",
          isFreeHit: false,
        },
      }), wicketResponse);

      assert.equal(wicketResponse.statusCode, 422);
      assert.equal(wicketResponse.body.code, "WICKET_ON_FREE_HIT");
      assert.equal(match.saveCount, 1);
      assert.equal(match.innings1.wickets, 0);
      assert.equal(match.innings1.events.filter((event) => event.type === BALL).length, 1);

      const legalResponse = responseRecorder();
      await liveScoringController.updateScore(request({
        headers: {
          "Idempotency-Key": "controller-free-hit-legal-0001",
          "If-Match-Version": 1,
        },
        body: {
          inningsNum: 1,
          batterName: "Team A Batter 1",
          nonStrikerName: "Team A Batter 2",
          bowlerName: "Team B Bowler 1",
          batsmanRuns: 0,
          extraRuns: 0,
          isFreeHit: false,
        },
      }), legalResponse);

      assert.equal(legalResponse.statusCode, 200);
      assert.equal(legalResponse.body.freeHitPending, false);
      assert.equal(match.innings1.events.at(-1).isFreeHit, true, "the server ignores a spoofed client marker");
    });
  });

  test("Playing XI length drives each side's wicket limit and chase margin", () => {
    const first = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
    first.ball({ batsmanRuns: 5 });
    first.end();

    const second = new EventHistory({
      battingTeam: "Team B",
      bowlingTeam: "Team A",
      inningsNumber: 2,
      startSequence: first.sequence,
    });
    const dismissedName = "Team B Batter 1";
    second.ball({
      isWicket: true,
      wicketType: "bowled",
      outPlayerName: dismissedName,
      outPlayerId: playerIdForName(dismissedName),
    });
    second.addBatter("Team B Batter 3", true);
    second.ball({ batsmanRuns: 6 });

    const match = makeDocument({
      innings1: first.project(),
      innings2: second.project({ target: 6 }),
      currentInnings: 2,
      eventSequence: second.sequence,
      teamAPlayingXI: playingXIForNames([
        "Team A Batter 1",
        "Team A Batter 2",
        "Team A Bowler 1",
      ]),
      teamBPlayingXI: playingXIForNames([
        "Team B Batter 1",
        "Team B Batter 2",
        "Team B Batter 3",
        "Team B Bowler 1",
        "Team B Reserve",
      ]),
    });

    assert.equal(liveScoringController._test.matchLimits(match, { battingTeam: "Team A" }).maxWickets, 2);
    assert.equal(liveScoringController._test.matchLimits(match, { battingTeam: "Team B" }).maxWickets, 4);
    liveScoringController._test.synchronizeMatch(match);
    assert.equal(match.status, "completed");
    assert.equal(match.innings2.wickets, 1);
    assert.equal(match.result, "Team B won by 3 wickets");
  });

  test("undoing and redoing a winning ball transitions completed -> live -> completed atomically", async () => {
    const first = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
    first.ball({ batsmanRuns: 5 });
    first.end();
    const second = new EventHistory({
      battingTeam: "Team B",
      bowlingTeam: "Team A",
      inningsNumber: 2,
      startSequence: first.sequence,
    });
    second.ball({ batsmanRuns: 1 });
    second.ball({ batsmanRuns: 5 });
    const match = makeDocument({
      currentInnings: 2,
      innings1: first.project(),
      innings2: second.project({ target: 6 }),
      eventSequence: second.sequence,
      __v: 4,
    });
    liveScoringController._test.synchronizeMatch(match);
    assert.equal(match.status, "completed");
    assert.equal(match.result, "Team B won by 10 wickets");

    await withFindById(async () => match, async () => {
      const undoRequest = request({
        headers: { "Idempotency-Key": "undo-winning-0001", "If-Match-Version": 4 },
      });
      const undoResponse = responseRecorder();
      await liveScoringController.undoLastAction(undoRequest, undoResponse);

      assert.equal(undoResponse.statusCode, 200);
      assert.equal(undoResponse.body.match.status, "live");
      assert.equal(undoResponse.body.match.phase, "secondInnings");
      assert.equal(undoResponse.body.match.result, "");
      assert.equal(undoResponse.body.match.requiredRuns, 5);
      assert.equal(undoResponse.body.match.innings1.runs, 5);
      assert.equal(undoResponse.body.match.innings2.runs, 1);
      assert.equal(match.redoStack.length, 1);
      assert.equal(match.saveCount, 1);

      const duplicateUndoResponse = responseRecorder();
      await liveScoringController.undoLastAction(undoRequest, duplicateUndoResponse);
      assert.equal(duplicateUndoResponse.statusCode, 200);
      assert.equal(duplicateUndoResponse.body.duplicate, true);
      assert.equal(duplicateUndoResponse.body.match.innings2.runs, 1);
      assert.equal(match.redoStack.length, 1);
      assert.equal(match.saveCount, 1);

      const redoRequest = request({
        headers: { "Idempotency-Key": "redo-winning-0001", "If-Match-Version": 5 },
      });
      const redoResponse = responseRecorder();
      await liveScoringController.redoLastAction(redoRequest, redoResponse);
      assert.equal(redoResponse.statusCode, 200);
      assert.equal(redoResponse.body.match.status, "completed");
      assert.equal(redoResponse.body.match.result, "Team B won by 10 wickets");
      assert.equal(redoResponse.body.match.innings1.runs, 5);
      assert.equal(redoResponse.body.match.innings2.runs, 6);
      assert.equal(match.redoStack.length, 0);
      assert.equal(match.saveCount, 2);
    });
  });

  test("repeated Undo removes every fresh event and then returns a controlled empty-history conflict", async () => {
    const match = makeLiveDocument();
    assert.equal(match.innings1.events.length, 3);

    await withFindById(async () => match, async () => {
      for (let index = 0; index < 3; index += 1) {
        const response = responseRecorder();
        await liveScoringController.undoLastAction(request({
          headers: {
            "Idempotency-Key": `undo-to-start-${String(index + 1).padStart(4, "0")}`,
            "If-Match-Version": index,
          },
        }), response);
        assert.equal(response.statusCode, 200);
      }

      assert.deepEqual(match.innings1.events, []);
      assert.deepEqual(match.innings1.batsmen, []);
      assert.deepEqual(match.innings1.bowlers, []);
      assert.equal(match.innings1.runs, 0);
      assert.equal(match.innings1.wickets, 0);
      assert.equal(match.innings1.balls, 0);

      const emptyResponse = responseRecorder();
      await liveScoringController.undoLastAction(request({
        headers: {
          "Idempotency-Key": "undo-empty-history-0001",
          "If-Match-Version": 3,
        },
      }), emptyResponse);
      assert.equal(emptyResponse.statusCode, 409);
      assert.equal(emptyResponse.body.code, "NOTHING_TO_UNDO");
    });
  });

  test("a VersionError becomes a 409 conflict when another action won the save race", async () => {
    const versionError = Object.assign(new Error("version conflict"), { name: "VersionError" });
    const losingDocument = makeLiveDocument({}, async () => { throw versionError; });
    const latestDocument = makeLiveDocument({ __v: 1 });
    let lookup = 0;

    await withFindById(async () => {
      lookup += 1;
      return lookup === 1 ? losingDocument : latestDocument;
    }, async () => {
      const response = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "racing-score-0001",
        expectedVersion: 0,
      }), response);

      assert.equal(response.statusCode, 409);
      assert.equal(response.body.code, "SCORING_CONFLICT");
      assert.equal(latestDocument.innings1.runs, 0);
      assert.equal(lookup, 2);
    });
  });

  test("a VersionError retry returns the winner when the same action was already committed", async () => {
    const actionId = "racing-score-0002";
    const versionError = Object.assign(new Error("version conflict"), { name: "VersionError" });
    const losingDocument = makeLiveDocument({}, async () => { throw versionError; });
    const committedHistory = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
    committedHistory.ball({ batsmanRuns: 1 });
    const committedDocument = makeDocument({
      innings1: committedHistory.project(),
      eventSequence: committedHistory.sequence,
      __v: 1,
      processedActions: [{ actionId, operation: "SCORE_BALL", eventSequence: committedHistory.sequence }],
    });
    let lookup = 0;

    await withFindById(async () => {
      lookup += 1;
      return lookup === 1 ? losingDocument : committedDocument;
    }, async () => {
      const response = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({ actionId, expectedVersion: 0 }), response);

      assert.equal(response.statusCode, 200);
      assert.equal(response.body.duplicate, true);
      assert.equal(response.body.match.innings1.runs, 1);
      assert.equal(response.body.match.stateVersion, 1);
      assert.equal(lookup, 2);
    });
  });

  test("a same-key save race rejects a winner that committed a different payload", async () => {
    const actionId = "racing-payload-0001";
    const committedDocument = makeLiveDocument();
    await withFindById(async () => committedDocument, async () => {
      const committedResponse = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId,
        expectedVersion: 0,
        runs: 2,
      }), committedResponse);
      assert.equal(committedResponse.statusCode, 200);
      assert.equal(committedDocument.innings1.runs, 2);
    });

    const versionError = Object.assign(new Error("version conflict"), { name: "VersionError" });
    const losingDocument = makeLiveDocument({}, async () => { throw versionError; });
    let lookup = 0;
    await withFindById(async () => {
      lookup += 1;
      return lookup === 1 ? losingDocument : committedDocument;
    }, async () => {
      const response = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId,
        expectedVersion: 0,
        runs: 1,
      }), response);

      assert.equal(response.statusCode, 409);
      assert.equal(response.body.code, "ACTION_ID_PAYLOAD_MISMATCH");
      assert.equal(committedDocument.innings1.runs, 2);
      assert.equal(lookup, 2);
    });
  });

  test("two truly concurrent score requests from one version commit exactly one event", async () => {
    let stored = makeLiveDocument();
    let arrivals = 0;
    let releaseFirstSave;

    const makeSnapshot = () => {
      const snapshotVersion = stored.__v;
      return makeLiveDocument(persistedFields(stored), async function compareAndSwapSave() {
        arrivals += 1;
        if (arrivals === 1) {
          await new Promise((resolve) => { releaseFirstSave = resolve; });
        } else {
          releaseFirstSave();
        }

        if (stored.__v !== snapshotVersion) {
          throw Object.assign(new Error("version conflict"), { name: "VersionError" });
        }
        this.__v = snapshotVersion + 1;
        stored = makeLiveDocument(persistedFields(this));
        return this;
      });
    };

    let initialReads = 0;
    await withFindById(async () => {
      if (initialReads < 2) {
        initialReads += 1;
        return makeSnapshot();
      }
      return stored;
    }, async () => {
      const firstResponse = responseRecorder();
      const secondResponse = responseRecorder();
      await Promise.all([
        liveScoringController.updateScore(scoreRequest({
          actionId: "parallel-score-0001",
          expectedVersion: 0,
        }), firstResponse),
        liveScoringController.updateScore(scoreRequest({
          actionId: "parallel-score-0002",
          expectedVersion: 0,
        }), secondResponse),
      ]);

      assert.deepEqual([firstResponse.statusCode, secondResponse.statusCode].sort(), [200, 409]);
      assert.equal(stored.__v, 1);
      assert.equal(stored.innings1.runs, 1);
      assert.equal(stored.innings1.events.filter((event) => event.type === "BALL").length, 1);
      assert.equal(stored.processedActions.length, 1);
    });
  });

  test("rapid concurrent retries with one actionId return one commit and one duplicate", async () => {
    let stored = makeLiveDocument();
    let arrivals = 0;
    let releaseFirstSave;

    const makeSnapshot = () => {
      const snapshotVersion = stored.__v;
      return makeLiveDocument(persistedFields(stored), async function compareAndSwapSave() {
        arrivals += 1;
        if (arrivals === 1) {
          await new Promise((resolve) => { releaseFirstSave = resolve; });
        } else {
          releaseFirstSave();
        }

        if (stored.__v !== snapshotVersion) {
          throw Object.assign(new Error("version conflict"), { name: "VersionError" });
        }
        this.__v = snapshotVersion + 1;
        stored = makeLiveDocument(persistedFields(this));
        return this;
      });
    };

    let initialReads = 0;
    await withFindById(async () => {
      if (initialReads < 2) {
        initialReads += 1;
        return makeSnapshot();
      }
      return stored;
    }, async () => {
      const firstResponse = responseRecorder();
      const secondResponse = responseRecorder();
      const retry = scoreRequest({ actionId: "parallel-retry-0001", expectedVersion: 0 });
      await Promise.all([
        liveScoringController.updateScore(retry, firstResponse),
        liveScoringController.updateScore(scoreRequest({
          actionId: "parallel-retry-0001",
          expectedVersion: 0,
        }), secondResponse),
      ]);

      assert.deepEqual([firstResponse.statusCode, secondResponse.statusCode], [200, 200]);
      assert.deepEqual([firstResponse.body.duplicate, secondResponse.body.duplicate].sort(), [false, true]);
      assert.equal(stored.innings1.runs, 1);
      assert.equal(stored.innings1.events.filter((event) => event.type === "BALL").length, 1);
      assert.equal(stored.processedActions.length, 1);
    });
  });

  test("persisted action receipts make a post-restart network retry idempotent", async () => {
    const actionId = "restart-retry-0001";
    let original = makeLiveDocument();

    await withFindById(async () => original, async () => {
      const response = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({ actionId, expectedVersion: 0 }), response);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.duplicate, false);
    });

    const restartedDocument = makeLiveDocument(persistedFields(original));
    await withFindById(async () => restartedDocument, async () => {
      const response = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({ actionId, expectedVersion: 0 }), response);

      assert.equal(response.statusCode, 200);
      assert.equal(response.body.duplicate, true);
      assert.equal(response.body.match.innings1.runs, 1);
      assert.equal(restartedDocument.saveCount, 1, "the persisted saveCount is unchanged by the retry");
      assert.equal(restartedDocument.innings1.events.filter((event) => event.type === "BALL").length, 1);
    });
  });

  test("synchronization creates exactly one independent second innings and removes an unused one after undo", () => {
    const first = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
    first.ball({ batsmanRuns: 4 });
    first.end();
    const match = makeDocument({ innings1: first.project(), innings2: undefined, eventSequence: first.sequence });

    liveScoringController._test.synchronizeMatch(match);
    const initializedSecond = match.innings2;
    assert.ok(initializedSecond);
    assert.equal(initializedSecond.battingTeam, "Team B");
    assert.equal(initializedSecond.runs, 0);
    assert.equal(match.innings1.runs, 4);
    assert.notStrictEqual(match.innings1, initializedSecond);

    liveScoringController._test.synchronizeMatch(match);
    assert.equal(match.innings2.battingTeam, "Team B");
    assert.equal(match.innings2.runs, 0);
    assert.deepEqual(match.innings2.events, []);

    match.innings1.events.pop();
    liveScoringController._test.synchronizeMatch(match);
    assert.equal(match.currentInnings, 1);
    assert.equal(match.status, "live");
    assert.equal(match.innings1.runs, 4);
    assert.equal(match.innings2, undefined);
  });

  test("legacy first-innings closure is preserved while an existing chase remains innings two", () => {
    const match = makeDocument({
      status: "live",
      phase: "secondInnings",
      currentInnings: 2,
      eventSequence: 0,
      innings1: {
        battingTeam: "Team A",
        bowlingTeam: "Team B",
        runs: 25,
        wickets: 2,
        balls: 11,
        extras: 0,
        batsmen: [
          { name: "Team A Batter 1", runs: 20, balls: 7, isActive: true, isStriker: true },
          { name: "Team A Batter 2", runs: 5, balls: 4, isActive: true, isStriker: false },
        ],
        bowlers: [{ name: "Team B Bowler 1", balls: 11, runs: 25 }],
        events: [],
      },
      innings2: {
        battingTeam: "Team B",
        bowlingTeam: "Team A",
        runs: 3,
        wickets: 0,
        balls: 1,
        extras: 0,
        batsmen: [
          { name: "Team B Batter 1", runs: 3, balls: 1, isActive: true, isStriker: false },
          { name: "Team B Batter 2", runs: 0, balls: 0, isActive: true, isStriker: true },
        ],
        bowlers: [{ name: "Team A Bowler 1", balls: 1, runs: 3 }],
        events: [],
      },
    });

    liveScoringController._test.synchronizeMatch(match);

    assert.equal(match.innings1.runs, 25);
    assert.equal(match.innings1.isDone, true);
    assert.equal(match.innings1.endReason, "legacyClosed");
    assert.equal(match.innings1.historyBase.isDone, true);
    assert.equal(match.innings2.runs, 3);
    assert.equal(match.currentInnings, 2);
    assert.equal(match.target, 26);
    assert.equal(match.requiredRuns, 23);
    assert.equal(match.phase, "secondInnings");
  });

  test("End Match is idempotent and cannot replace an existing final result", async () => {
    const first = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
    first.ball({ batsmanRuns: 5 });
    first.end();
    const second = new EventHistory({
      battingTeam: "Team B",
      bowlingTeam: "Team A",
      inningsNumber: 2,
      startSequence: first.sequence,
    });
    second.ball({ batsmanRuns: 5 });
    second.end();
    const match = makeDocument({
      currentInnings: 2,
      innings1: first.project(),
      innings2: second.project({ target: 6 }),
      eventSequence: second.sequence,
      __v: 0,
    });
    liveScoringController._test.synchronizeMatch(match);
    assert.equal(match.status, "completed");
    assert.equal(match.result, "Match tied");

    await withFindById(async () => match, async () => {
      const conflictingResponse = responseRecorder();
      await liveScoringController.setMatchStatus(request({
        headers: { "Idempotency-Key": "end-as-no-result-0001", "If-Match-Version": 0 },
        body: { status: "completed", noResult: true },
      }), conflictingResponse);
      assert.equal(conflictingResponse.statusCode, 409);
      assert.equal(conflictingResponse.body.code, "MATCH_ALREADY_FINALIZED");
      assert.equal(match.result, "Match tied");
      assert.equal(match.saveCount, 0);

      const idempotentResponse = responseRecorder();
      await liveScoringController.setMatchStatus(request({
        headers: { "Idempotency-Key": "end-match-repeat-0001", "If-Match-Version": 0 },
        body: { status: "completed", result: "Match tied" },
      }), idempotentResponse);
      assert.equal(idempotentResponse.statusCode, 200);
      assert.equal(idempotentResponse.body.idempotent, true);
      assert.equal(idempotentResponse.body.match.result, "Match tied");
      assert.equal(match.saveCount, 0);
    });
  });

  test("starting a super over clears regulation-derived display state immediately", async () => {
    const first = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
    first.ball({ batsmanRuns: 5 });
    first.end();
    const second = new EventHistory({
      battingTeam: "Team B",
      bowlingTeam: "Team A",
      inningsNumber: 2,
      startSequence: first.sequence,
    });
    second.ball({ batsmanRuns: 5 });
    second.end();
    const match = makeDocument({
      currentInnings: 2,
      innings1: first.project(),
      innings2: second.project({ target: 6 }),
      eventSequence: second.sequence,
      __v: 0,
    });
    liveScoringController._test.synchronizeMatch(match);
    assert.equal(match.status, "completed");
    assert.equal(match.result, "Match tied");
    assert.equal(match.target, 6);
    assert.deepEqual(match.recentBalls, ["5"]);

    await withFindById(async () => match, async () => {
      const response = responseRecorder();
      await liveScoringController.startSuperOver(request({
        headers: {
          "Idempotency-Key": "start-super-over-0001",
          "If-Match-Version": 0,
        },
      }), response);

      assert.equal(response.statusCode, 200);
      assert.equal(response.body.match.isSuperOver, true);
      assert.equal(response.body.match.status, "live");
      assert.equal(response.body.match.currentInnings, 1);
      assert.equal(response.body.match.target, 0);
      assert.equal(response.body.match.requiredRuns, 0);
      assert.equal(response.body.match.requiredRunRate, 0);
      assert.deepEqual(response.body.match.recentBalls, []);
      assert.deepEqual(response.body.match.currentBatsmen, []);
      assert.equal(response.body.match.currentBowler, "");
      assert.equal(response.body.match.superOverInnings1.battingTeam, "Team B");
    });
  });

  test("Super Over completion persists the final structured winner or tie and retains regulation result", async () => {
    const regulationWinnerId = new mongoose.Types.ObjectId();
    const regulationDecidedAt = new Date(FIXED_TIME);
    const cases = [
      { firstRuns: 5, secondRuns: 6, expected: "Team A", regulation: { type: "tie", method: "normal", winnerTeamNameSnapshot: null, winnerTeamId: regulationWinnerId, decidedAt: regulationDecidedAt } },
      { firstRuns: 6, secondRuns: 5, expected: "Team B", regulation: { type: "tie", method: "normal", winnerTeamNameSnapshot: null } },
      { firstRuns: 5, secondRuns: 5, expected: null, regulation: null },
    ];

    for (const [index, scenario] of cases.entries()) {
      const regulationResult = scenario.regulation ? { ...scenario.regulation } : null;
      const originalRegulationResult = regulationResult ? { ...regulationResult } : null;
      const match = makeDocument({
        status: "completed",
        phase: "finished",
        currentInnings: 2,
        eventSequence: 20,
        result: "Match tied",
        resultData: regulationResult,
        innings1: { battingTeam: "Team A", runs: 30, balls: 12, wickets: 2, isDone: true },
        innings2: { battingTeam: "Team B", runs: 30, balls: 12, wickets: 2, isDone: true },
        __v: 0,
      });

      await withFindById(async () => match, async () => {
        const startResponse = responseRecorder();
        await liveScoringController.startSuperOver(request({
          headers: { "Idempotency-Key": `super-over-start-${index}-01`, "If-Match-Version": 0 },
        }), startResponse);
        assert.equal(startResponse.statusCode, 200);
        assert.equal(startResponse.body.match.isSuperOver, true);
        assert.equal(match.__v, 1);

        const first = new EventHistory({
          battingTeam: "Team B",
          bowlingTeam: "Team A",
          inningsNumber: 1,
          startSequence: match.eventSequence,
        });
        first.ball({ batsmanRuns: scenario.firstRuns });
        first.end();
        const second = new EventHistory({
          battingTeam: "Team A",
          bowlingTeam: "Team B",
          inningsNumber: 2,
          startSequence: first.sequence,
        });
        second.ball({ batsmanRuns: scenario.secondRuns });
        second.end();
        match.superOverInnings1 = first.project();
        match.superOverInnings2 = second.project({ target: scenario.firstRuns + 1 });
        match.eventSequence = second.sequence;

        const finishResponse = responseRecorder();
        await liveScoringController.setMatchStatus(request({
          headers: { "Idempotency-Key": `super-over-finish-${index}-01`, "If-Match-Version": match.__v },
          body: { status: "completed" },
        }), finishResponse);

        assert.equal(finishResponse.statusCode, 200);
        assert.equal(match.status, "completed");
        assert.equal(match.phase, "finished");
        assert.equal(match.resultData.method, "super-over");
        assert.equal(match.resultData.type, scenario.expected ? "win" : "tie");
        assert.equal(match.resultData.winnerTeamNameSnapshot, scenario.expected);
        assert.deepEqual(match.resultData.regulationResultData, regulationResult || undefined);
        if (index === 0) {
          const preservedRegulationResult = match.resultData.regulationResultData;
          assert.ok(preservedRegulationResult.winnerTeamId instanceof mongoose.Types.ObjectId);
          assert.equal(preservedRegulationResult.winnerTeamId.toHexString(), regulationWinnerId.toHexString());
          assert.ok(preservedRegulationResult.decidedAt instanceof Date);
          assert.equal(preservedRegulationResult.decidedAt.getTime(), regulationDecidedAt.getTime());
          assert.notStrictEqual(preservedRegulationResult, regulationResult);
          assert.deepEqual(regulationResult, originalRegulationResult);
        }

        const reloaded = persistedFields(match);
        const classification = classifyMatchResult(reloaded);
        assert.equal(classification.kind, scenario.expected ? "win" : "tie");
        assert.equal(classification.winner, scenario.expected);
        const savedResult = {
          ...match.resultData,
          ...(match.resultData.regulationResultData
            ? { regulationResultData: { ...match.resultData.regulationResultData } }
            : {}),
        };
        const saveCount = match.saveCount;

        const repeatedResponse = responseRecorder();
        await liveScoringController.setMatchStatus(request({
          headers: { "Idempotency-Key": `super-over-repeat-${index}-01`, "If-Match-Version": match.__v },
          body: { status: "completed" },
        }), repeatedResponse);
        assert.equal(repeatedResponse.statusCode, 200);
        assert.equal(repeatedResponse.body.idempotent, true);
        assert.equal(match.saveCount, saveCount);
        assert.deepEqual(match.resultData, savedResult);
        await liveScoringController._test.waitForDerivedRebuilds();
      });
    }
  });

  test("aggregate rebuild failures are isolated so player stats still refresh", async () => {
    await liveScoringController._test.waitForDerivedRebuilds();
    const matchController = require("../controllers/matchController");
    const originalPointsRebuild = matchController.rebuildPointsTable;
    const currentPlayerRebuild = playerController.rebuildAllPlayerStats;
    const originalConsoleError = console.error;
    let playerRebuilds = 0;
    try {
      matchController.rebuildPointsTable = async () => { throw new Error("expected points failure"); };
      playerController.rebuildAllPlayerStats = async () => { playerRebuilds += 1; };
      console.error = () => {};
      liveScoringController._test.scheduleDerivedRebuilds({ tournament: "tournament-1" }, { refreshAggregates: true });
      await liveScoringController._test.waitForDerivedRebuilds();
      assert.equal(playerRebuilds, 1);
    } finally {
      matchController.rebuildPointsTable = originalPointsRebuild;
      playerController.rebuildAllPlayerStats = currentPlayerRebuild;
      console.error = originalConsoleError;
    }
  });

  test("live scoring calculates and populates player points and MOTM while match is live", async () => {
    const document = makeLiveDocument();
    await withFindById(async () => document, async () => {
      const response = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "live-points-test-01",
        expectedVersion: 0,
        runs: 6,
      }), response);

      assert.equal(response.statusCode, 200);
      const stats = response.body.match.statistics;
      assert.ok(stats, "statistics object must exist");
      assert.ok(Array.isArray(stats.players), "statistics.players must be an array");
      assert.ok(stats.players.length > 0, "statistics.players must have scored players");
      const striker = stats.players.find((p) => p.name === "Team A Batter 1");
      assert.ok(striker, "striker must be present in player statistics");
      assert.equal(striker.runs, 6);
      assert.equal(striker.sixes, 1);
      assert.ok(striker.points >= 8, "striker should have points for runs and sixes");
      assert.ok(stats.manOfTheMatch, "manOfTheMatch candidate should be populated");
      assert.equal(stats.manOfTheMatch.name, "Team A Batter 1");
      assert.ok(stats.manOfTheMatch.points >= 8, "manOfTheMatch must show points");
    });
  });

  test("setManOfTheMatch saves admin selection with points and reason", async () => {
    const document = makeLiveDocument();
    await withFindById(async () => document, async () => {
      // First score a ball so players exist in statistics
      const scoreResp = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "live-points-test-02",
        expectedVersion: 0,
        runs: 4,
      }), scoreResp);
      assert.equal(scoreResp.statusCode, 200);

      const momResp = responseRecorder();
      await liveScoringController.setManOfTheMatch(request({
        headers: {
          "Idempotency-Key": "set-mom-001",
          "If-Match-Version": 1,
        },
        body: {
          playerId: playerIdForName("Team A Batter 1"),
          nameSnapshot: "Team A Batter 1",
          points: 45,
          reason: "45 match pts",
        },
      }), momResp);

      assert.equal(momResp.statusCode, 200);
      const mom = momResp.body.match.statistics.manOfTheMatch;
      assert.ok(mom);
      assert.equal(mom.name, "Team A Batter 1");
      assert.equal(mom.points, 45);
      assert.equal(mom.reason, "45 match pts");
      assert.equal(mom.selectedByAdmin, true);
    });
  });

  test("setToss supports case-insensitive and short-name team matching without duplicating scores", async () => {
    const document = makeDocument({
      teamA: "Red Lions",
      teamB: "Blue Tigers",
      teamAShort: "RED",
      teamBShort: "BLU",
      status: "upcoming",
      phase: "upcoming",
      innings1: null,
      innings2: null,
      __v: 0,
    });
    await withFindById(async () => document, async () => {
      const response = responseRecorder();
      await liveScoringController.setToss(request({
        headers: {
          "Idempotency-Key": "toss-shortname-001",
          "If-Match-Version": 0,
        },
        body: {
          winner: "BLU",
          decision: "bat",
        },
      }), response);

      assert.equal(response.statusCode, 200);
      assert.equal(response.body.match.tossWinner, "Blue Tigers");
      assert.equal(response.body.match.innings1.battingTeam, "Blue Tigers");
      assert.equal(response.body.match.innings1.bowlingTeam, "Red Lions");
    });
  });

  test("Sixer King is null when no sixes are scored, and populated only when sixes are hit", async () => {
    const document = makeLiveDocument();
    await withFindById(async () => document, async () => {
      // Ball with 4 runs (four, no sixes)
      const fourResp = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "sixer-king-test-01",
        expectedVersion: 0,
        runs: 4,
      }), fourResp);

      assert.equal(fourResp.statusCode, 200);
      const statsAfterFour = fourResp.body.match.statistics;
      assert.equal(statsAfterFour.sixerKing, null, "Sixer King must be null when 0 sixes have been hit");
      assert.ok(statsAfterFour.fourKing, "Four King should be populated when a four is hit");
      assert.equal(statsAfterFour.fourKing.fours, 1);

      // Now hit a 6
      const sixResp = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "sixer-king-test-02",
        expectedVersion: 1,
        runs: 6,
      }), sixResp);

      assert.equal(sixResp.statusCode, 200);
      const statsAfterSix = sixResp.body.match.statistics;
      assert.ok(statsAfterSix.sixerKing, "Sixer King must be populated after a six is hit");
      assert.equal(statsAfterSix.sixerKing.name, "Team A Batter 1");
      assert.equal(statsAfterSix.sixerKing.sixes, 1);
    });
  });

  test("adding an incoming batter after a wicket refreshes statistics and saves the Match", async () => {
    const history = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
    history.ball({
      isWicket: true,
      wicketType: "bowled",
      outPlayerName: "Team A Batter 1",
      outPlayerId: playerIdForName("Team A Batter 1"),
    });
    const document = makeLiveDocument({
      innings1: history.project(),
      eventSequence: history.sequence,
    });
    const incomingName = "Team A Batter 3";
    const incomingId = playerIdForName(incomingName);

    await withFindById(async () => document, async () => {
      const addRequest = request({
        headers: {
          "Idempotency-Key": "add-incoming-batter-001",
          "If-Match-Version": 0,
        },
        body: { playerId: incomingId, nameSnapshot: incomingName },
      });
      addRequest.params.num = "1";
      const response = responseRecorder();
      await liveScoringController.addBatsman(addRequest, response);

      assert.equal(response.statusCode, 200);
      assert.equal(document.saveCount, 1);
      const incoming = response.body.match.innings1.batsmen.find((batter) => batter.playerId === incomingId);
      assert.ok(incoming);
      assert.equal(incoming.isActive, true);
      assert.equal(incoming.isStriker, true);
      assert.ok(response.body.match.statistics.players.some((player) => player.playerId === incomingId));
    });
  });

  test("retired-hurt return is rejected until a later wicket falls, then restores the batter without losing runs", async () => {
    const history = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
    history.ball({ batsmanRuns: 1 });
    history.ball({ batsmanRuns: 2 });
    history.ball({
      isWicket: true,
      wicketType: "retiredHurt",
      outPlayerName: "Team A Batter 1",
      outPlayerId: playerIdForName("Team A Batter 1"),
      bowlerName: "",
    });
    const document = makeLiveDocument({
      innings1: history.project(),
      eventSequence: history.sequence,
    });
    const retiredPlayerId = playerIdForName("Team A Batter 1");
    const retiredPlayerName = "Team A Batter 1";
    const returnRequest = (actionId, expectedVersion) => {
      const value = request({
        headers: { "Idempotency-Key": actionId, "If-Match-Version": expectedVersion },
        body: { playerId: retiredPlayerId, nameSnapshot: retiredPlayerName },
      });
      value.params.num = "1";
      return value;
    };

    await withFindById(async () => document, async () => {
      let response = responseRecorder();
      await liveScoringController.addBatsman(returnRequest("retired-hurt-too-early", 0), response);
      assert.equal(response.statusCode, 422);
      assert.equal(response.body.code, "RETIRED_HURT_RETURN_NOT_ELIGIBLE");
      assert.equal(document.saveCount, 0);
      assert.equal(document.innings1.events.filter((event) => event.type === ADD_BATTER).length, 2);

      const replacementName = "Team A Batter 3";
      const replacementId = playerIdForName(replacementName);
      const replacementRequest = request({
        headers: { "Idempotency-Key": "retired-hurt-replacement", "If-Match-Version": 0 },
        body: { playerId: replacementId, nameSnapshot: replacementName },
      });
      replacementRequest.params.num = "1";
      response = responseRecorder();
      await liveScoringController.addBatsman(replacementRequest, response);
      assert.equal(response.statusCode, 200);
      assert.equal(document.saveCount, 1);

      response = responseRecorder();
      await liveScoringController.updateScore(request({
        headers: { "Idempotency-Key": "retired-hurt-following-wicket", "If-Match-Version": 1 },
        body: {
          inningsNum: 1,
          batterName: "Team A Batter 2",
          nonStrikerName: replacementName,
          bowlerName: "Team B Bowler 1",
          batsmanRuns: 0,
          extraRuns: 0,
          isWicket: true,
          wicketType: "bowled",
          outPlayerName: "Team A Batter 2",
          outPlayerId: playerIdForName("Team A Batter 2"),
        },
      }), response);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.match.innings1.wickets, 1);
      assert.equal(document.saveCount, 2);

      response = responseRecorder();
      await liveScoringController.addBatsman(returnRequest("retired-hurt-return", 2), response);
      assert.equal(response.statusCode, 200);
      assert.equal(document.saveCount, 3);
      const returned = response.body.match.innings1.batsmen.find((batter) => batter.playerId === retiredPlayerId);
      assert.equal(returned.isActive, true);
      assert.equal(returned.isOut, false);
      assert.equal(returned.dismissal, "");
      assert.equal(returned.runs, 1);
      assert.equal(returned.balls, 1);
      assert.equal(response.body.match.innings1.runs, 3);
      assert.equal(response.body.match.innings1.wickets, 1);
      assert.equal(response.body.match.innings1.fallOfWickets.length, 1);
    });
  });

  test("undo and redo of retired hurt restore the complete batter state without a wicket", async () => {
    const history = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
    history.ball({ batsmanRuns: 4 });
    history.ball({
      isWicket: true,
      wicketType: "retiredHurt",
      outPlayerName: "Team A Batter 1",
      outPlayerId: playerIdForName("Team A Batter 1"),
      bowlerName: "",
    });
    const document = makeLiveDocument({
      innings1: history.project(),
      eventSequence: history.sequence,
    });
    const before = JSON.parse(JSON.stringify(document.innings1));

    await withFindById(async () => document, async () => {
      let response = responseRecorder();
      await liveScoringController.undoLastAction(request({
        headers: { "Idempotency-Key": "undo-retired-hurt-action", "If-Match-Version": 0 },
      }), response);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.match.innings1.wickets, 0);
      assert.equal(response.body.match.innings1.runs, 4);
      assert.equal(response.body.match.innings1.balls, 1);
      assert.equal(response.body.match.innings1.fallOfWickets.length, 0);
      const restored = response.body.match.innings1.batsmen.find((batter) => batter.name === "Team A Batter 1");
      assert.equal(restored.isActive, true);
      assert.equal(restored.isOut, false);
      assert.equal(restored.runs, 4);
      assert.equal(restored.balls, 1);

      response = responseRecorder();
      await liveScoringController.redoLastAction(request({
        headers: { "Idempotency-Key": "redo-retired-hurt-action", "If-Match-Version": 1 },
      }), response);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.match.innings1.wickets, 0);
      assert.equal(response.body.match.innings1.runs, 4);
      assert.equal(response.body.match.innings1.balls, 1);
      assert.equal(response.body.match.innings1.fallOfWickets.length, 0);
      const retired = response.body.match.innings1.batsmen.find((batter) => batter.name === "Team A Batter 1");
      assert.equal(retired.isActive, false);
      assert.equal(retired.isOut, false);
      assert.equal(retired.dismissal, "retired hurt");
      assert.equal(retired.runs, 4);
      assert.equal(retired.balls, 1);
      assert.equal(document.saveCount, 2);
      assert.equal(before.batsmen[0].runs, 4);
    });
  });

  test("declaring an innings refreshes match statistics and persists the completed innings", async () => {
    const history = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
    history.ball({ batsmanRuns: 6 });
    const document = makeLiveDocument({
      innings1: history.project(),
      eventSequence: history.sequence,
    });

    await withFindById(async () => document, async () => {
      const response = responseRecorder();
      await liveScoringController.declareInnings(request({
        headers: {
          "Idempotency-Key": "declare-innings-0001",
          "If-Match-Version": 0,
        },
        body: { inningsNum: 1, reason: "declared" },
      }), response);

      assert.equal(response.statusCode, 200);
      assert.equal(document.saveCount, 1);
      assert.equal(response.body.match.innings1.isDone, true);
      assert.ok(response.body.match.innings2);
      assert.equal(response.body.match.statistics.sixerKing.name, "Team A Batter 1");
      assert.equal(response.body.match.statistics.sixerKing.sixes, 1);
    });
  });

  test("first explicit match completion refreshes statistics and persists the final result", async () => {
    const first = new EventHistory({ battingTeam: "Team A", bowlingTeam: "Team B", inningsNumber: 1 });
    first.ball({ batsmanRuns: 6 });
    first.end();
    const second = new EventHistory({
      battingTeam: "Team B",
      bowlingTeam: "Team A",
      inningsNumber: 2,
      startSequence: first.sequence,
    });
    second.ball({ batsmanRuns: 4 });
    second.ball({ batsmanRuns: 3 });
    const document = makeDocument({
      status: "live",
      phase: "secondInnings",
      currentInnings: 2,
      eventSequence: second.sequence,
      innings1: first.project(),
      innings2: second.project({ target: 7 }),
    });

    await withFindById(async () => document, async () => {
      const response = responseRecorder();
      await liveScoringController.setMatchStatus(request({
        headers: {
          "Idempotency-Key": "finish-match-first-001",
          "If-Match-Version": 0,
        },
        body: { status: "completed" },
      }), response);

      assert.equal(response.statusCode, 200);
      assert.equal(document.saveCount, 1);
      assert.equal(response.body.match.status, "completed");
      assert.equal(response.body.match.innings2.runs, 7);
      assert.equal(response.body.match.statistics.sixerKing.name, "Team A Batter 1");
      assert.equal(response.body.match.statistics.sixerKing.sixes, 1);
      await liveScoringController._test.waitForDerivedRebuilds();
    });
  });

  test("a failed Match save during explicit completion is returned as an error", async () => {
    const document = makeLiveDocument({}, async function failSave() {
      throw new Error("simulated Match persistence failure");
    });
    const originalConsoleError = console.error;

    try {
      console.error = () => {};
      await withFindById(async () => document, async () => {
        const response = responseRecorder();
        await liveScoringController.setMatchStatus(request({
          headers: {
            "Idempotency-Key": "finish-match-save-fail-01",
            "If-Match-Version": 0,
          },
          body: { status: "completed", noResult: true },
        }), response);

        assert.equal(response.statusCode, 500);
        assert.equal(response.body.success, false);
        assert.equal(response.body.match, undefined);
        assert.equal(document.saveCount, 1);
        assert.equal(document.__v, 0);
      });
    } finally {
      console.error = originalConsoleError;
    }
  });

  test("six then wicket can be undone and redone independently without changing Sixer King count", async () => {
    const document = makeLiveDocument();

    await withFindById(async () => document, async () => {
      let response = responseRecorder();
      await liveScoringController.updateScore(scoreRequest({
        actionId: "six-before-wicket-01",
        expectedVersion: 0,
        runs: 6,
      }), response);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.match.statistics.sixerKing.name, "Team A Batter 1");
      assert.equal(response.body.match.statistics.sixerKing.sixes, 1);

      response = responseRecorder();
      await liveScoringController.updateScore(request({
        headers: {
          "Idempotency-Key": "wicket-after-six-001",
          "If-Match-Version": 1,
        },
        body: {
          inningsNum: 1,
          batterName: "Team A Batter 1",
          nonStrikerName: "Team A Batter 2",
          bowlerName: "Team B Bowler 1",
          batsmanRuns: 0,
          extraRuns: 0,
          isWicket: true,
          wicketType: "bowled",
          outPlayerName: "Team A Batter 1",
          outPlayerId: playerIdForName("Team A Batter 1"),
        },
      }), response);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.match.innings1.wickets, 1);
      assert.equal(response.body.match.statistics.sixerKing.sixes, 1);

      response = responseRecorder();
      await liveScoringController.undoLastAction(request({
        headers: { "Idempotency-Key": "undo-wicket-after-six-01", "If-Match-Version": 2 },
      }), response);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.match.innings1.runs, 6);
      assert.equal(response.body.match.innings1.wickets, 0);
      assert.equal(response.body.match.innings1.balls, 1);
      assert.equal(response.body.match.statistics.sixerKing.sixes, 1);

      response = responseRecorder();
      await liveScoringController.undoLastAction(request({
        headers: { "Idempotency-Key": "undo-six-after-wicket-1", "If-Match-Version": 3 },
      }), response);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.match.innings1.runs, 0);
      assert.equal(response.body.match.innings1.wickets, 0);
      assert.equal(response.body.match.innings1.balls, 0);
      assert.equal(response.body.match.statistics.sixerKing, null);

      response = responseRecorder();
      await liveScoringController.redoLastAction(request({
        headers: { "Idempotency-Key": "redo-six-after-wicket-01", "If-Match-Version": 4 },
      }), response);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.match.innings1.runs, 6);
      assert.equal(response.body.match.innings1.wickets, 0);
      assert.equal(response.body.match.statistics.sixerKing.sixes, 1);

      response = responseRecorder();
      await liveScoringController.redoLastAction(request({
        headers: { "Idempotency-Key": "redo-wicket-after-six-01", "If-Match-Version": 5 },
      }), response);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.match.innings1.runs, 6);
      assert.equal(response.body.match.innings1.wickets, 1);
      assert.equal(response.body.match.statistics.sixerKing.name, "Team A Batter 1");
      assert.equal(response.body.match.statistics.sixerKing.sixes, 1);
      assert.equal(document.innings1.events.filter((event) => event.type === "BALL").length, 2);
    });
  });

  test("global registered players from other teams or without a team can bat, bowl, and record match stats without altering Player.team", async () => {
    const crossTeamBatterId = "507f1f77bcf86cd7994390a1";
    const teamlessBatterId = "507f1f77bcf86cd7994390a2";
    const crossTeamBowlerId = "507f1f77bcf86cd7994390a3";
    const rosterPlayers = [
      { _id: crossTeamBatterId, name: "Cross Team Batter", team: "Team Z" },
      { _id: teamlessBatterId, name: "Teamless Batter", team: "" },
      { _id: crossTeamBowlerId, name: "Cross Team Bowler", team: "Team A" },
    ];
    const { emptyInningsState } = require("../services/scoringEngine");
    let document = makeLiveDocument({
      innings1: { ...emptyInningsState("Team A", "Team B"), events: [], redoStack: [], eventHistoryInitialized: true, rulesVersion: 1 },
      __v: 0,
    }, async function save() {
      this.__v += 1;
      document = this;
      return this;
    });
    const origPlayerFindById = Player.findById;
    Player.findById = (playerId) => ({
      select() { return this; },
      lean: async () => rosterPlayers.find((p) => p._id === String(playerId)) || null,
    });
    try {
      await withFindById(async () => document, async () => {
        let res = responseRecorder();
        await liveScoringController.addBatsman({
          ...request({
            headers: { "Idempotency-Key": "global-bat-1", "If-Match-Version": 0 },
            body: { playerId: crossTeamBatterId, name: "Cross Team Batter" },
          }),
          params: { id: MATCH_ID, num: "1" },
        }, res);
        assert.equal(res.statusCode, 200);

        res = responseRecorder();
        await liveScoringController.addBatsman({
          ...request({
            headers: { "Idempotency-Key": "global-bat-2", "If-Match-Version": 1 },
            body: { playerId: teamlessBatterId, name: "Teamless Batter" },
          }),
          params: { id: MATCH_ID, num: "1" },
        }, res);
        assert.equal(res.statusCode, 200);

        res = responseRecorder();
        await liveScoringController.addBowler({
          ...request({
            headers: { "Idempotency-Key": "global-bowl-1", "If-Match-Version": 2 },
            body: { playerId: crossTeamBowlerId, name: "Cross Team Bowler" },
          }),
          params: { id: MATCH_ID, num: "1" },
        }, res);
        assert.equal(res.statusCode, 200);

        res = responseRecorder();
        await liveScoringController.updateScore(request({
          headers: { "Idempotency-Key": "global-ball-1", "If-Match-Version": 3 },
          body: {
            inningsNum: 1,
            batsmanRuns: 4,
            extraRuns: 0,
            batterName: "Cross Team Batter",
            batterId: crossTeamBatterId,
            nonStrikerName: "Teamless Batter",
            nonStrikerId: teamlessBatterId,
            bowlerName: "Cross Team Bowler",
            bowlerId: crossTeamBowlerId,
          },
        }), res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.match.innings1.runs, 4);
        assert.ok(res.body.match.statistics.players.some((p) => String(p.playerId) === crossTeamBatterId && p.runs === 4));
        assert.ok(res.body.match.statistics.players.some((p) => String(p.playerId) === crossTeamBowlerId && p.ballsBowled === 1));
        assert.equal(rosterPlayers[0].team, "Team Z");
        assert.equal(rosterPlayers[1].team, "");
        assert.equal(rosterPlayers[2].team, "Team A");
      });
    } finally {
      Player.findById = origPlayerFindById;
    }
  });
});
