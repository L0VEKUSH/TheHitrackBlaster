// server/controllers/pollController.js
const Poll = require("../models/Poll");
const { User } = require("../models/other");
const mongoose = require("mongoose");
const { pick, validationStatus } = require("../utils/input");
const { sendInternalError } = require("../utils/controllerError");

// Simple in-memory cache to handle high concurrent user load without crashing the DB
const pollCache = new Map();
const CACHE_TTL_MS = 5000; // 5 seconds TTL

const leaderboardCache = { data: null, timestamp: 0 };
const LEADERBOARD_TTL_MS = 30000; // 30 seconds TTL for leaderboard

const getPollCacheKey = (matchId, all = false) => `${matchId}:${all}`;
const clearPollCache = (matchId) => {
  pollCache.delete(getPollCacheKey(String(matchId), false));
  pollCache.delete(getPollCacheKey(String(matchId), true));
};
const clearLeaderboardCache = () => {
  leaderboardCache.data = null;
  leaderboardCache.timestamp = 0;
};
const serializePublicPoll = (poll) => {
  const data = typeof poll?.toObject === "function" ? poll.toObject() : poll;
  const {
    rewardStatus,
    rewardedUserCount,
    rewardsAppliedAt,
    ...publicPoll
  } = data;
  return {
    ...publicPoll,
    options: (publicPoll.options || []).map(({ voters, ...option }) => option),
  };
};
const cachePolls = (key, polls, now) => {
  for (const [cacheKey, cached] of pollCache) {
    if (now - cached.timestamp >= CACHE_TTL_MS) pollCache.delete(cacheKey);
  }
  if (pollCache.size >= 1000) pollCache.delete(pollCache.keys().next().value);
  pollCache.set(key, { polls, timestamp: now });
};

const RESOLUTION_SELECT = "+rewardStatus +rewardedUserCount +rewardsAppliedAt";
const majorityRead = (query) => {
  if (typeof query?.readConcern === "function") query = query.readConcern("majority");
  return query;
};
const loadPollForResolution = async (pollId) => {
  let query = Poll.findById(pollId);
  if (typeof query?.select === "function") query = query.select(RESOLUTION_SELECT);
  query = majorityRead(query);
  if (typeof query?.lean === "function") query = query.lean();
  return query;
};
const hasPollRewardMarker = async (userId, pollId) => {
  let query = User.findOne({ _id: userId, pollRewardIds: pollId });
  if (typeof query?.select === "function") query = query.select("_id");
  query = majorityRead(query);
  if (typeof query?.lean === "function") query = query.lean();
  return Boolean(await query);
};
const applyPollRewardOnce = async (userId, pollId) => {
  let writeError;
  try {
    const result = await User.updateOne(
      { _id: userId, pollRewardIds: { $ne: pollId } },
      { $inc: { pollPoints: 10 }, $addToSet: { pollRewardIds: pollId } },
      { writeConcern: { w: "majority" } },
    );
    if (result?.acknowledged === true && (result.modifiedCount || result.nModified || 0) === 1) return;
  } catch (error) {
    writeError = error;
  }

  // The increment and idempotency marker are one atomic User-document write.
  // A majority read resolves a lost acknowledgement without risking a second increment.
  if (await hasPollRewardMarker(userId, pollId)) return;
  throw writeError || new Error("Poll reward write was not acknowledged or already applied");
};

const pendingResolutionResponse = (res, pollId, correctOptionId, message, reason = "reward-write-pending", poll = null) => {
  if (poll?.matchId) clearPollCache(poll.matchId);
  clearLeaderboardCache();
  return res.status(202).json({
    success: false,
    code: "POLL_REWARD_PENDING",
    pollId: String(pollId),
    correctOptionId: String(correctOptionId),
    rewardCompletion: { status: "pending", reason },
    message,
  });
};

const completedResolutionResponse = (res, poll, correctOptionId, rewardedUserCount) => {
  clearPollCache(poll.matchId);
  clearLeaderboardCache();
  return res.json({
    success: true,
    message: "Poll resolved and rewards applied",
    data: serializePublicPoll(poll),
    rewardCompletion: {
      status: "completed",
      rewardedUserCount: Number.isInteger(rewardedUserCount) ? rewardedUserCount : poll.rewardedUserCount || 0,
      completedAt: poll.rewardsAppliedAt || null,
    },
    correctOptionId: String(correctOptionId),
  });
};

exports.getMatchPolls = async (req, res) => {
  try {
    const matchId = req.params.matchId;
    const all = req.query.all === "true";
    const cacheKey = getPollCacheKey(matchId, all);
    const now = Date.now();

    if (pollCache.has(cacheKey)) {
      const cached = pollCache.get(cacheKey);
      if (now - cached.timestamp < CACHE_TTL_MS) {
        return res.json({ success: true, data: cached.polls });
      }
    }

    const query = { matchId };
    if (!all) {
      query.isActive = true;
    }

    const polls = await Poll.find(query).sort({ createdAt: -1 }).limit(100).lean();
    const publicPolls = polls.map(serializePublicPoll);
    cachePolls(cacheKey, publicPolls, now);

    res.json({ success: true, data: publicPolls });
  } catch (err) {
    sendInternalError(res, "Load match polls", err);
  }
};

exports.createPoll = async (req, res) => {
  try {
    const data = pick(req.body, ["matchId", "question", "options", "isActive", "type", "overNumber"]);
    if (!Array.isArray(data.options) || data.options.length < 2 || data.options.length > 10) {
      return res.status(400).json({ success: false, message: "A poll requires 2 to 10 options" });
    }
    data.options = data.options.map((option) => ({ text: String(option?.text || "").trim() }));
    const poll = await Poll.create(data);
    clearPollCache(poll.matchId);
    res.status(201).json({ success: true, data: poll });
  } catch (err) {
    if (validationStatus(err) === 400) {
      return res.status(400).json({ success: false, message: "Invalid poll data" });
    }
    sendInternalError(res, "Create poll", err);
  }
};

exports.votePoll = async (req, res) => {
  try {
    const { pollId, optionId } = req.body;
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Sign in to vote in polls" });
    }

    if (!mongoose.Types.ObjectId.isValid(pollId) || !mongoose.Types.ObjectId.isValid(optionId)) {
      return res.status(400).json({ success: false, message: "Invalid poll or option ID" });
    }

    const updateQuery = { 
      $inc: { "options.$.votes": 1, totalVotes: 1 } 
    };

    updateQuery.$addToSet = { "options.$.voters": userId };

    const filter = { _id: pollId, "options._id": optionId, isActive: true, isResolved: false };
    filter["options.voters"] = { $ne: userId };
    const poll = await Poll.findOneAndUpdate(
      filter,
      updateQuery,
      { new: true, runValidators: true }
    );
    
    if (!poll) {
      return res.status(409).json({
        success: false,
        message: "Vote already recorded, poll closed, or option invalid",
      });
    }
    
    clearPollCache(poll.matchId);
    res.json({ success: true, data: serializePublicPoll(poll) });
  } catch (err) {
    if (err.name === "CastError" || err.name === "ValidationError") {
      return res.status(400).json({ success: false, message: "Invalid poll vote" });
    }
    sendInternalError(res, "Record poll vote", err);
  }
};

exports.resolvePoll = async (req, res) => {
  const { id: pollId } = req.params;
  const { correctOptionId } = req.body;

  if (!mongoose.Types.ObjectId.isValid(pollId) || !mongoose.Types.ObjectId.isValid(correctOptionId)) {
    return res.status(400).json({ success: false, message: "Invalid poll or option ID" });
  }

  let poll = null;
  let reservationError = null;
  try {
    let reservationQuery = Poll.findOneAndUpdate(
      {
        _id: pollId,
        isResolved: false,
        "options._id": correctOptionId,
        $or: [
          { rewardStatus: "unresolved" },
          { rewardStatus: { $exists: false } },
        ],
      },
      {
        $set: {
          rewardStatus: "pending",
          correctOptionId,
          isActive: false,
        },
      },
      { new: true, runValidators: true, writeConcern: { w: "majority" } },
    );
    if (typeof reservationQuery?.select === "function") reservationQuery = reservationQuery.select(RESOLUTION_SELECT);
    reservationQuery = majorityRead(reservationQuery);
    if (typeof reservationQuery?.lean === "function") reservationQuery = reservationQuery.lean();
    poll = await reservationQuery;
  } catch (error) {
    reservationError = error;
  }

  if (!poll) {
    try {
      poll = await loadPollForResolution(pollId);
    } catch (error) {
      return pendingResolutionResponse(
        res,
        pollId,
        correctOptionId,
        "The poll resolution state could not be confirmed. Retry this same option to resume safely.",
        "resolution-state-unconfirmed",
      );
    }
    if (!poll) {
      if (reservationError) {
        return pendingResolutionResponse(
          res,
          pollId,
          correctOptionId,
          "The resolution write acknowledgement is uncertain. Retry this same option before choosing another result.",
          "resolution-write-unconfirmed",
        );
      }
      return res.status(404).json({ success: false, message: "Poll not found" });
    }

    const sameOption = String(poll.correctOptionId || "") === String(correctOptionId);
    if (poll.rewardStatus === "completed" && poll.isResolved && sameOption) {
      return completedResolutionResponse(res, poll, correctOptionId);
    }
    if (poll.isResolved && !poll.rewardStatus) {
      return pendingResolutionResponse(
        res,
        pollId,
        correctOptionId,
        "This older resolved poll has no verifiable reward record. Do not replay rewards; reconcile it manually.",
        "legacy-reward-status-unknown",
        poll,
      );
    }
    if (poll.rewardStatus === "pending") {
      if (!sameOption) {
        return res.status(409).json({
          success: false,
          code: "POLL_RESOLUTION_CONFLICT",
          message: "A different option is already being resolved. Retry only the recorded option.",
        });
      }
    } else if (reservationError) {
      return pendingResolutionResponse(
        res,
        pollId,
        correctOptionId,
        "The resolution write could not be confirmed. Retry this same option to continue safely.",
        "resolution-write-unconfirmed",
        poll,
      );
    } else {
      return res.status(409).json({
        success: false,
        message: "The poll is already resolved or the selected option is invalid",
      });
    }
  }

  if (poll.rewardStatus === "completed" && poll.isResolved) {
    if (String(poll.correctOptionId || "") !== String(correctOptionId)) {
      return res.status(409).json({ success: false, code: "POLL_RESOLUTION_CONFLICT", message: "Poll is already resolved with a different option" });
    }
    return completedResolutionResponse(res, poll, correctOptionId);
  }
  if (poll.rewardStatus !== "pending" || String(poll.correctOptionId || "") !== String(correctOptionId)) {
    return pendingResolutionResponse(
      res,
      pollId,
      correctOptionId,
      "The poll resolution is not in a confirmed retryable state. Reconcile before choosing another option.",
      "resolution-state-unconfirmed",
      poll,
    );
  }

  clearPollCache(poll.matchId);
  clearLeaderboardCache();
  const correctOption = (poll.options || []).find((option) => String(option._id) === String(correctOptionId));
  if (!correctOption) {
    return res.status(409).json({ success: false, message: "The selected option is not part of this poll" });
  }
  const voterIds = [...new Set((correctOption.voters || []).map((voterId) => String(voterId)))];
  try {
    for (const voterId of voterIds) {
      if (!mongoose.Types.ObjectId.isValid(voterId)) throw new Error("Poll voter identity is invalid");
      await applyPollRewardOnce(voterId, pollId);
    }
  } catch (error) {
    clearPollCache(poll.matchId);
    clearLeaderboardCache();
    console.error("Poll reward completion remains pending", {
      pollId: String(pollId),
      code: error?.code || error?.name || "unknown",
    });
    return pendingResolutionResponse(
      res,
      pollId,
      correctOptionId,
      "The poll result is saved, but reward completion is still pending. Retry this same option to resume without duplicate points.",
      "reward-write-pending",
      poll,
    );
  }

  let completionWrite = null;
  let completionError = null;
  try {
    completionWrite = await Poll.updateOne(
      {
        _id: pollId,
        isResolved: false,
        rewardStatus: "pending",
        correctOptionId,
      },
      {
        $set: {
          isResolved: true,
          isActive: false,
          rewardStatus: "completed",
          rewardedUserCount: voterIds.length,
          rewardsAppliedAt: new Date(),
        },
      },
      { runValidators: true, writeConcern: { w: "majority" } },
    );
  } catch (error) {
    completionError = error;
  }

  let completedPoll = null;
  try {
    completedPoll = await loadPollForResolution(pollId);
  } catch (error) {
    completionError = completionError || error;
  }
  const acknowledgedCompletion = completionWrite?.acknowledged === true &&
    (completionWrite.matchedCount || completionWrite.n || 0) === 1;
  if (completedPoll?.rewardStatus === "completed" && completedPoll.isResolved &&
      String(completedPoll.correctOptionId || "") === String(correctOptionId)) {
    return completedResolutionResponse(res, completedPoll, correctOptionId, voterIds.length);
  }
  if (!acknowledgedCompletion || completionError || !completedPoll) {
    return pendingResolutionResponse(
      res,
      pollId,
      correctOptionId,
      "All user reward writes were confirmed, but the poll completion record is pending. Retry this same option to finish safely.",
      "completion-write-pending",
      poll,
    );
  }

  return pendingResolutionResponse(
    res,
    pollId,
    correctOptionId,
    "The poll completion record did not reach its completed state. Retry this same option to verify and finish.",
    "completion-state-unconfirmed",
    poll,
  );
};

exports.getPollLeaderboard = async (req, res) => {
  try {
    const now = Date.now();
    if (leaderboardCache.data && (now - leaderboardCache.timestamp < LEADERBOARD_TTL_MS)) {
      return res.json({ success: true, data: leaderboardCache.data });
    }

    const users = await User.find({ pollPoints: { $gt: 0 } })
      .sort({ pollPoints: -1 })
      .limit(50)
      .select("name avatar favoriteTeam pollPoints")
      .lean();
      
    leaderboardCache.data = users;
    leaderboardCache.timestamp = now;

    res.json({ success: true, data: users });
  } catch (err) {
    sendInternalError(res, "Load poll leaderboard", err);
  }
};
