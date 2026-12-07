// server/controllers/teamController.js
const { Team } = require("../models/other");
const Match = require("../models/Match");
const { escapeRegExp, pick, validationStatus } = require("../utils/input");
const { sendInternalError } = require("../utils/controllerError");
const { classifyMatchResult } = require("../utils/matchResultClassification");

const WRITABLE_FIELDS = [
  "name", "shortName", "flag", "logo", "teamType", "coach", "captain",
  "homeGround", "founded", "description", "players", "rankings", "otherSportRankings",
];

const getTeamRankings = async ({ format = "T20I", limit = 20 }) => {
  const query = { status: "completed" };
  if (format) query.format = format.toUpperCase();
  const matches = await Match.find(query)
    .select("teamA teamB teamAShort teamBShort status phase result resultData.type resultData.method resultData.winnerTeamNameSnapshot resultData.winnerTeamName isSuperOver innings1.battingTeam innings1.runs innings1.isDone innings2.battingTeam innings2.runs innings2.isDone superOverInnings1.battingTeam superOverInnings1.runs superOverInnings1.isDone superOverInnings2.battingTeam superOverInnings2.runs superOverInnings2.isDone")
    .lean();
  const agg = {};

  const ensure = (name) => {
    if (!name) return null;
    if (!agg[name]) agg[name] = { name, matches: 0, wins: 0, ties: 0, noResults: 0, losses: 0, runsFor: 0, runsAgainst: 0, points: 0 };
    return agg[name];
  };

  matches.forEach((match) => {
    const result = classifyMatchResult(match);
    if (!["win", "tie", "no-result"].includes(result.kind)) return;

    const teamA = match.teamA;
    const teamB = match.teamB;
    const a = ensure(teamA);
    const b = ensure(teamB);
    if (!a || !b) return;

    a.matches += 1;
    b.matches += 1;
    if (result.kind === "no-result") {
      a.noResults += 1;
      b.noResults += 1;
      return;
    }

    const runsA = result.scores?.teamA || 0;
    const runsB = result.scores?.teamB || 0;
    a.runsFor += runsA;
    a.runsAgainst += runsB;
    b.runsFor += runsB;
    b.runsAgainst += runsA;

    if (result.kind === "tie") {
      a.ties += 1; b.ties += 1;
      a.points += 1; b.points += 1;
      return;
    }

    const winner = result.winner === teamA ? a : b;
    const loser = winner === a ? b : a;
    winner.wins += 1;
    loser.losses += 1;
    winner.points += 3;
    // Do not infer DLS or super-over margin bonuses from regulation innings.
    if (!result.isDls && !match.isSuperOver && result.scores) {
      const winnerRuns = winner === a ? runsA : runsB;
      const loserRuns = winner === a ? runsB : runsA;
      if (winnerRuns > loserRuns) {
        const diff = winnerRuns - loserRuns;
        if (diff >= 100) winner.points += 2;
        else if (diff >= 50) winner.points += 1;
      }
    }
  });

  const teams = Object.values(agg).map((t) => ({
    ...t,
    netRuns: t.runsFor - t.runsAgainst
  }));

  teams.sort((x, y) => y.points - x.points || y.wins - x.wins || y.netRuns - x.netRuns || y.runsFor - x.runsFor);
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
  const top = teams.slice(0, safeLimit);
  const names = top.map(t => t.name);
  const details = await Team.find({ name: { $in: names } }).lean();
  const map = new Map(details.map(d => [d.name, d]));

  return top.map(t => ({
    ...t,
    _id: map.get(t.name)?._id || null,
    logo: map.get(t.name)?.logo || map.get(t.name)?.flag || ""
  }));
};

exports.getTeamRankings = async (req, res) => {
  try {
    const teams = await getTeamRankings(req.query);
    res.json({ success: true, teams });
  } catch (err) { sendInternalError(res, "Load team rankings", err); }
};

exports._test = { getTeamRankings };

exports.getTeams = async (req, res) => {
  try {
    const { teamType, search } = req.query;
    const query = {};
    if (teamType) query.teamType = teamType;
    if (search) query.name = new RegExp(escapeRegExp(String(search).slice(0, 100)), "i");
    const teams = await Team.find(query).sort({ name: 1 }).limit(250).lean();
    res.json({ success: true, teams });
  } catch (err) { sendInternalError(res, "Load teams", err); }
};

exports.getTeam = async (req, res) => {
  try {
    const team = await Team.findById(req.params.id)
      .populate("players", "name role photo batting.runs bowling.wickets")
      .lean();
    if (!team) return res.status(404).json({ success: false, message: "Team not found" });
    res.json({ success: true, team });
  } catch (err) { sendInternalError(res, "Load team", err); }
};

exports.createTeam = async (req, res) => {
  try {
    const team = await Team.create(pick(req.body, WRITABLE_FIELDS));
    res.status(201).json({ success: true, team });
  } catch (err) {
    const status = validationStatus(err);
    res.status(status).json({ success: false, message: status === 500 ? "Unable to create team" : err.message });
  }
};

exports.updateTeam = async (req, res) => {
  try {
    const team = await Team.findByIdAndUpdate(
      req.params.id,
      pick(req.body, WRITABLE_FIELDS),
      { new: true, runValidators: true, context: "query" },
    );
    if (!team) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true, team });
  } catch (err) {
    const status = validationStatus(err);
    res.status(status).json({ success: false, message: status === 500 ? "Unable to update team" : err.message });
  }
};

exports.deleteTeam = async (req, res) => {
  try {
    const team = await Team.findByIdAndDelete(req.params.id);
    if (!team) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true, message: "Deleted" });
  } catch (err) { sendInternalError(res, "Delete team", err); }
};
