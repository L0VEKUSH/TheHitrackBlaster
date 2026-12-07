"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createStartupStatsRebuildScheduler } = require("../utils/startupStatsRebuildScheduler");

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
    clearTimer(timer) {
      timer.cleared = true;
    },
    pending() {
      return timers.filter((timer) => !timer.cleared && !timer.fired);
    },
    async fireNext() {
      const timer = this.pending().sort((left, right) => left.due - right.due)[0];
      assert.ok(timer, "expected one scheduled retry");
      timer.fired = true;
      now = Math.max(now, timer.due);
      return timer.callback();
    },
    async advanceBy(milliseconds) {
      const target = now + milliseconds;
      while (true) {
        const timer = this.pending()
          .filter((item) => item.due <= target)
          .sort((left, right) => left.due - right.due)[0];
        if (!timer) break;
        timer.fired = true;
        now = timer.due;
        await timer.callback();
      }
      now = target;
    },
  };
};

const makeScheduler = ({ rebuild, connected = () => true, clock = makeClock(), retryDelayMs } = {}) => ({
  clock,
  scheduler: createStartupStatsRebuildScheduler({
    rebuild,
    isConnected: connected,
    retryDelayMs,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  }),
});

test("startup stats rebuild runs once after connection and does not retry after success", async () => {
  let calls = 0;
  const { scheduler, clock } = makeScheduler({ rebuild: async () => { calls += 1; return true; } });

  assert.equal(await scheduler.onConnected(), true);
  assert.equal(await scheduler.onConnected(), false);
  assert.equal(calls, 1);
  assert.equal(clock.pending().length, 0);
  assert.equal(scheduler.getState().succeeded, true);
});

test("a failed startup rebuild retries after the bounded delay and stops after success", async () => {
  let calls = 0;
  const { scheduler, clock } = makeScheduler({ rebuild: async () => (++calls === 1 ? false : true) });

  assert.equal(await scheduler.onConnected(), false);
  assert.equal(calls, 1);
  assert.equal(clock.pending().length, 1);
  assert.equal(clock.pending()[0].delay, 15000);

  assert.equal(await clock.fireNext(), true);
  assert.equal(calls, 2);
  assert.equal(clock.pending().length, 0);
  assert.equal(scheduler.getState().succeeded, true);
});

test("repeated failures keep one in-flight rebuild and schedule only one next retry", async () => {
  let calls = 0;
  let active = 0;
  let maximumActive = 0;
  let releaseFirst;
  const firstAttempt = new Promise((resolve) => { releaseFirst = resolve; });
  const { scheduler, clock } = makeScheduler({
    rebuild: async () => {
      calls += 1;
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      if (calls === 1) await firstAttempt;
      active -= 1;
      return false;
    },
  });

  const first = scheduler.onConnected();
  await Promise.resolve();
  const overlappingConnection = scheduler.onConnected();
  assert.equal(calls, 1);
  assert.equal(overlappingConnection, first);

  releaseFirst();
  assert.equal(await first, false);
  assert.equal(clock.pending().length, 1);
  assert.equal(await clock.fireNext(), false);
  assert.equal(calls, 2);
  assert.equal(maximumActive, 1);
  assert.equal(clock.pending().length, 1);
});

test("disconnect prevents retries while offline and reconnect starts one fresh attempt", async () => {
  let connected = true;
  let calls = 0;
  let releaseFirst;
  const firstAttempt = new Promise((resolve) => { releaseFirst = resolve; });
  const { scheduler, clock } = makeScheduler({
    connected: () => connected,
    rebuild: async () => (++calls === 1 ? firstAttempt : true),
  });

  const first = scheduler.onConnected();
  await Promise.resolve();
  connected = false;
  scheduler.onDisconnected();
  releaseFirst(false);
  assert.equal(await first, false);
  assert.equal(calls, 1);
  assert.equal(clock.pending().length, 0);

  assert.equal(await scheduler.onConnected(), false);
  assert.equal(calls, 1, "an offline connection notification must not run the rebuild");
  connected = true;
  assert.equal(await scheduler.onConnected(), true);
  assert.equal(calls, 2);
  assert.equal(clock.pending().length, 0);
});

test("shutdown clears a retry and prevents later connection notifications from running it", async () => {
  let calls = 0;
  const { scheduler, clock } = makeScheduler({ rebuild: async () => { calls += 1; return false; } });

  assert.equal(await scheduler.onConnected(), false);
  assert.equal(clock.pending().length, 1);
  scheduler.stop();
  assert.equal(clock.pending().length, 0);
  assert.equal(await scheduler.onConnected(), false);
  assert.equal(calls, 1);
  assert.equal(scheduler.getState().stopped, true);
});

test("shutdown during a failed in-flight rebuild does not schedule another attempt", async () => {
  let releaseAttempt;
  const pendingAttempt = new Promise((resolve) => { releaseAttempt = resolve; });
  const clock = makeClock();
  let calls = 0;
  const { scheduler } = makeScheduler({
    clock,
    rebuild: async () => { calls += 1; return pendingAttempt; },
  });

  const attempt = scheduler.onConnected();
  await Promise.resolve();
  scheduler.stop();
  releaseAttempt(false);
  assert.equal(await attempt, false);
  assert.equal(calls, 1);
  assert.equal(clock.pending().length, 0);
});

test("successful rebuild notification clears a pending retry without canceling a running attempt", async () => {
  let releaseAttempt;
  const pendingAttempt = new Promise((resolve) => { releaseAttempt = resolve; });
  const clock = makeClock();
  let calls = 0;
  const { scheduler } = makeScheduler({
    clock,
    rebuild: async () => {
      calls += 1;
      return calls === 1 ? false : pendingAttempt;
    },
  });

  assert.equal(await scheduler.onConnected(), false);
  assert.equal(clock.pending().length, 1);
  const retry = clock.advanceBy(15000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 2);
  assert.equal(scheduler.getState().inFlight, true);

  scheduler.notifySuccessfulRebuild();
  assert.equal(scheduler.getState().succeeded, true);
  releaseAttempt(false);
  await retry;
  assert.equal(scheduler.getState().inFlight, false);
  assert.equal(clock.pending().length, 0);
  assert.equal(calls, 2, "the running attempt was allowed to settle and no retry remains");
});

test("rejected rebuild callbacks are reported, retried once, and repeated stop is idempotent", async () => {
  const clock = makeClock();
  const errors = [];
  let calls = 0;
  const scheduler = createStartupStatsRebuildScheduler({
    rebuild: () => {
      calls += 1;
      throw new Error("controlled callback rejection");
    },
    isConnected: () => true,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onFailure: (error) => errors.push(error),
  });

  assert.equal(await scheduler.onConnected(), false);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "controlled callback rejection");
  assert.equal(clock.pending().length, 1);
  const stoppedAttempt = scheduler.stop();
  assert.equal(scheduler.stop(), stoppedAttempt);
  await stoppedAttempt;
  assert.equal(clock.pending().length, 0);
  assert.equal(await scheduler.onConnected(), false);
  assert.equal(calls, 1);
});

test("retry delay is clamped to a bounded interval", async () => {
  const shortClock = makeClock();
  const shortDelay = makeScheduler({
    clock: shortClock,
    retryDelayMs: 1,
    rebuild: async () => false,
  }).scheduler;

  await shortDelay.onConnected();
  assert.equal(shortClock.pending()[0].delay, 5000);
  shortDelay.stop();

  const longClock = makeClock();
  const longDelay = makeScheduler({
    clock: longClock,
    retryDelayMs: 120000,
    rebuild: async () => false,
  }).scheduler;
  await longDelay.onConnected();
  assert.equal(longClock.pending()[0].delay, 60000);
  longDelay.stop();
});
