"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const test = require("node:test");
const mongoose = require("mongoose");
const {
  makeMongoUri,
  openIntegrationRun,
  validateTarget,
} = require("../helpers/mongoIntegrationHarness");

const majority = { w: "majority", wtimeout: 15000 };

const responseRecorder = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const childReaderScript = [
  '"use strict";',
  "const mongoose = require('mongoose');",
  "const { createInterface } = require('node:readline');",
  "const harness = require('./test/helpers/mongoIntegrationHarness');",
  "(async () => {",
  "  const uri = process.env.HITRACK_TEST_MONGO_URI;",
  "  const databaseName = process.env.HITRACK_TEST_DATABASE;",
  "  harness.validateTarget(uri, databaseName);",
  "  if (mongoose.connection.readyState !== 0) throw new Error('default connection is already in use');",
  "  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000, connectTimeoutMS: 5000 });",
  "  const connection = mongoose.connection;",
  "  if (connection.name !== databaseName || connection.db.databaseName !== databaseName || connection.host !== '127.0.0.1' || ![27118, 27119, 27120].includes(Number(connection.port))) throw new Error('connected target failed isolation checks');",
  "  const admin = connection.db.admin();",
  "  harness.validateReplicaSetMembership(await admin.command({ hello: 1 }), await admin.command({ replSetGetConfig: 1 }));",
  "  const controller = require('./controllers/matchController');",
  "  process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + '\\n');",
  "  const input = createInterface({ input: process.stdin });",
  "  for await (const line of input) {",
  "    const request = JSON.parse(line);",
  "    if (request.close) break;",
  "    try {",
  "      const result = await controller.getPlayerLeaderboards(request.tournamentId);",
  "      const player = result?.overall?.find((entry) => entry.playerId === 'cache-batter');",
  "      process.stdout.write(JSON.stringify({ id: request.id, publication: result?.publication || null, runs: player?.runs ?? null }) + '\\n');",
  "    } catch (error) {",
  "      process.stdout.write(JSON.stringify({ id: request.id, error: error.name || 'Error' }) + '\\n');",
  "    }",
  "  }",
  "  await mongoose.disconnect();",
  "})().catch((error) => {",
  "  process.stdout.write(JSON.stringify({ ready: false, error: error.name || 'Error' }) + '\\n');",
  "  process.exitCode = 1;",
  "});",
].join("\n");

const startIndependentReader = async (databaseName, uri) => {
  const serverDirectory = __dirname.replace(/[\\/]test[\\/]integration$/, "");
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    HITRACK_TEST_MONGO_URI: uri,
    HITRACK_TEST_DATABASE: databaseName,
  };
  const child = spawn(process.execPath, ["-e", childReaderScript], {
    cwd: serverDirectory,
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const input = createInterface({ input: child.stdout });
  const queued = [];
  const waiting = [];
  let exit = null;
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-4000); });
  input.on("line", (line) => {
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      value = { invalidJsonLine: true };
    }
    const waiter = waiting.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(value);
    } else {
      queued.push(value);
    }
  });
  child.on("exit", (code, signal) => {
    exit = { code, signal };
    while (waiting.length) {
      const waiter = waiting.shift();
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`Independent reader exited (${code ?? signal}): ${stderr}`));
    }
  });
  child.on("error", (error) => {
    while (waiting.length) {
      const waiter = waiting.shift();
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  });

  const nextMessage = (timeoutMs = 20000) => {
    if (queued.length) return Promise.resolve(queued.shift());
    if (exit) return Promise.reject(new Error(`Independent reader exited (${exit.code ?? exit.signal}): ${stderr}`));
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = waiting.indexOf(waiter);
          if (index >= 0) waiting.splice(index, 1);
          reject(new Error(`Timed out waiting for independent reader: ${stderr}`));
        }, timeoutMs),
      };
      waiting.push(waiter);
    });
  };

  const ready = await nextMessage();
  assert.equal(ready.ready, true, `independent process must validate its own application context: ${JSON.stringify(ready)}`);
  assert.ok(Number.isInteger(ready.pid));

  return {
    pid: child.pid,
    async read(tournamentId) {
      const id = randomUUID();
      child.stdin.write(`${JSON.stringify({ id, tournamentId: String(tournamentId) })}\n`);
      const result = await nextMessage();
      assert.equal(result.id, id);
      assert.equal(result.error, undefined, JSON.stringify(result));
      return result;
    },
    async close() {
      if (exit) return;
      child.stdin.write(`${JSON.stringify({ close: true })}\n`);
      child.stdin.end();
      try {
        await Promise.race([
          new Promise((resolve) => child.once("exit", resolve)),
          new Promise((_, reject) => setTimeout(() => reject(new Error("Independent reader did not exit after close")), 5000)),
        ]);
      } catch {
        child.kill();
        await new Promise((resolve) => child.once("exit", resolve));
      } finally {
        input.close();
      }
      assert.equal(exit?.code, 0, `independent reader must exit cleanly: ${stderr}`);
    },
  };
};

test("real MongoDB leaderboard reads across independent application processes and recovers after publication failure", async (t) => {
  const run = await openIntegrationRun();
  const uri = makeMongoUri(run.databaseName);
  validateTarget(uri, run.databaseName);
  t.diagnostic(`database=${run.databaseName}; independent app-process read and isolated publication-failure recovery`);

  let independentReader = null;
  let failpointEnabled = false;
  let cleaned = false;
  let adminDb = null;
  let tournamentId = null;
  const namespace = `${run.databaseName}.tournaments`;

  try {
    run.markWriteAttempted();
    const Match = require("../../models/Match");
    const Player = require("../../models/Player");
    const { Tournament } = require("../../models/other");
    const matchController = require("../../controllers/matchController");
    const matchControllerModulePath = require.resolve("../../controllers/matchController");

    for (const model of [Match, Player, Tournament]) model.schema.set("writeConcern", majority);
    await Promise.all([Match.init(), Player.init(), Tournament.init()]);
    adminDb = run.connection.db.admin();

    const tournament = await Tournament.create({ name: `Leaderboard Context ${randomUUID()}` });
    tournamentId = tournament._id;
    const match = await Match.create({
      teamA: "Context Red",
      teamB: "Context Blue",
      format: "T20",
      overs: 2,
      tournament: tournament._id,
      status: "completed",
      phase: "finished",
      result: "Context Red won by 1 run",
      resultData: { type: "win", winnerTeamName: "Context Red", method: "normal" },
      innings1: {
        battingTeam: "Context Red", bowlingTeam: "Context Blue", runs: 11, balls: 6,
        wickets: 0, extras: 0, isDone: true, batsmen: [], bowlers: [],
      },
      innings2: {
        battingTeam: "Context Blue", bowlingTeam: "Context Red", runs: 10, balls: 6,
        wickets: 1, extras: 0, isDone: true, batsmen: [], bowlers: [],
      },
      statistics: {
        players: [{
          playerId: "cache-batter",
          nameSnapshot: "Cache Batter",
          runs: 10,
          balls: 6,
          fours: 1,
          sixes: 0,
          wickets: 0,
          ballsBowled: 0,
          runsConceded: 0,
          maidens: 0,
          points: 10,
          outs: 1,
        }],
      },
    });
    const initialA = await matchController.getPlayerLeaderboards(String(tournament._id));
    assert.equal(initialA.publication.status, "published", JSON.stringify(initialA.publication));
    assert.equal(initialA.publication.revision, 1);
    assert.equal(initialA.overall.find((entry) => entry.playerId === "cache-batter").runs, 10);

    independentReader = await startIndependentReader(run.databaseName, uri);
    assert.notEqual(independentReader.pid, process.pid, "the second cache context must run in another OS process");
    const initialB = await independentReader.read(tournament._id);
    assert.equal(initialB.publication.status, "published");
    assert.equal(initialB.publication.cached, true);
    assert.equal(initialB.publication.revision, initialA.publication.revision);
    assert.equal(initialB.publication.sourceHash, initialA.publication.sourceHash);
    assert.equal(initialB.runs, 10);
    t.diagnostic(`process B primed independently: cached revision=${initialB.publication.revision}, runs=${initialB.runs}`);

    const firstUpdate = responseRecorder();
    await matchController.updateMatch({
      params: { id: String(match._id) },
      body: { venue: "Context refresh venue" },
    }, firstUpdate);
    assert.equal(firstUpdate.statusCode, 200, JSON.stringify(firstUpdate.body));
    assert.equal(firstUpdate.body.success, true);
    assert.equal(firstUpdate.body.match.venue, "Context refresh venue");
    assert.equal(firstUpdate.body.leaderboards.status, "rebuilt");
    assert.equal(firstUpdate.body.leaderboards.outcomes[0].publicationStatus, "published");

    const persistedAfterUpdate = await Tournament.findById(tournament._id)
      .select("playerLeaderboards +playerLeaderboardRevision +playerLeaderboardSourceHash")
      .lean();
    assert.equal(persistedAfterUpdate.playerLeaderboardRevision, initialA.publication.revision + 1);
    assert.notEqual(persistedAfterUpdate.playerLeaderboardSourceHash, initialA.publication.sourceHash);
    const refreshedA = await matchController.getPlayerLeaderboards(String(tournament._id));
    assert.equal(refreshedA.publication.cached, true);
    assert.equal(refreshedA.publication.revision, persistedAfterUpdate.playerLeaderboardRevision);
    assert.equal(refreshedA.overall.find((entry) => entry.playerId === "cache-batter").runs, 10);
    const refreshedB = await independentReader.read(tournament._id);
    assert.equal(refreshedB.publication.cached, true);
    assert.equal(refreshedB.publication.revision, persistedAfterUpdate.playerLeaderboardRevision);
    assert.equal(refreshedB.publication.sourceHash, persistedAfterUpdate.playerLeaderboardSourceHash);
    assert.equal(refreshedB.runs, 10);
    t.diagnostic(`production updateMatch path changed Match version/source hash and published revision=${persistedAfterUpdate.playerLeaderboardRevision}; process A and independent process B both read the new persisted projection`);

    const beforeFailureRevision = persistedAfterUpdate.playerLeaderboardRevision;
    const beforeFailureHash = persistedAfterUpdate.playerLeaderboardSourceHash;
    const beforeFailpoint = await adminDb.command({ hello: 1 });
    assert.equal(beforeFailpoint.isWritablePrimary, true);
    await adminDb.command({
      configureFailPoint: "failCommand",
      mode: { times: 2 },
      data: {
        failCommands: ["update"],
        namespace,
        errorCode: 91,
      },
    });
    failpointEnabled = true;

    const failedPublicationUpdate = responseRecorder();
    await matchController.updateMatch({
      params: { id: String(match._id) },
      body: { venue: "Context pending venue" },
    }, failedPublicationUpdate);
    assert.equal(failedPublicationUpdate.statusCode, 202, JSON.stringify(failedPublicationUpdate.body));
    assert.equal(failedPublicationUpdate.body.success, true);
    assert.equal(failedPublicationUpdate.body.match.venue, "Context pending venue");
    assert.equal(failedPublicationUpdate.body.leaderboards.status, "pending");
    assert.deepEqual(failedPublicationUpdate.body.leaderboards.pendingTournamentIds, [String(tournament._id)]);
    assert.equal(failedPublicationUpdate.body.leaderboards.outcomes[0].publicationStatus, "failed");
    assert.equal(failedPublicationUpdate.body.leaderboards.outcomes[0].reason, "rebuild-failed");

    const afterFailure = await Tournament.findById(tournament._id)
      .select("playerLeaderboards +playerLeaderboardRevision +playerLeaderboardSourceHash")
      .lean();
    assert.equal(afterFailure.playerLeaderboardRevision, beforeFailureRevision,
      "failed publication must not advance the persisted revision");
    assert.equal(afterFailure.playerLeaderboardSourceHash, beforeFailureHash,
      "failed publication must leave the previous projection marker unchanged");
    const currentMatch = await Match.findById(match._id).lean();
    assert.equal(currentMatch.venue, "Context pending venue",
      "the successful Match write must remain persisted even while its projection is stale");
    const currentSourceMatches = await matchController._leaderboardTest.loadTournamentMatches(
      await Tournament.findById(tournament._id).select("matches +playerLeaderboardRevision").lean(),
      matchController._leaderboardTest.metadataProjection,
    );
    const currentSourceHash = matchController._leaderboardTest.sourceHashForMatches(currentSourceMatches);
    assert.notEqual(currentSourceHash, afterFailure.playerLeaderboardSourceHash,
      "the persisted projection must be observably stale after the injected database update error");
    t.diagnostic(`namespace-scoped MongoDB failCommand rejected publication update in ${namespace}; Match venue persisted, projection revision stayed ${afterFailure.playerLeaderboardRevision}, source hash no longer matched`);

    await adminDb.command({ configureFailPoint: "failCommand", mode: "off" });
    failpointEnabled = false;
    const recoveredA = await matchController.getPlayerLeaderboards(String(tournament._id));
    assert.equal(recoveredA.publication.status, "published", JSON.stringify(recoveredA.publication));
    assert.equal(recoveredA.publication.cached, undefined);
    assert.equal(recoveredA.publication.revision, beforeFailureRevision + 1);
    assert.equal(recoveredA.publication.sourceHash, currentSourceHash);
    assert.equal(recoveredA.overall.find((entry) => entry.playerId === "cache-batter").runs, 10);
    const recoveredPersisted = await Tournament.findById(tournament._id)
      .select("playerLeaderboards +playerLeaderboardRevision +playerLeaderboardSourceHash")
      .lean();
    assert.equal(recoveredPersisted.playerLeaderboardRevision, recoveredA.publication.revision);
    assert.equal(recoveredPersisted.playerLeaderboardSourceHash, currentSourceHash);
    const recoveredB = await independentReader.read(tournament._id);
    assert.equal(recoveredB.publication.status, "published");
    assert.equal(recoveredB.publication.cached, true);
    assert.equal(recoveredB.publication.revision, recoveredA.publication.revision);
    assert.equal(recoveredB.publication.sourceHash, currentSourceHash);
    assert.equal(recoveredB.runs, 10);
    t.diagnostic(`subsequent production reads recovered the stale snapshot: process A published revision=${recoveredA.publication.revision}; process B observed the same persisted revision as cached`);

    assert.ok(require.cache[matchControllerModulePath], "parent application context remains loaded while the child runs independently");
  } finally {
    if (failpointEnabled && adminDb) {
      await adminDb.command({ configureFailPoint: "failCommand", mode: "off" }).catch(() => {});
    }
    if (independentReader) await independentReader.close().catch(() => {});
    cleaned = await run.cleanup();
    t.diagnostic(`cleanup dropped only this harness-owned database and verified absence: ${cleaned}`);
  }

  assert.equal(cleaned, true, "the current run's generated database must be absent after cleanup");
});
