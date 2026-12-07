"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

test("live server lifecycle contains no backup execution or in-process scheduler", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.doesNotMatch(source, /runDatabaseBackup|startAutomaticBackups|stopAutomaticBackups|canRunBackups/);
  assert.match(source, /process\.on\("SIGTERM"/);
  assert.match(source, /process\.on\("SIGINT"/);
  assert.match(source, /process\.on\("uncaughtException"/);
  assert.match(source, /process\.on\("unhandledRejection"/);
});
