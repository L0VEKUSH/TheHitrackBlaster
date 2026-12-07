"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const mongoose = require("mongoose");
const { openIntegrationRun } = require("../helpers/mongoIntegrationHarness");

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

const countDocs = async (Poll, User) => ({
  polls: await Poll.countDocuments({}),
  users: await User.countDocuments({}),
});

const readPoll = (Poll, id) => Poll.findById(id)
  .select("matchId question options totalVotes isActive isResolved correctOptionId +rewardStatus +rewardedUserCount +rewardsAppliedAt")
  .readConcern("majority")
  .lean()
  .exec();

const readUser = (User, id) => User.findById(id)
  .select("pollPoints +pollRewardIds")
  .readConcern("majority")
  .lean()
  .exec();

const createUsers = async (User, count, tag) => User.create(Array.from({ length: count }, (_, index) => ({
  name: `${tag} Voter ${index + 1}`,
  email: `${tag}-${index}-${randomUUID()}@example.invalid`,
  password: randomUUID(),
})));

const createPoll = async (Poll, votersA = [], votersB = [], tag = "integration") => Poll.create({
  matchId: new mongoose.Types.ObjectId(),
  question: `${tag} poll question`,
  isActive: true,
  options: [
    { text: "Option A", votes: votersA.length, voters: votersA },
    { text: "Option B", votes: votersB.length, voters: votersB },
  ],
  totalVotes: votersA.length + votersB.length,
});

const resolve = async (pollController, poll, optionId) => {
  const response = responseRecorder();
  await pollController.resolvePoll({
    params: { id: String(poll._id) },
    body: { correctOptionId: String(optionId) },
  }, response);
  return response;
};

const rewardState = async (User, userIds, pollId) => Promise.all(userIds.map(async (userId) => {
  const user = await readUser(User, userId);
  return {
    userId: String(userId),
    exists: Boolean(user),
    points: user?.pollPoints ?? null,
    markerCount: user?.pollRewardIds?.filter((id) => String(id) === String(pollId)).length ?? 0,
  };
}));

test("real MongoDB poll resolution, idempotency, retries, concurrency, and missing voters", async (t) => {
  const run = await openIntegrationRun();
  let cleaned = false;
  let failpointEnabled = false;
  let adminDb = null;
  let failureNamespace = null;

  try {
    run.markWriteAttempted();
    const Poll = require("../../models/Poll");
    const { User } = require("../../models/other");
    const pollController = require("../../controllers/pollController");
    Poll.schema.set("writeConcern", majority);
    User.schema.set("writeConcern", majority);
    await Promise.all([Poll.init(), User.init()]);
    adminDb = run.connection.db.admin();

    const smokeId = new mongoose.Types.ObjectId();
    const smokeResult = await Poll.collection.insertOne(
      { _id: smokeId, matchId: new mongoose.Types.ObjectId(), question: "majority smoke", options: [{ _id: new mongoose.Types.ObjectId(), text: "A" }, { _id: new mongoose.Types.ObjectId(), text: "B" }] },
      { writeConcern: majority },
    );
    assert.equal(smokeResult.acknowledged, true);
    assert.equal(String((await Poll.collection.findOne({ _id: smokeId }, { readConcern: { level: "majority" } }))._id), String(smokeId));
    await Poll.deleteOne({ _id: smokeId }, { writeConcern: majority });
    t.diagnostic(`fresh harness database=${run.databaseName}; approved replica membership was validated by the harness; majority insert/read-back passed before poll scenarios`);

    const indexes = {
      polls: await Poll.collection.indexes(),
      users: await User.collection.indexes(),
    };
    t.diagnostic(`indexes: Poll=${JSON.stringify(indexes.polls.map(({ name, key, unique }) => ({ name, key, unique: Boolean(unique) })))}, User=${JSON.stringify(indexes.users.map(({ name, key, unique }) => ({ name, key, unique: Boolean(unique) })))}`);

    // A: successful resolution and B: idempotent replay of the terminal option.
    const usersA = await createUsers(User, 3, "success");
    const pollA = await createPoll(Poll, [usersA[0]._id, usersA[1]._id], [usersA[2]._id], "success");
    const beforeA = await countDocs(Poll, User);
    const resolvedA = await resolve(pollController, pollA, pollA.options[0]._id);
    assert.equal(resolvedA.statusCode, 200, JSON.stringify(resolvedA.body));
    assert.equal(resolvedA.body.rewardCompletion.status, "completed");
    assert.equal(resolvedA.body.rewardCompletion.rewardedUserCount, 2);
    const persistedA = await readPoll(Poll, pollA._id);
    assert.equal(persistedA.isResolved, true);
    assert.equal(persistedA.isActive, false);
    assert.equal(persistedA.rewardStatus, "completed");
    assert.equal(String(persistedA.correctOptionId), String(pollA.options[0]._id));
    assert.ok(persistedA.rewardsAppliedAt instanceof Date);
    const rewardsA = await rewardState(User, usersA.map((user) => user._id), pollA._id);
    assert.deepEqual(rewardsA.map(({ points, markerCount }) => ({ points, markerCount })), [
      { points: 10, markerCount: 1 },
      { points: 10, markerCount: 1 },
      { points: 0, markerCount: 0 },
    ]);
    t.diagnostic(`A success: counts ${JSON.stringify(beforeA)} -> ${JSON.stringify(await countDocs(Poll, User))}; HTTP ${resolvedA.statusCode}; poll=${persistedA.rewardStatus}/${persistedA.isResolved}, selected option persisted; user points/markers=${JSON.stringify(rewardsA)}`);

    const retryA = await resolve(pollController, pollA, pollA.options[0]._id);
    assert.equal(retryA.statusCode, 200, JSON.stringify(retryA.body));
    assert.equal(retryA.body.rewardCompletion.status, "completed");
    assert.deepEqual(await rewardState(User, usersA.map((user) => user._id), pollA._id), rewardsA,
      "same-option retry must not increment points or append another marker");
    assert.equal((await readPoll(Poll, pollA._id)).rewardStatus, "completed");
    t.diagnostic("B same-option replay: HTTP 200; persisted points and one-marker-per-eligible-user state remained unchanged");

    // C: skip the first User update, then fail later User updates only in this generated database.
    const usersC = await createUsers(User, 3, "partial");
    const pollC = await createPoll(Poll, usersC.map((user) => user._id), [], "partial");
    const namespaceReply = await adminDb.command({ hello: 1 });
    assert.equal(namespaceReply.isWritablePrimary, true);
    failureNamespace = `${run.databaseName}.${User.collection.collectionName}`;
    await adminDb.command({
      configureFailPoint: "failCommand",
      mode: { skip: 1 },
      data: {
        failCommands: ["update"],
        namespace: failureNamespace,
        errorCode: 2,
      },
    });
    failpointEnabled = true;
    const partialFailure = await resolve(pollController, pollC, pollC.options[0]._id);
    assert.equal(partialFailure.statusCode, 202, JSON.stringify(partialFailure.body));
    assert.equal(partialFailure.body.rewardCompletion.status, "pending");
    const pendingC = await readPoll(Poll, pollC._id);
    assert.equal(pendingC.isResolved, false);
    assert.equal(pendingC.rewardStatus, "pending");
    assert.equal(String(pendingC.correctOptionId), String(pollC.options[0]._id));
    const partialRewards = await rewardState(User, usersC.map((user) => user._id), pollC._id);
    assert.deepEqual(partialRewards.map(({ points, markerCount }) => ({ points, markerCount })), [
      { points: 10, markerCount: 1 },
      { points: 0, markerCount: 0 },
      { points: 0, markerCount: 0 },
    ], "first voter reward must persist before the later voter update is failed");
    t.diagnostic(`C injected MongoDB update failure scoped to ${failureNamespace}: HTTP ${partialFailure.statusCode}; poll pending with reserved option; partial persisted rewards=${JSON.stringify(partialRewards)}`);

    await adminDb.command({ configureFailPoint: "failCommand", mode: "off" });
    failpointEnabled = false;
    const retryC = await resolve(pollController, pollC, pollC.options[0]._id);
    assert.equal(retryC.statusCode, 200, JSON.stringify(retryC.body));
    assert.equal(retryC.body.rewardCompletion.status, "completed");
    const finalC = await readPoll(Poll, pollC._id);
    const recoveredRewards = await rewardState(User, usersC.map((user) => user._id), pollC._id);
    assert.equal(finalC.isResolved, true);
    assert.equal(finalC.rewardStatus, "completed");
    assert.equal(finalC.rewardedUserCount, 3);
    assert.deepEqual(recoveredRewards.map(({ points, markerCount }) => ({ points, markerCount })), [
      { points: 10, markerCount: 1 },
      { points: 10, markerCount: 1 },
      { points: 10, markerCount: 1 },
    ]);
    t.diagnostic(`C retry after failpoint removal: HTTP ${retryC.statusCode}; poll completed; persisted rewards=${JSON.stringify(recoveredRewards)}; first delivery was not duplicated`);

    // D1: overlapping same-option requests exercise controller conditionals on real MongoDB.
    const usersD1 = await createUsers(User, 2, "concurrent-same");
    const pollD1 = await createPoll(Poll, usersD1.map((user) => user._id), [], "concurrent same option");
    const sameResponses = await Promise.all([
      resolve(pollController, pollD1, pollD1.options[0]._id),
      resolve(pollController, pollD1, pollD1.options[0]._id),
    ]);
    assert.deepEqual(sameResponses.map((response) => response.statusCode).sort(), [200, 200]);
    const samePollState = await readPoll(Poll, pollD1._id);
    const sameRewards = await rewardState(User, usersD1.map((user) => user._id), pollD1._id);
    assert.equal(samePollState.rewardStatus, "completed");
    assert.deepEqual(sameRewards.map(({ points, markerCount }) => ({ points, markerCount })), [
      { points: 10, markerCount: 1 }, { points: 10, markerCount: 1 },
    ]);
    t.diagnostic(`D1 same-process overlapping same-option resolution: HTTP=${sameResponses.map((response) => response.statusCode).join(",")}; persisted poll=${samePollState.rewardStatus}; points/markers=${JSON.stringify(sameRewards)}`);

    // D2: two different outcomes race for the same conditional poll reservation.
    const usersD2 = await createUsers(User, 2, "concurrent-different");
    const pollD2 = await createPoll(Poll, [usersD2[0]._id], [usersD2[1]._id], "concurrent different options");
    const differentResponses = await Promise.all([
      resolve(pollController, pollD2, pollD2.options[0]._id),
      resolve(pollController, pollD2, pollD2.options[1]._id),
    ]);
    assert.deepEqual(differentResponses.map((response) => response.statusCode).sort(), [200, 409]);
    const winnerResponse = differentResponses.find((response) => response.statusCode === 200);
    const loserResponse = differentResponses.find((response) => response.statusCode === 409);
    const differentPollState = await readPoll(Poll, pollD2._id);
    const differentRewards = await rewardState(User, usersD2.map((user) => user._id), pollD2._id);
    assert.equal(differentPollState.rewardStatus, "completed");
    assert.equal(String(differentPollState.correctOptionId), String(winnerResponse.body.correctOptionId));
    assert.equal(loserResponse.body.code, "POLL_RESOLUTION_CONFLICT");
    const winnerIndex = String(differentPollState.correctOptionId) === String(pollD2.options[0]._id) ? 0 : 1;
    assert.deepEqual(differentRewards.map(({ points, markerCount }) => ({ points, markerCount })), winnerIndex === 0
      ? [{ points: 10, markerCount: 1 }, { points: 0, markerCount: 0 }]
      : [{ points: 0, markerCount: 0 }, { points: 10, markerCount: 1 }]);
    t.diagnostic(`D2 same-process conflicting-option race: HTTP=${differentResponses.map((response) => response.statusCode).join(",")}; reserved option=${differentPollState.correctOptionId}; loser code=${loserResponse.body.code}; rewards=${JSON.stringify(differentRewards)}`);

    // E: a deleted voter is not silently skipped; prior rewards stay idempotent and the poll remains pending.
    const usersE = await createUsers(User, 2, "missing-user");
    const missingUserId = usersE[1]._id;
    const pollE = await createPoll(Poll, usersE.map((user) => user._id), [], "missing voter");
    const removed = await User.deleteOne({ _id: missingUserId }, { writeConcern: majority });
    assert.equal(removed.deletedCount, 1);
    const missingResponse = await resolve(pollController, pollE, pollE.options[0]._id);
    assert.equal(missingResponse.statusCode, 202);
    assert.equal(missingResponse.body.rewardCompletion.status, "pending");
    const missingPoll = await readPoll(Poll, pollE._id);
    const existingUser = await readUser(User, usersE[0]._id);
    assert.equal(missingPoll.isResolved, false);
    assert.equal(missingPoll.rewardStatus, "pending");
    assert.equal(existingUser.pollPoints, 10);
    assert.equal(existingUser.pollRewardIds.filter((id) => String(id) === String(pollE._id)).length, 1);
    assert.equal(await User.findById(missingUserId).readConcern("majority").lean(), null);
    const repeatedMissing = await resolve(pollController, pollE, pollE.options[0]._id);
    assert.equal(repeatedMissing.statusCode, 202);
    assert.equal((await readUser(User, usersE[0]._id)).pollPoints, 10);
    assert.equal((await readPoll(Poll, pollE._id)).rewardStatus, "pending");
    t.diagnostic(`E deleted voter: HTTP ${missingResponse.statusCode}, retry HTTP ${repeatedMissing.statusCode}; existing voter remains at 10 points/one marker; missing User remains absent and poll remains pending with no skip/reconciliation path`);
  } finally {
    if (failpointEnabled && adminDb) {
      await adminDb.command({ configureFailPoint: "failCommand", mode: "off" }).catch(() => {});
    }
    cleaned = await run.cleanup();
    t.diagnostic(`cleanup dropped only this harness-owned database and verified absence: ${cleaned}`);
  }

  assert.equal(cleaned, true, "the current run's generated database must be absent after cleanup");
});
