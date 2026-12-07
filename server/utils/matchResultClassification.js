"use strict";

const normalizeMatchResult = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");

const STRUCTURED_NO_RESULT_TYPES = new Set([
  "noresult",
  "abandoned",
  "interrupted",
  "cancelled",
  "canceled",
  "cancel",
]);
const STRUCTURED_TIE_TYPES = new Set(["tie", "draw"]);
const RECOGNIZED_LEGACY_TIE_TEXT = new Set(["tie", "draw", "matchtied", "superovertied"]);

const isStructuredNoResultType = (value) =>
  STRUCTURED_NO_RESULT_TYPES.has(normalizeMatchResult(value));
const isStructuredTieType = (value) => STRUCTURED_TIE_TYPES.has(normalizeMatchResult(value));

const isNoResultOutcome = (value) => {
  const normalized = normalizeMatchResult(value);
  return normalized.includes("noresult") || normalized.includes("abandon") ||
    normalized.includes("interrupt") || normalized.includes("cancel");
};

const teamSide = (value, match) => {
  const normalized = normalizeMatchResult(value);
  if (!normalized) return null;
  const teamA = [match.teamA, match.teamAShort].map(normalizeMatchResult).filter(Boolean);
  const teamB = [match.teamB, match.teamBShort].map(normalizeMatchResult).filter(Boolean);
  const inA = teamA.includes(normalized);
  const inB = teamB.includes(normalized);
  if (inA === inB) return null;
  return inA ? "teamA" : "teamB";
};

const winnerFromText = (result, match) => {
  const normalized = normalizeMatchResult(result);
  if (!normalized.includes("won")) return null;
  const a = [match.teamA, match.teamAShort].map(normalizeMatchResult).filter(Boolean);
  const b = [match.teamB, match.teamBShort].map(normalizeMatchResult).filter(Boolean);
  const inA = a.some((name) => normalized.includes(name));
  const inB = b.some((name) => normalized.includes(name));
  if (inA === inB) return null;
  return inA ? match.teamA : match.teamB;
};

const winnerFromRecognizedLegacyText = (result, match) => {
  const normalized = normalizeMatchResult(result);
  const validSuffix = (suffix) => suffix === "" || suffix === "thesuperover" ||
    /^by(?:\d+(?:runs|wickets|balls)|aninnings(?:and\d+runs)?)(?:dls)?$/.test(suffix);
  const sides = new Set();
  for (const [side, names] of [
    ["teamA", [match.teamA, match.teamAShort]],
    ["teamB", [match.teamB, match.teamBShort]],
  ]) {
    for (const name of names.map(normalizeMatchResult).filter(Boolean)) {
      const prefix = `${name}won`;
      if (normalized.startsWith(prefix) && validSuffix(normalized.slice(prefix.length))) {
        sides.add(side);
      }
    }
  }
  if (sides.size !== 1) return null;
  return sides.has("teamA") ? match.teamA : match.teamB;
};

const isRecognizedLegacyTieText = (value) =>
  RECOGNIZED_LEGACY_TIE_TEXT.has(normalizeMatchResult(value));

const isTieOutcome = (value) => ["tie", "draw"].includes(value) ||
  value.includes("matchtied") || value.includes("superovertied");

const scoreByTeam = (match, inningsList) => {
  let teamA = 0;
  let teamB = 0;
  for (let index = 0; index < inningsList.length; index += 1) {
    const innings = inningsList[index];
    if (!innings) continue;
    const runs = Number(innings.runs || 0);
    if (!Number.isFinite(runs) || runs < 0) return null;
    const side = innings.battingTeam
      ? teamSide(innings.battingTeam, match)
      : (index === 0 ? "teamA" : "teamB");
    if (!side) return null;
    if (side === "teamA") teamA += runs;
    else teamB += runs;
  }
  return { teamA, teamB };
};

/**
 * Precedence: an explicit No Result phase; a valid current structured
 * outcome; explicit No Result text; terminal legacy result text; then a
 * completed-innings score comparison. Without a phase, only a recognized
 * terminal legacy result can establish completion when innings flags are
 * missing. A Super Over's structured outcome is current only when its method
 * is marked super-over, so regulation metadata cannot mask the tie-break.
 */
const classifyMatchResult = (match) => {
  if (match?.status !== "completed") return { kind: "incomplete", winner: null, scores: null };

  const phase = normalizeMatchResult(match.phase);
  const structuredType = normalizeMatchResult(match.resultData?.type);
  const resultText = normalizeMatchResult(match.result);
  const method = normalizeMatchResult(match.resultData?.method);
  const regulationScores = scoreByTeam(match, [match.innings1, match.innings2]);

  // An explicit no-result phase describes the final match state and cannot be
  // converted into a winner by stale structured or legacy result data.
  if (isNoResultOutcome(phase)) {
    return { kind: "no-result", winner: null, source: "phase", scores: null };
  }

  // startSuperOver retains the regulation result for history. Ignore it as a
  // current outcome until Super Over completion writes method: "super-over".
  const staleRegulationResult = Boolean(match.isSuperOver && structuredType && method !== "superover");
  const currentStructuredType = staleRegulationResult ? "" : structuredType;

  const regulationInningsDone = Boolean(match.innings1?.isDone && match.innings2?.isDone);
  const superOverInningsDone = Boolean(match.superOverInnings1?.isDone && match.superOverInnings2?.isDone);
  const currentInningsDone = match.isSuperOver ? superOverInningsDone : regulationInningsDone;
  const structuredWinOrTieIsComplete = phase === "finished" || (!phase && currentInningsDone);

  if (isStructuredNoResultType(currentStructuredType)) {
    return { kind: "no-result", winner: null, source: "structured", scores: null };
  }
  if (structuredWinOrTieIsComplete && isStructuredTieType(currentStructuredType)) {
    return { kind: "tie", winner: null, source: "structured", scores: regulationScores };
  }

  let malformedStructuredWinner = false;
  if (structuredWinOrTieIsComplete && currentStructuredType === "win") {
    const winner = match.resultData?.winnerTeamNameSnapshot || match.resultData?.winnerTeamName || "";
    const side = teamSide(winner, match);
    if (side) {
      return {
        kind: "win",
        winner: side === "teamA" ? match.teamA : match.teamB,
        source: "structured",
        scores: regulationScores,
        isDls: method === "dls",
      };
    }
    malformedStructuredWinner = true;
  }

  // Structured data is evaluated before this legacy fallback. No Result text
  // remains terminal even when the phase is otherwise incomplete.
  if (isNoResultOutcome(resultText)) {
    return { kind: "no-result", winner: null, source: "text", scores: null };
  }

  const bothRegulationInningsDone = regulationInningsDone;
  const bothSuperOverInningsDone = superOverInningsDone;
  const phaseIsAbsent = !phase;
  const legacyTextWinner = phaseIsAbsent
    ? winnerFromRecognizedLegacyText(match.result, match)
    : null;
  const legacyTextTie = phaseIsAbsent && isRecognizedLegacyTieText(match.result);
  const terminalMatch = phase === "finished" ||
    (phaseIsAbsent && (currentInningsDone || legacyTextWinner || legacyTextTie));
  if (!terminalMatch) return { kind: "incomplete", winner: null, scores: null };

  if (phaseIsAbsent ? legacyTextTie : isTieOutcome(resultText)) {
    return { kind: "tie", winner: null, source: "text", scores: regulationScores };
  }

  const textWinner = phaseIsAbsent ? legacyTextWinner : winnerFromText(match.result, match);
  if (textWinner) return { kind: "win", winner: textWinner, source: "text", scores: regulationScores, isDls: method === "dls" };
  if (resultText.includes("won")) return { kind: "undetermined", winner: null, scores: null };

  if (malformedStructuredWinner || currentStructuredType) {
    return { kind: "undetermined", winner: null, scores: null };
  }
  if (method === "dls") return { kind: "undetermined", winner: null, scores: null, reason: "dls-winner-not-recorded" };

  if (match.isSuperOver) {
    if (!bothSuperOverInningsDone) return { kind: "incomplete", winner: null, scores: null };
    const scores = scoreByTeam(match, [match.superOverInnings1, match.superOverInnings2]);
    if (!scores) return { kind: "undetermined", winner: null, scores: null };
    if (scores.teamA === scores.teamB) return { kind: "tie", winner: null, source: "scores", scores: regulationScores };
    return {
      kind: "win",
      winner: scores.teamA > scores.teamB ? match.teamA : match.teamB,
      source: "scores",
      scores: regulationScores,
    };
  }

  if (!bothRegulationInningsDone) return { kind: "incomplete", winner: null, scores: null };
  const scores = regulationScores;
  if (!scores) return { kind: "undetermined", winner: null, scores: null };
  if (scores.teamA === scores.teamB) return { kind: "tie", winner: null, source: "scores", scores };
  return {
    kind: "win",
    winner: scores.teamA > scores.teamB ? match.teamA : match.teamB,
    source: "scores",
    scores,
  };
};

module.exports = { classifyMatchResult, isNoResultOutcome, normalizeMatchResult };
