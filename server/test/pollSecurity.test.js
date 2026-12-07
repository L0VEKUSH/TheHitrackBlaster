const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Poll = require("../models/Poll");
const { User } = require("../models/other");
const pollRoutes = require("../routes/pollRoutes");
const { protectUser } = require("../middleware/auth");
const pollController = require("../controllers/pollController");

const makeResponse = () => ({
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

const makePollResolutionHarness = ({ voters = [], otherVoters = [], users = [] } = {}) => {
  const state = {
    poll: {
      _id: new mongoose.Types.ObjectId(),
      matchId: new mongoose.Types.ObjectId(),
      isActive: true,
      isResolved: false,
      rewardStatus: "unresolved",
      rewardedUserCount: 0,
      options: [
        { _id: new mongoose.Types.ObjectId(), text: "Correct", voters: voters.map((id) => new mongoose.Types.ObjectId(id)) },
        { _id: new mongoose.Types.ObjectId(), text: "Other", voters: otherVoters.map((id) => new mongoose.Types.ObjectId(id)) },
      ],
    },
    users: new Map(users.map((id) => [String(id), { pollPoints: 0, rewardedPolls: new Set() }])),
    failBeforeRewardFor: null,
    failedBeforeReward: false,
    failAfterRewardFor: null,
    failedAfterReward: false,
    failFinalizationCount: 0,
  };

  const snapshot = () => ({
    ...state.poll,
    options: state.poll.options.map((option) => ({ ...option, voters: [...option.voters] })),
  });
  const queryResult = (value) => ({
    select() { return this; },
    readConcern() { return this; },
    lean: async () => value,
  });
  const originals = {
    pollFindOneAndUpdate: Poll.findOneAndUpdate,
    pollFindById: Poll.findById,
    pollUpdateOne: Poll.updateOne,
    pollExists: Poll.exists,
    userUpdateOne: User.updateOne,
    userFindOne: User.findOne,
  };

  Poll.findOneAndUpdate = (filter, update) => {
    const optionExists = state.poll.options.some((option) => String(option._id) === String(filter["options._id"]));
    const statusCanStart = state.poll.rewardStatus === "unresolved" || state.poll.rewardStatus == null;
    if (!state.poll.isResolved && optionExists && statusCanStart) {
      Object.assign(state.poll, update.$set);
      return queryResult(snapshot());
    }
    return queryResult(null);
  };
  Poll.findById = () => queryResult(snapshot());
  Poll.updateOne = async (filter, update) => {
    if (state.failFinalizationCount > 0) {
      state.failFinalizationCount -= 1;
      throw new Error("simulated poll completion write failure");
    }
    const matches = state.poll._id.toString() === String(filter._id) && !state.poll.isResolved &&
      state.poll.rewardStatus === filter.rewardStatus &&
      String(state.poll.correctOptionId) === String(filter.correctOptionId);
    if (!matches) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
    Object.assign(state.poll, update.$set);
    return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
  };
  Poll.exists = async () => ({ _id: state.poll._id });
  User.updateOne = async (filter) => {
    const user = state.users.get(String(filter._id));
    if (!user) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
    const pollId = String(filter.pollRewardIds.$ne);
    if (user.rewardedPolls.has(pollId)) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
    if (String(filter._id) === String(state.failBeforeRewardFor) && !state.failedBeforeReward) {
      state.failedBeforeReward = true;
      throw new Error("simulated reward write failure");
    }
    user.pollPoints += 10;
    user.rewardedPolls.add(pollId);
    if (String(filter._id) === String(state.failAfterRewardFor) && !state.failedAfterReward) {
      state.failedAfterReward = true;
      throw new Error("simulated lost reward acknowledgement");
    }
    return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
  };
  User.findOne = (filter) => {
    const user = state.users.get(String(filter._id));
    const pollId = String(filter.pollRewardIds);
    return queryResult(user?.rewardedPolls.has(pollId) ? { _id: filter._id } : null);
  };

  return {
    state,
    resolve: async (optionId = state.poll.options[0]._id) => {
      const response = makeResponse();
      await pollController.resolvePoll({ params: { id: String(state.poll._id) }, body: { correctOptionId: String(optionId) } }, response);
      return response;
    },
    restore() {
      Poll.findOneAndUpdate = originals.pollFindOneAndUpdate;
      Poll.findById = originals.pollFindById;
      Poll.updateOne = originals.pollUpdateOne;
      Poll.exists = originals.pollExists;
      User.updateOne = originals.userUpdateOne;
      User.findOne = originals.userFindOne;
    },
  };
};

test("poll voting route requires authenticated users", () => {
  const route = pollRoutes.stack.find((layer) => layer.route?.path === "/vote");
  assert.ok(route);
  assert.equal(route.route.stack[0].handle, protectUser);
});

test("poll listings omit voter identifiers", async () => {
  const previousFind = Poll.find;
  const voterId = new mongoose.Types.ObjectId();
  const poll = {
    _id: new mongoose.Types.ObjectId(),
    options: [{ _id: new mongoose.Types.ObjectId(), text: "A", votes: 1, voters: [voterId] }],
    totalVotes: 1,
  };
  Poll.find = () => ({
    sort() { return this; },
    limit() { return this; },
    lean: async () => [poll],
  });

  try {
    const response = makeResponse();
    await pollController.getMatchPolls({
      params: { matchId: new mongoose.Types.ObjectId().toString() },
      query: {},
    }, response);

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.data[0].options[0].voters, undefined);
    assert.equal(response.body.data[0].options[0].votes, 1);
  } finally {
    Poll.find = previousFind;
  }
});

test("poll vote rejects missing user identity before database update", async () => {
  const previousUpdate = Poll.findOneAndUpdate;
  Poll.findOneAndUpdate = async () => {
    throw new Error("Vote update must not run for anonymous requests");
  };

  try {
    const response = makeResponse();
    await pollController.votePoll({ body: {} }, response);
    assert.equal(response.statusCode, 401);
    assert.equal(response.body.message, "Sign in to vote in polls");
  } finally {
    Poll.findOneAndUpdate = previousUpdate;
  }
});

test("poll votes are bound to the authenticated user and response omits voter identifiers", async () => {
  const previousUpdate = Poll.findOneAndUpdate;
  const userId = new mongoose.Types.ObjectId();
  const pollId = new mongoose.Types.ObjectId();
  const optionId = new mongoose.Types.ObjectId();
  let capturedFilter;
  let capturedUpdate;
  Poll.findOneAndUpdate = async (filter, update) => {
    capturedFilter = filter;
    capturedUpdate = update;
    return {
      matchId: "poll-security-test",
      options: [{ _id: optionId, text: "A", votes: 1, voters: [userId] }],
      totalVotes: 1,
    };
  };

  try {
    const response = makeResponse();
    await pollController.votePoll({
      body: { pollId: pollId.toString(), optionId: optionId.toString() },
      user: { _id: userId },
    }, response);

    assert.equal(capturedFilter["options.voters"].$ne, userId);
    assert.equal(capturedUpdate.$addToSet["options.$.voters"], userId);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.data.options[0].voters, undefined);
  } finally {
    Poll.findOneAndUpdate = previousUpdate;
  }
});

test("poll resolution applies rewards once and records verifiable completion", async () => {
  const voterA = new mongoose.Types.ObjectId();
  const voterB = new mongoose.Types.ObjectId();
  const wrongVoter = new mongoose.Types.ObjectId();
  const harness = makePollResolutionHarness({
    voters: [voterA, voterB],
    otherVoters: [wrongVoter],
    users: [voterA, voterB, wrongVoter],
  });
  try {
    const response = await harness.resolve();
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.rewardCompletion.status, "completed");
    assert.equal(response.body.rewardCompletion.rewardedUserCount, 2);
    assert.equal(harness.state.poll.isResolved, true);
    assert.equal(harness.state.poll.rewardStatus, "completed");
    assert.equal(harness.state.users.get(String(voterA)).pollPoints, 10);
    assert.equal(harness.state.users.get(String(voterB)).pollPoints, 10);
    assert.equal(harness.state.users.get(String(wrongVoter)).pollPoints, 0);
  } finally {
    harness.restore();
  }
});

test("a reward write failure leaves the poll pending and a retry completes without duplication", async () => {
  const voterA = new mongoose.Types.ObjectId();
  const voterB = new mongoose.Types.ObjectId();
  const harness = makePollResolutionHarness({ voters: [voterA, voterB], users: [voterA, voterB] });
  harness.state.failBeforeRewardFor = voterB;
  try {
    const failed = await harness.resolve();
    assert.equal(failed.statusCode, 202);
    assert.equal(failed.body.rewardCompletion.status, "pending");
    assert.equal(harness.state.poll.isResolved, false);
    assert.equal(harness.state.poll.rewardStatus, "pending");
    assert.equal(harness.state.users.get(String(voterA)).pollPoints, 10);
    assert.equal(harness.state.users.get(String(voterB)).pollPoints, 0);

    const retried = await harness.resolve();
    assert.equal(retried.statusCode, 200);
    assert.equal(harness.state.poll.isResolved, true);
    assert.equal(harness.state.users.get(String(voterA)).pollPoints, 10);
    assert.equal(harness.state.users.get(String(voterB)).pollPoints, 10);
  } finally {
    harness.restore();
  }
});

test("a lost reward acknowledgement is verified by its atomic per-user marker", async () => {
  const voter = new mongoose.Types.ObjectId();
  const harness = makePollResolutionHarness({ voters: [voter], users: [voter] });
  harness.state.failAfterRewardFor = voter;
  try {
    const response = await harness.resolve();
    assert.equal(response.statusCode, 200);
    assert.equal(harness.state.users.get(String(voter)).pollPoints, 10);
    assert.equal(harness.state.poll.rewardStatus, "completed");
  } finally {
    harness.restore();
  }
});

test("a completion-write interruption is recoverable after all user markers are stored", async () => {
  const voterA = new mongoose.Types.ObjectId();
  const voterB = new mongoose.Types.ObjectId();
  const harness = makePollResolutionHarness({ voters: [voterA, voterB], users: [voterA, voterB] });
  harness.state.failFinalizationCount = 1;
  try {
    const interrupted = await harness.resolve();
    assert.equal(interrupted.statusCode, 202);
    assert.equal(harness.state.poll.isResolved, false);
    assert.equal(harness.state.users.get(String(voterA)).pollPoints, 10);
    assert.equal(harness.state.users.get(String(voterB)).pollPoints, 10);

    const recovered = await harness.resolve();
    assert.equal(recovered.statusCode, 200);
    assert.equal(recovered.body.rewardCompletion.status, "completed");
    assert.equal(harness.state.users.get(String(voterA)).pollPoints, 10);
    assert.equal(harness.state.users.get(String(voterB)).pollPoints, 10);
  } finally {
    harness.restore();
  }
});

test("repeated and concurrent same-option resolution requests converge without duplicate rewards", async () => {
  const voterA = new mongoose.Types.ObjectId();
  const voterB = new mongoose.Types.ObjectId();
  const harness = makePollResolutionHarness({ voters: [voterA, voterB], users: [voterA, voterB] });
  try {
    const responses = await Promise.all([harness.resolve(), harness.resolve()]);
    assert.deepEqual(responses.map((response) => response.statusCode), [200, 200]);
    assert.equal(harness.state.users.get(String(voterA)).pollPoints, 10);
    assert.equal(harness.state.users.get(String(voterB)).pollPoints, 10);
    const repeated = await harness.resolve();
    assert.equal(repeated.statusCode, 200);
    assert.equal(harness.state.users.get(String(voterA)).pollPoints, 10);
    assert.equal(harness.state.users.get(String(voterB)).pollPoints, 10);
  } finally {
    harness.restore();
  }
});

test("a concurrent different-option resolution cannot replace the reserved result", async () => {
  const voterA = new mongoose.Types.ObjectId();
  const voterB = new mongoose.Types.ObjectId();
  const harness = makePollResolutionHarness({ voters: [voterA], otherVoters: [voterB], users: [voterA, voterB] });
  try {
    const first = await harness.resolve(harness.state.poll.options[0]._id);
    assert.equal(first.statusCode, 200);
    const conflict = await harness.resolve(harness.state.poll.options[1]._id);
    assert.equal(conflict.statusCode, 409);
    assert.equal(harness.state.users.get(String(voterA)).pollPoints, 10);
    assert.equal(harness.state.users.get(String(voterB)).pollPoints, 0);
  } finally {
    harness.restore();
  }
});
