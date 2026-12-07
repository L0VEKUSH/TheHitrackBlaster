"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Match = require("../models/Match");
const Player = require("../models/Player");
const playerController = require("../controllers/playerController");
const { createStartupStatsRebuildScheduler } = require("../utils/startupStatsRebuildScheduler");

const originals = {
  playerFind: Player.find,
  matchFind: Match.find,
  consoleError: console.error,
};

const restore = () => {
  Player.find = originals.playerFind;
  Match.find = originals.matchFind;
  console.error = originals.consoleError;
  playerController.setPlayerStatsRebuildSuccessNotifier(null);
};

const makeClock = () => {
  const timers = [];
  let now = 0;
  return {
    timers,
    setTimer(callback, delay) {
      const timer = { callback, delay, due: now + delay, cleared: false, fired: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) { timer.cleared = true; },
    pending() { return timers.filter((timer) => !timer.cleared && !timer.fired); },
    async advanceBy(milliseconds) {
      const target = now + milliseconds;
      while (true) {
        const timer = this.pending().filter((item) => item.due <= target).sort((a, b) => a.due - b.due)[0];
        if (!timer) break;
        timer.fired = true;
        now = timer.due;
        await timer.callback();
      }
      now = target;
    },
  };
};

const waitFor = async (predicate) => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("timed out waiting for queued rebuild state");
};

test("player-stat rebuild treats empty player and match inputs as a successful no-op", async () => {
  Player.find = async () => [];
  Match.find = () => ({ lean: async () => [] });
  console.error = () => {};
  try {
    assert.equal(await playerController.rebuildAllPlayerStats(), true);
  } finally {
    restore();
  }
});

test("player-stat rebuild returns true after all player writes succeed", async () => {
  const player = {
    _id: "player-1",
    name: "Player One",
    saves: 0,
    async save() { this.saves += 1; },
  };
  Player.find = async () => [player];
  Match.find = () => ({ lean: async () => [] });
  console.error = () => {};
  try {
    assert.equal(await playerController.rebuildAllPlayerStats(), true);
    assert.equal(player.saves, 1);
  } finally {
    restore();
  }
});

test("player-stat rebuild returns false when source reads fail", async () => {
  Player.find = async () => { throw new Error("mocked player query failure"); };
  Match.find = () => ({ lean: async () => [] });
  console.error = () => {};
  try {
    assert.equal(await playerController.rebuildAllPlayerStats(), false);
  } finally {
    restore();
  }
});

test("player-stat rebuild returns false and exposes a partial write when a later player save fails", async () => {
  const savedPlayers = [];
  const first = {
    _id: "player-1",
    name: "Player One",
    async save() { savedPlayers.push(this._id); },
  };
  const second = {
    _id: "player-2",
    name: "Player Two",
    async save() { throw new Error("mocked player save failure"); },
  };
  Player.find = async () => [first, second];
  Match.find = () => ({ lean: async () => [] });
  console.error = () => {};
  try {
    assert.equal(await playerController.rebuildAllPlayerStats(), false);
    assert.deepEqual(savedPlayers, ["player-1"]);
  } finally {
    restore();
  }
});

test("retry after a partial player save recomputes from source without double-counting", async () => {
  const records = ["player-1", "player-2"].map((id) => ({
    _id: id,
    name: id,
    baseBatting: { matches: 0, innings: 1, notOuts: 1, runs: 17, highestScore: 17, average: 17, strikeRate: 0, hundreds: 0, fifties: 0, fours: 0, sixes: 0 },
    baseBowling: { matches: 0, innings: 0, wickets: 0, runs: 0, balls: 0, bestFigures: "0/0", average: 0, economy: 0, strikeRate: 0, fiveWickets: 0, maidens: 0 },
    batting: { runs: 0 },
    bowling: { runs: 0 },
    writes: 0,
  }));
  let failSecondPlayerOnce = true;
  Player.find = async () => records.map((record) => ({
    ...record,
    async save() {
      if (this._id === "player-2" && failSecondPlayerOnce) {
        failSecondPlayerOnce = false;
        throw new Error("simulated later player save failure");
      }
      record.batting = { ...this.batting };
      record.bowling = { ...this.bowling };
      record.battingByFormat = { ...this.battingByFormat };
      record.bowlingByFormat = { ...this.bowlingByFormat };
      record.writes += 1;
    },
  }));
  Match.find = () => ({ lean: async () => [] });
  console.error = () => {};
  try {
    assert.equal(await playerController.rebuildAllPlayerStats(), false);
    assert.equal(records[0].batting.runs, 17, "the first player's write remains persisted after the later save fails");
    assert.equal(records[1].writes, 0, "the later player's failed save remains unapplied");

    assert.equal(await playerController.rebuildAllPlayerStats(), true);
    assert.equal(records[0].batting.runs, 17, "retry recomputes from base stats instead of adding to the prior partial result");
    assert.equal(records[1].batting.runs, 17);
    assert.equal(records[0].writes, 2);
    assert.equal(records[1].writes, 1);
  } finally {
    restore();
  }
});

test("concurrent player-stat rebuild requests are serialized within the process", async () => {
  let releaseFirstRead;
  const firstRead = new Promise((resolve) => { releaseFirstRead = resolve; });
  let reads = 0;
  let activeReads = 0;
  let maximumActiveReads = 0;
  Player.find = async () => {
    reads += 1;
    activeReads += 1;
    maximumActiveReads = Math.max(maximumActiveReads, activeReads);
    if (reads === 1) await firstRead;
    activeReads -= 1;
    return [];
  };
  Match.find = () => ({ lean: async () => [] });
  console.error = () => {};
  try {
    const first = playerController.rebuildAllPlayerStats();
    await Promise.resolve();
    const second = playerController.rebuildAllPlayerStats();
    await Promise.resolve();
    assert.equal(reads, 1, "the second rebuild waits behind the in-flight rebuild");
    releaseFirstRead();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.equal(reads, 2, "each caller gets a fresh serialized rebuild");
    assert.equal(maximumActiveReads, 1);
  } finally {
    restore();
  }
});

test("the rebuild queue continues after a queued task rejects unexpectedly", async () => {
  Player.find = async () => [];
  Match.find = () => ({ lean: async () => [] });
  console.error = () => {};
  try {
    await assert.rejects(
      playerController.rebuildAllPlayerStats({ shouldRun: () => { throw new Error("controlled queue rejection"); } }),
      /controlled queue rejection/,
    );
    assert.equal(await playerController.rebuildAllPlayerStats(), true);
  } finally {
    restore();
  }
});

test("shutdown skips a startup rebuild queued behind a manual rebuild", async () => {
  let releaseManual;
  let signalManualStarted;
  const manualGate = new Promise((resolve) => { releaseManual = resolve; });
  const manualStarted = new Promise((resolve) => { signalManualStarted = resolve; });
  let playerFindCalls = 0;
  Player.find = async () => {
    playerFindCalls += 1;
    if (playerFindCalls === 1) {
      signalManualStarted();
      await manualGate;
      throw new Error("controlled manual rebuild failure");
    }
    return [];
  };
  Match.find = () => ({ lean: async () => [] });
  console.error = () => {};

  const clock = makeClock();
  let startupQueueEntries = 0;
  const scheduler = createStartupStatsRebuildScheduler({
    rebuild: (options) => {
      startupQueueEntries += 1;
      return playerController.rebuildAllPlayerStats(options);
    },
    isConnected: () => true,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  playerController.setPlayerStatsRebuildSuccessNotifier(scheduler.notifySuccessfulRebuild);

  try {
    const manual = playerController.rebuildAllPlayerStats();
    await manualStarted;
    const startupAttempt = scheduler.onConnected();
    await waitFor(() => startupQueueEntries === 1);
    assert.equal(playerFindCalls, 1, "startup work is queued behind the active manual rebuild");

    const shutdownWait = scheduler.stop();
    releaseManual();
    assert.equal(await manual, false);
    assert.equal(await startupAttempt, false);
    await shutdownWait;

    assert.equal(playerFindCalls, 1, "the queued startup task is skipped after shutdown begins");
    assert.equal(clock.pending().length, 0, "shutdown leaves no retry scheduled");
    assert.equal(scheduler.getState().stopped, true);
  } finally {
    releaseManual();
    restore();
  }
});

test("manual rebuild success cancels a startup retry while manual failure preserves it", async () => {
  const clock = makeClock();
  let playerFindCalls = 0;
  Player.find = async () => {
    playerFindCalls += 1;
    if (playerFindCalls <= 2) throw new Error("controlled rebuild failure");
    return [];
  };
  Match.find = () => ({ lean: async () => [] });
  console.error = () => {};

  const scheduler = createStartupStatsRebuildScheduler({
    rebuild: (options) => playerController.rebuildAllPlayerStats(options),
    isConnected: () => true,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  playerController.setPlayerStatsRebuildSuccessNotifier(scheduler.notifySuccessfulRebuild);

  try {
    assert.equal(await scheduler.onConnected(), false, "startup rebuild fails");
    assert.equal(clock.pending().length, 1, "startup retry is pending");

    assert.equal(await playerController.rebuildAllPlayerStats(), false, "manual rebuild also fails");
    assert.equal(clock.pending().length, 1, "manual failure does not cancel startup retry");

    assert.equal(await playerController.rebuildAllPlayerStats(), true, "a later manual rebuild succeeds");
    assert.equal(clock.pending().length, 0, "manual success cancels the pending startup retry");
    await clock.advanceBy(60000);
    assert.equal(playerFindCalls, 3, "no redundant rebuild runs after the retry deadline");
    assert.equal(scheduler.getState().succeeded, true);
  } finally {
    scheduler.stop();
    restore();
  }
});
