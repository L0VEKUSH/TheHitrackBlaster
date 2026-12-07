import assert from "node:assert/strict";
import test from "node:test";

import {
  buildScorePayload,
  getWicketTypesForExtra,
  isNonDeliveryWicketType,
} from "./scoringRules.js";

test("wicket choices match the server rules for delivery extras", () => {
  assert.deepEqual(
    getWicketTypesForExtra("noBall"),
    ["runOut", "obstructingField", "hitBallTwice"],
  );
  assert.deepEqual(
    getWicketTypesForExtra("wide"),
    ["runOut", "stumped", "hitWicket", "obstructingField"],
  );
  assert.deepEqual(
    getWicketTypesForExtra("bye"),
    ["runOut", "obstructingField", "hitBallTwice"],
  );
  assert.deepEqual(
    getWicketTypesForExtra("legBye"),
    ["runOut", "obstructingField", "hitBallTwice"],
  );
});

test("an ordinary delivery keeps the full dismissal list", () => {
  const wicketTypes = getWicketTypesForExtra("");

  assert.ok(wicketTypes.includes("caught"));
  assert.ok(wicketTypes.includes("runOut"));
  assert.ok(wicketTypes.includes("retiredHurt"));
});

test("a pending free hit exposes only non-delivery administrative dismissals", () => {
  assert.deepEqual(
    getWicketTypesForExtra("", { freeHitPending: true }),
    ["retiredHurt", "retiredOut", "timedOut"],
  );
  assert.equal(isNonDeliveryWicketType("retiredOut"), true);
  assert.equal(isNonDeliveryWicketType("runOut"), false);
});

test("a pending free hit offers no wicket action alongside a delivery extra", () => {
  for (const extraType of ["wide", "noBall", "bye", "legBye", "bonus", "penalty"]) {
    assert.deepEqual(
      getWicketTypesForExtra(extraType, { freeHitPending: true }),
      [],
    );
  }
});

test("non-delivery dismissals omit bowlerName and bowlerId from the score payload", () => {
  for (const wicketType of ["retiredHurt", "retiredOut", "timedOut"]) {
    const payload = buildScorePayload({
      inningsNum: 1,
      runs: 0,
      isWicket: true,
      wicketType,
      batterName: "Alpha Player 1",
      batterId: "bat-1",
      nonStrikerName: "Alpha Player 2",
      nonStrikerId: "bat-2",
      bowlerName: "Beta Player 1",
      bowlerId: "bowl-1",
      outPlayerName: "Alpha Player 1",
      outPlayerId: "bat-1",
      metadata: { actionId: "act-12345678", expectedVersion: 4 },
    });

    assert.equal(Object.hasOwn(payload, "bowlerName"), false);
    assert.equal(Object.hasOwn(payload, "bowlerId"), false);
    assert.equal(payload.wicketType, wicketType);
    assert.equal(payload.outPlayerId, "bat-1");
  }
});

test("ordinary deliveries and bowler-attributed dismissals preserve bowlerName and bowlerId", () => {
  const delivery = buildScorePayload({
    inningsNum: 1,
    runs: 6,
    isWicket: false,
    batterName: "Alpha Player 1",
    batterId: "bat-1",
    bowlerName: "Beta Player 1",
    bowlerId: "bowl-1",
  });
  assert.equal(delivery.bowlerName, "Beta Player 1");
  assert.equal(delivery.bowlerId, "bowl-1");
  assert.equal(delivery.runs, 6);

  const bowled = buildScorePayload({
    inningsNum: 1,
    runs: 0,
    isWicket: true,
    wicketType: "bowled",
    batterName: "Alpha Player 1",
    batterId: "bat-1",
    bowlerName: "Beta Player 1",
    bowlerId: "bowl-1",
    outPlayerName: "Alpha Player 1",
    outPlayerId: "bat-1",
  });
  assert.equal(bowled.bowlerName, "Beta Player 1");
  assert.equal(bowled.bowlerId, "bowl-1");
  assert.equal(bowled.wicketType, "bowled");
});
