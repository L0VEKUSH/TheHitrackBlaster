import { isEligibleTournamentLeaderboardMatch } from "./tournamentLeaderboardEligibility.js";
import { tournamentLeaderboardPlayer } from "./tournamentLeaderboardPlayerIdentity.js";

function computeTournamentLeaders(matches) {
  const bat  = {};
  const bowl = {};

  const normalizeName = (value) => {
    const name = String(value || "").trim();
    return name === "" ? null : name;
  };

  const getBowlingTeam = (match, battingTeam) => {
    if (!match || !battingTeam) return null;
    if (match.teamA && match.teamB) {
      return match.teamA === battingTeam ? match.teamB : match.teamA;
    }
    return null;
  };

  const finishBatEntry = (entry) => {
    const strikeRate = entry.balls > 0 ? (entry.runs / entry.balls) * 100 : 0;
    const { outsKnown, ...publicEntry } = entry;
    const average = outsKnown ? (entry.outs > 0 ? (entry.runs / entry.outs) : entry.runs) : null;
    return {
      ...publicEntry,
      strikeRate: parseFloat(strikeRate.toFixed(1)),
      average: average === null ? null : parseFloat(average.toFixed(2)),
    };
  };

  matches.forEach((m) => {
    if (!isEligibleTournamentLeaderboardMatch(m)) return;
    [m.innings1, m.innings2].forEach((inn) => {
      if (!inn) return;
      const battingTeam = normalizeName(inn.battingTeam);

      (Array.isArray(inn.batsmen) ? inn.batsmen : []).forEach((p) => {
        const identity = tournamentLeaderboardPlayer(p);
        if (!identity) return;
        const { key, playerId, name } = identity;
        const entry = bat[key] || {
          key,
          playerId,
          name,
          nameSnapshot: name,
          team: battingTeam || undefined,
          runs: 0,
          balls: 0,
          inns: 0,
          outs: 0,
          outsKnown: true,
          fours: 0,
          sixes: 0,
          hundreds: 0,
          fifties: 0,
          thirties: 0,
          bestScore: 0,
        };

        const score = Number(p.runs) || 0;
        entry.runs += score;
        entry.balls += Number(p.balls) || 0;
        entry.inns += 1;
        if (typeof p.isOut === "boolean") {
          if (p.isOut) entry.outs += 1;
        } else {
          entry.outsKnown = false;
        }
        entry.fours += Number(p.fours) || 0;
        entry.sixes += Number(p.sixes) || 0;
        if (score > entry.bestScore) entry.bestScore = score;
        if (score >= 100) entry.hundreds += 1;
        else if (score >= 50) entry.fifties += 1;
        else if (score >= 30) entry.thirties += 1;

        bat[key] = entry;
      });

      (Array.isArray(inn.bowlers) ? inn.bowlers : []).forEach((p) => {
        const bowlingTeam = getBowlingTeam(m, battingTeam) || undefined;
        const identity = tournamentLeaderboardPlayer(p);
        if (!identity) return;
        const { key, playerId, name } = identity;
        const entry = bowl[key] || {
          key,
          playerId,
          name,
          nameSnapshot: name,
          team: bowlingTeam,
          wickets: 0,
          runs: 0,
          balls: 0,
          fiveWickets: 0,
          threeWickets: 0,
          bestFigures: { wickets: 0, runs: 999 },
        };


        const wickets = Number(p.wickets) || 0;
        const runs = Number(p.runs) || 0;
        const balls = Number(p.balls) || 0;

        entry.wickets += wickets;
        entry.runs += runs;
        entry.balls += balls;
        if (wickets >= 5) entry.fiveWickets += 1;
        if (wickets >= 3) entry.threeWickets += 1;
        if (wickets > entry.bestFigures.wickets || (wickets === entry.bestFigures.wickets && runs < entry.bestFigures.runs)) {
          entry.bestFigures = { wickets, runs };
        }


        bowl[key] = entry;
      });
    });
  });

  const batsmen = Object.values(bat).map(finishBatEntry);
  const bowlers = Object.values(bowl).map((p) => ({
    ...p,
    overs: p.balls > 0 ? parseFloat((p.balls / 6).toFixed(1)) : 0,
    economy: p.balls > 0 ? parseFloat((p.runs / (p.balls / 6)).toFixed(2)) : null,
    average: p.wickets > 0 ? parseFloat((p.runs / p.wickets).toFixed(2)) : null,
  }));

  // 5-wicket hauls
  const mostFiveWickets = bowlers
    .slice()
    .filter((p) => (p.fiveWickets ?? 0) > 0)
    .sort((a, b) => b.fiveWickets - a.fiveWickets || b.wickets - a.wickets);

  // 3-wicket hauls (>= 3 wickets in an innings)
  const mostThreeWickets = bowlers
    .slice()
    .filter((p) => (p.threeWickets ?? 0) > 0)
    .sort((a, b) => b.threeWickets - a.threeWickets || b.wickets - a.wickets);


  return {
    mostRuns: batsmen.slice().sort((a, b) => b.runs - a.runs).slice(0, 10),
    highestScore: batsmen.slice().sort((a, b) => b.bestScore - a.bestScore).slice(0, 10),
    bestBattingAverage: batsmen.slice().filter((p) => p.runs >= 20 && p.average !== null)
      .sort((a, b) => b.average - a.average).slice(0, 10),
    bestStrikeRate: batsmen.slice().filter((p) => p.balls >= 10).sort((a, b) => b.strikeRate - a.strikeRate).slice(0, 10),
    mostHundreds: batsmen.slice().filter((p) => (p.hundreds || 0) > 0).sort((a, b) => b.hundreds - a.hundreds || b.runs - a.runs).slice(0, 10),
    mostFifties: batsmen.slice().filter((p) => (p.fifties || 0) > 0).sort((a, b) => b.fifties - a.fifties || b.runs - a.runs).slice(0, 10),
    mostThirties: batsmen.slice().filter((p) => (p.thirties || 0) > 0).sort((a, b) => b.thirties - a.thirties || b.runs - a.runs).slice(0, 10),
    mostSixes: batsmen.slice().filter((p) => (p.sixes || 0) > 0).sort((a, b) => b.sixes - a.sixes || b.runs - a.runs).slice(0, 10),
    mostFours: batsmen.slice().filter((p) => (p.fours || 0) > 0).sort((a, b) => b.fours - a.fours || b.runs - a.runs).slice(0, 10),
    mostWickets: bowlers.slice().filter((p) => (p.wickets || 0) > 0).sort((a, b) => b.wickets - a.wickets).slice(0, 10),
    bestEconomy: bowlers.slice().filter((p) => p.balls >= 6).sort((a, b) => (a.economy ?? 999) - (b.economy ?? 999)).slice(0, 10),
    bestBowlingAverage: bowlers.slice().filter((p) => p.wickets > 0).sort((a, b) => a.average - b.average).slice(0, 10),
    bestBowling: bowlers.slice().filter((p) => (p.bestFigures?.wickets || 0) > 0).sort((a, b) => b.bestFigures.wickets - a.bestFigures.wickets || a.bestFigures.runs - b.bestFigures.runs).slice(0, 10),
    // Show ALL qualifying 5W/3W hauls (not limited to top 3)
    mostFiveWickets: mostFiveWickets.slice(0, 10),
    mostThreeWickets: mostThreeWickets.slice(0, 10),
  };

}

export { computeTournamentLeaders };
