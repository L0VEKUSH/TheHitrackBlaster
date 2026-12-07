"use strict";

const DEFAULT_RETRY_DELAY_MS = 15000;
const MIN_RETRY_DELAY_MS = 5000;
const MAX_RETRY_DELAY_MS = 60000;

const normalizeRetryDelay = (value) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RETRY_DELAY_MS;
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(MIN_RETRY_DELAY_MS, parsed));
};

const createStartupStatsRebuildScheduler = ({
  rebuild,
  isConnected,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onFailure = () => {},
}) => {
  if (typeof rebuild !== "function" || typeof isConnected !== "function") {
    throw new TypeError("rebuild and isConnected callbacks are required");
  }

  const retryDelay = normalizeRetryDelay(retryDelayMs);
  let stopped = false;
  let succeeded = false;
  let inFlight = null;
  let retryTimer = null;
  let stopPromise = null;

  const canStart = () => !stopped && !succeeded && isConnected();

  const clearRetryTimer = () => {
    if (retryTimer === null) return;
    clearTimer(retryTimer);
    retryTimer = null;
  };

  const reportFailure = (error) => {
    try {
      onFailure(error);
    } catch {
      // A diagnostic callback must not disable the recovery scheduler.
    }
  };

  let run;
  const scheduleRetry = () => {
    if (stopped || succeeded || inFlight || retryTimer !== null || !isConnected()) return;
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (stopped || succeeded || !isConnected()) return false;
      return run();
    }, retryDelay);
    retryTimer?.unref?.();
  };

  run = () => {
    if (stopped || succeeded || !isConnected()) return Promise.resolve(false);
    if (inFlight) return inFlight;

    let attempt;
    attempt = Promise.resolve()
      .then(() => canStart() ? rebuild({ shouldRun: canStart }) : false)
      .then((result) => {
        if (result === true) {
          succeeded = true;
          clearRetryTimer();
          return true;
        }
        if (succeeded || stopped) return false;
        reportFailure(null);
        return false;
      }, (error) => {
        if (succeeded || stopped) return false;
        reportFailure(error);
        return false;
      })
      .finally(() => {
        if (inFlight === attempt) inFlight = null;
        scheduleRetry();
      });

    inFlight = attempt;
    return attempt;
  };

  return {
    onConnected() {
      if (stopped || succeeded || !isConnected()) return Promise.resolve(false);
      if (inFlight) return inFlight;
      if (retryTimer !== null) return Promise.resolve(false);
      return run();
    },
    onDisconnected() {
      clearRetryTimer();
    },
    notifySuccessfulRebuild() {
      succeeded = true;
      clearRetryTimer();
    },
    stop() {
      if (!stopped) {
        stopped = true;
        clearRetryTimer();
      }
      if (!stopPromise) stopPromise = inFlight || Promise.resolve(false);
      return stopPromise;
    },
    getState() {
      return {
        stopped,
        succeeded,
        inFlight: inFlight !== null,
        retryScheduled: retryTimer !== null,
        retryDelayMs: retryDelay,
      };
    },
  };
};

module.exports = { createStartupStatsRebuildScheduler };
