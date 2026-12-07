import test from "node:test";
import assert from "node:assert/strict";
import { isEligibleTournamentLeaderboardMatch } from "./tournamentLeaderboardEligibility.js";
import serverEligibility from "../../../server/utils/tournamentLeaderboardEligibility.js";

const eligibilityCases = [
  [{ status: "completed", result: "Team A won" }, true],
  [{ status: "completed", result: "" }, true],
  [{ status: "live" }, false],
  [{ status: "upcoming" }, false],
  [{ status: "cancelled" }, false],
  [{ status: "completed", result: "No-Result" }, false],
  [{ status: "completed", result: "No result" }, false],
  [{ status: "completed", result: "No_Result" }, false],
  [{ status: "completed", result: "No.Result" }, false],
  [{ status: "completed", result: "No/Result" }, false],
  [{ status: "completed", result: "No: Result" }, false],
  [{ status: "completed", result: "NO RESULT" }, false],
  [{ status: "completed", result: "  NO / . : RESULT  " }, false],
  [{ status: "completed", resultData: { type: "no-result" } }, false],
  [{ status: "completed", resultData: { type: " NO.Result " } }, false],
  [{ status: "completed", resultData: { type: "no/result" } }, false],
  [{ status: "completed", resultData: { type: "No: Result" } }, false],
  [{ status: "completed", phase: "noResult" }, false],
  [{ status: "completed", phase: " No.Result " }, false],
  [{ status: "completed", phase: "NO/RESULT" }, false],
  [{ status: "completed", phase: "no: result" }, false],
  [{ status: "completed", result: "Abandoned" }, false],
  [{ status: "completed", resultData: { type: "CANCELLED" } }, false],
  [{ status: "completed", phase: "canceled" }, false],
  [{ status: "completed", result: "Result stands" }, true],
  [null, false],
  [{ status: null, result: "Team A won" }, false],
];

test("server and client tournament eligibility helpers agree on legacy and current result forms", () => {
  for (const [match, expected] of eligibilityCases) {
    assert.equal(isEligibleTournamentLeaderboardMatch(match), expected, `client: ${JSON.stringify(match)}`);
    assert.equal(
      serverEligibility.isEligibleTournamentLeaderboardMatch(match),
      expected,
      `server: ${JSON.stringify(match)}`,
    );
  }
});
