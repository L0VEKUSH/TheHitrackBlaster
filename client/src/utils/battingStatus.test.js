import assert from "node:assert/strict";
import { test } from "node:test";
import {
  batterDisplayStatus,
  hasRetiredHurtStatus,
  isBatterUnavailableInRoster,
  isInactiveRetiredHurt,
} from "./battingStatus.js";

test("retired hurt remains visible as not out and can be selected to return", () => {
  const batter = { isOut: false, isActive: false, dismissal: "retired hurt" };

  assert.equal(hasRetiredHurtStatus(batter), true);
  assert.equal(isInactiveRetiredHurt(batter), true);
  assert.equal(batterDisplayStatus(batter), "retired hurt (not out)");
});

test("retired out stays a dismissal and is never offered as a retired-hurt return", () => {
  const batter = { isOut: true, isActive: false, dismissal: "retired out" };

  assert.equal(hasRetiredHurtStatus(batter), false);
  assert.equal(isInactiveRetiredHurt(batter), false);
  assert.equal(batterDisplayStatus(batter), "retired out");
});

test("a resumed batter has no retired-hurt status", () => {
  const batter = { isOut: false, isActive: true, dismissal: "" };

  assert.equal(hasRetiredHurtStatus(batter), false);
  assert.equal(isInactiveRetiredHurt(batter), false);
  assert.equal(batterDisplayStatus(batter), "");
});

test("roster availability allows new and retired-hurt batters while disabling active and dismissed batters", () => {
  assert.equal(isBatterUnavailableInRoster(undefined), false);
  assert.equal(isBatterUnavailableInRoster({ isOut: false, isActive: false, dismissal: "retired hurt" }), false);
  assert.equal(isBatterUnavailableInRoster({ isOut: false, isActive: true, dismissal: "" }), true);
  assert.equal(isBatterUnavailableInRoster({ isOut: true, isActive: false, dismissal: "retired out" }), true);
  assert.equal(isBatterUnavailableInRoster({ isOut: true, isActive: false, dismissal: "bowled" }), true);
});
