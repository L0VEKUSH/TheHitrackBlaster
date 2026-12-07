import { useParams, Link } from "react-router-dom";
import { useState, useCallback, useMemo, useEffect } from "react";
import { FiActivity, FiArrowLeft, FiCalendar, FiMapPin, FiRefreshCw, FiWifi } from "react-icons/fi";
import { useLiveMatch } from "../hooks/useLiveMatch";
import Spinner, { TabBar, FormatBadge } from "../components/common/Spinner";
import ScoreBoard from "../components/match/ScoreBoard";
import { BattingTable, BowlingTable, CommentaryFeed, FallOfWickets, PartnershipsTable } from "../components/match/ScoreBoard";
import dayjs from "dayjs";
import { motion, AnimatePresence } from "framer-motion";
import { HypeToggle } from "../features/core/HypeToggle";
import { useHype } from "../features/core/HypeContext";
import { DualCaptain } from "../features/captain/DualCaptain";
import { useEventTrigger } from "../features/animations/useEventTrigger";
import { QuickEmojiReactions } from "../features/social/QuickEmojiReactions";
import MatchAIWidgets from "../components/MatchAIWidgets";
import { getImageUrl, handleImageError } from "../utils/imageUtils";
import { formatInningsScore, getActiveInnings, getTeamScore } from "../utils/matchSelectors";

const getEmbedUrl = (url) => {
  if (!url) return null;
  const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|&v=)([^#&?]*).*/;
  const match = url.match(regExp);
  return (match && match[2].length === 11) ? `https://www.youtube.com/embed/${match[2]}` : null;
};

function TeamSummary({ name, shortName, flag, score, align = "left" }) {
  const label = shortName || name || "Team";
  return (
    <div className={`min-w-0 ${align === "right" ? "text-right" : "text-left"}`}>
      <div className={`flex items-center gap-3 ${align === "right" ? "justify-end" : ""}`}>
        {align !== "right" && <TeamMark name={name} flag={flag} />}
        <span className="min-w-0 truncate text-base font-extrabold text-white sm:text-lg">{label}</span>
        {align === "right" && <TeamMark name={name} flag={flag} />}
      </div>
      <div className={`mt-3 whitespace-nowrap text-xl font-black tabular-nums tracking-tight text-white sm:text-3xl ${align === "right" ? "sm:mr-[3.25rem]" : "sm:ml-[3.25rem]"}`}>
        {score ? formatInningsScore(score) : <span className="text-xs font-semibold uppercase tracking-wider text-gray-500">Yet to bat</span>}
      </div>
    </div>
  );
}

function TeamMark({ name, flag }) {
  return flag ? (
    <img src={getImageUrl(flag)} alt={`${name || "Team"} crest`} onError={(event) => handleImageError(event, { hideOnFallback: true })} className="h-11 w-11 shrink-0 rounded-2xl border border-white/10 bg-white/5 object-contain p-1.5 sm:h-12 sm:w-12" />
  ) : (
    <span aria-hidden="true" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-brand-400/20 bg-brand-500/10 text-xs font-black uppercase text-brand-200 sm:h-12 sm:w-12">{(name || "T").trim().slice(0, 2)}</span>
  );
}

function MatchStatusBadge({ status }) {
  const styles = status === "live"
    ? "border-brand-400/30 bg-brand-500/15 text-brand-200"
    : status === "upcoming"
      ? "border-blue-400/25 bg-blue-400/10 text-blue-200"
      : "border-white/10 bg-white/5 text-gray-300";
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-bold uppercase tracking-wide ${styles}`}>
      {status === "live" && <span aria-hidden="true" className="h-1.5 w-1.5 animate-pulse rounded-full bg-brand-400" />}
      {status || "unknown"}
    </span>
  );
}

function MatchHero({ match, isConnected }) {
  const teamAScore = getTeamScore(match, "teamA");
  const teamBScore = getTeamScore(match, "teamB");
  const tournament = typeof match.tournament === "object" ? match.tournament?.name || match.tournament?.shortName : "";
  const context = tournament || match.series || match.format || "Match centre";

  return (
    <section className="overflow-hidden rounded-2xl border border-[#29415b] bg-[#10243b]" aria-label="Match overview">
      <div className="border-b border-white/10 px-4 py-4 sm:px-7">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <FormatBadge format={match.format} series={match.series} tournament={match.tournament} />
            <MatchStatusBadge status={match.status} />
            <span className="max-w-[15rem] truncate text-xs font-semibold text-gray-400">{context}</span>
          </div>
          {match.status === "live" && (
            <span className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-[10px] font-bold ${isConnected ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-200" : "border-amber-400/20 bg-amber-400/10 text-amber-100"}`} aria-live="polite">
              {isConnected ? <FiWifi aria-hidden="true" /> : <FiActivity aria-hidden="true" className="animate-pulse" />}
              {isConnected ? "Live feed connected" : "Reconnecting to live feed"}
            </span>
          )}
        </div>
        <h1 className="mt-4 break-words text-xl font-black tracking-tight text-white sm:text-2xl">{match.matchTitle || `${match.teamA} vs ${match.teamB}`}</h1>
      </div>

      <div className="grid grid-cols-2 items-center gap-3 px-4 py-6 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:gap-8 sm:px-7 sm:py-8">
        <TeamSummary name={match.teamA} shortName={match.teamAShort} flag={match.teamAFlag} score={teamAScore} />
        <span aria-hidden="true" className="hidden rounded-full border border-white/10 bg-white/5 px-2.5 py-2 text-[9px] font-black uppercase tracking-[0.18em] text-gray-500 sm:inline-flex">vs</span>
        <TeamSummary name={match.teamB} shortName={match.teamBShort} flag={match.teamBFlag} score={teamBScore} align="right" />
      </div>

      {match.status === "completed" && match.result && (
        <div className="mx-4 mb-5 rounded-xl border border-white/10 bg-[#0b1d32] px-4 py-3 text-center text-sm font-extrabold text-gray-200 sm:mx-7 sm:mb-6 sm:text-base" role="status">
          {match.result}
        </div>
      )}

      <div className="flex flex-wrap gap-x-5 gap-y-2 border-t border-[#29415b] bg-[#0b1d32] px-4 py-3 text-xs text-gray-300 sm:px-7">
        {match.matchDate && <span className="inline-flex items-center gap-2"><FiCalendar aria-hidden="true" className="text-brand-300" />{dayjs(match.matchDate).format("ddd, D MMM YYYY · h:mm A")}</span>}
        {(match.venue || match.city) && <span className="inline-flex items-center gap-2"><FiMapPin aria-hidden="true" className="text-brand-300" />{[match.venue, match.city].filter(Boolean).join(", ")}</span>}
        {match.isSuperOver && <span className="rounded-full bg-orange-400/10 px-2.5 py-1 font-bold text-orange-200">Super Over</span>}
      </div>
    </section>
  );
}

function InningsScorecard({ innings, label }) {
  if (!innings) return null;
  const overs = innings.balls != null
    ? `${Math.floor(innings.balls / 6)}.${innings.balls % 6}`
    : "0.0";
  const runRate = innings.balls > 0 ? (innings.runs / (innings.balls / 6)).toFixed(2) : "0.00";

  return (
    <div className="space-y-5 pt-2">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#29415b] bg-[#142b45] p-4 sm:px-5">
        <div className="min-w-0">
          <p className="text-[10px] font-black uppercase tracking-[0.2em] text-brand-300">{label}</p>
          <h2 className="mt-1 truncate text-sm font-bold text-white sm:text-base">{innings.battingTeam || "Batting innings"}</h2>
        </div>
        <div className="flex items-end gap-3 sm:gap-5">
          <div className="text-right">
            <div className="text-2xl font-black tabular-nums tracking-tight text-white sm:text-3xl">{innings.runs ?? 0}/{innings.wickets ?? 0}</div>
            <div className="mt-1 text-[10px] font-bold uppercase tracking-wider text-gray-400">{overs} overs</div>
          </div>
          <div className="border-l border-white/10 pl-3 text-right sm:pl-5">
            <div className="text-[10px] font-bold uppercase tracking-wider text-gray-500">Run rate</div>
            <div className="mt-1 font-mono text-sm font-bold text-brand-200">{runRate}</div>
          </div>
        </div>
      </div>

      <section className="rounded-xl border border-[#29415b] bg-[#10243b] p-3 sm:p-4" aria-label="Batting scorecard">
        <div className="mb-2 px-2 text-[10px] font-black uppercase tracking-[0.2em] text-gray-400">Batting</div>
        <BattingTable batsmen={innings.batsmen || []} />
      </section>
      <section className="rounded-xl border border-[#29415b] bg-[#10243b] p-3 sm:p-4" aria-label="Bowling scorecard">
        <div className="mb-2 px-2 text-[10px] font-black uppercase tracking-[0.2em] text-gray-400">Bowling</div>
        <BowlingTable bowlers={innings.bowlers || []} />
      </section>
      <div className="grid gap-4 xl:grid-cols-2">
        <FallOfWickets fallOfWickets={innings.fallOfWickets || []} />
        <PartnershipsTable partnerships={innings.partnerships || []} />
      </div>
    </div>
  );
}

export default function MatchDetailPage() {
  const { id } = useParams();
  const { match, loading, error, refetch, isConnected } = useLiveMatch(id);
  const [tab, setTab] = useState("scorecard");
  const [retrying, setRetrying] = useState(false);
  const { isHypeMode } = useHype();
  const [lastEvent, setLastEvent] = useState(null);
  const [activeInnTab, setActiveInnTab] = useState("regulation-1");

  useEffect(() => {
    if (!match?.currentInnings) return;
    setActiveInnTab(`${match.isSuperOver ? "superOver" : "regulation"}-${match.currentInnings}`);
  }, [match?._id, match?.currentInnings, match?.isSuperOver]);

  const onMatchEvent = useCallback((event) => setLastEvent(event), []);
  useEventTrigger(match, onMatchEvent);

  const isClutchMode = useMemo(() => {
    if (!match || match.status !== "live") return false;
    const currentInn = getActiveInnings(match);
    if (!currentInn) return false;
    const totalBalls = match.isSuperOver ? 6 : (Number(match.overs) || 20) * 6;
    const ballsLeft = totalBalls - currentInn.balls;
    if (ballsLeft <= 12) return true;
    if (match.currentInnings === 2 && match.target > 0) {
      const runsLeft = match.requiredRuns == null ? match.target - currentInn.runs : Number(match.requiredRuns);
      if (runsLeft > 0 && runsLeft <= ballsLeft * 1.5) return true;
    }
    return false;
  }, [match]);

  const retryLoad = async () => {
    setRetrying(true);
    try { await refetch(); } finally { setRetrying(false); }
  };

  if (loading && !match) {
    return (
      <main className="min-h-[70vh] bg-[#07182d] px-4 py-8 sm:px-6" aria-label="Loading match details">
        <div className="mx-auto max-w-7xl animate-pulse space-y-5">
          <div className="h-5 w-32 rounded bg-[#10243b]" />
          <div className="h-64 rounded-2xl bg-[#10243b]" />
          <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]"><div className="h-[28rem] rounded-2xl bg-[#10243b]" /><div className="h-80 rounded-2xl bg-[#10243b]" /></div>
          <Spinner size="sm" />
        </div>
      </main>
    );
  }

  if (error || !match) {
    return (
      <main className="min-h-[70vh] bg-[#07182d] px-4 py-16 sm:px-6">
        <section className="mx-auto max-w-xl rounded-2xl border border-[#29415b] bg-[#10243b] p-7 text-center sm:p-10" role="alert">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-red-400/10 text-red-300"><FiActivity size={22} aria-hidden="true" /></div>
          <h1 className="mt-5 text-xl font-black text-white">Match details are unavailable</h1>
          <p className="mt-2 text-sm leading-6 text-gray-400">{error || "This match could not be found. It may have been removed or the link may be incorrect."}</p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <button type="button" onClick={retryLoad} disabled={retrying} className="inline-flex items-center gap-2 rounded-xl bg-brand-500 px-4 py-2.5 text-sm font-bold text-white hover:bg-brand-400 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-200">
              <FiRefreshCw aria-hidden="true" className={retrying ? "animate-spin" : ""} /> {retrying ? "Retrying" : "Try again"}
            </button>
            <Link to="/matches" className="inline-flex items-center gap-2 rounded-xl border border-white/10 px-4 py-2.5 text-sm font-bold text-gray-200 hover:bg-white/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"><FiArrowLeft aria-hidden="true" /> All matches</Link>
          </div>
        </section>
      </main>
    );
  }

  const inn1 = match.innings1;
  const inn2 = match.innings2;
  const superOverInn1 = match.superOverInnings1;
  const superOverInn2 = match.superOverInnings2;
  const inningsTabs = [
    inn1 && { key: "regulation-1", innings: inn1, label: "1st innings", shortLabel: `${inn1.battingTeam || match.teamA} · 1st` },
    inn2 && { key: "regulation-2", innings: inn2, label: "2nd innings", shortLabel: `${inn2.battingTeam || match.teamB} · 2nd` },
    superOverInn1 && { key: "superOver-1", innings: superOverInn1, label: "Super Over · 1st innings", shortLabel: `${superOverInn1.battingTeam || match.teamA} · SO 1` },
    superOverInn2 && { key: "superOver-2", innings: superOverInn2, label: "Super Over · 2nd innings", shortLabel: `${superOverInn2.battingTeam || match.teamB} · SO 2` },
  ].filter(Boolean);
  const selectedInningsTab = inningsTabs.find((entry) => entry.key === activeInnTab) || inningsTabs[0];
  const commentarySections = [
    superOverInn2 && { key: "superOver-2", label: "Super Over · 2nd innings", innings: superOverInn2 },
    superOverInn1 && { key: "superOver-1", label: "Super Over · 1st innings", innings: superOverInn1 },
    inn2 && { key: "regulation-2", label: "2nd innings", innings: inn2 },
    inn1 && { key: "regulation-1", label: "1st innings", innings: inn1 },
  ].filter((entry) => entry?.innings?.commentary?.length > 0);
  const embedUrl = getEmbedUrl(match.videoUrl);
  const tabs = [
    { label: "Scorecard", value: "scorecard" },
    { label: "Commentary", value: "commentary" },
    { label: "Info", value: "info" },
  ];

  return (
    <main className={`min-h-screen overflow-hidden transition-colors duration-700 ${isClutchMode ? "bg-[#091b30]" : "bg-[#07182d]"}`}>
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-20 h-[460px] bg-[radial-gradient(ellipse_at_top,rgba(249,115,22,0.08),transparent_65%)]" />
      <div className="relative mx-auto max-w-7xl px-4 py-5 sm:px-6 sm:py-8 lg:px-8">
        <div className="mb-4 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
          <Link to="/matches" className="inline-flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm font-semibold text-gray-400 transition hover:bg-white/5 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"><FiArrowLeft aria-hidden="true" /> Back to matches</Link>
          <HypeToggle />
        </div>

        <AnimatePresence>
          {isHypeMode && <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}><DualCaptain event={lastEvent} /></motion.div>}
        </AnimatePresence>

        {isClutchMode && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="mb-5 overflow-hidden rounded-xl border border-brand-400/25 bg-brand-500/10 p-3 text-center" role="status">
            <span className="text-[10px] font-black uppercase tracking-[0.24em] text-brand-200">Clutch mode · live chase</span>
          </motion.div>
        )}

        <MatchHero match={match} isConnected={isConnected} />

        <div className="mt-5 grid min-w-0 grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_21rem] xl:gap-6">
          <div className="min-w-0 space-y-5">
            <div className={lastEvent?.type === "WICKET" && isHypeMode ? "animate-shake" : ""}>
              <ScoreBoard match={match} />
            </div>

            <section className="min-w-0 overflow-hidden rounded-2xl border border-[#29415b] bg-[#10243b]" aria-label="Match details">
              <div className="border-b border-white/10 px-2 sm:px-4"><TabBar tabs={tabs} active={tab} onChange={setTab} /></div>
              <div className="min-w-0 p-3 sm:p-5">
                {tab === "scorecard" && (
                  <div className="min-w-0 space-y-4">
                    {inningsTabs.length > 0 && (
                      <div className="flex gap-2 overflow-x-auto border-b border-white/10 pb-3" role="tablist" aria-label="Innings scorecards">
                        {inningsTabs.map((entry) => (
                          <button key={entry.key} type="button" role="tab" aria-selected={activeInnTab === entry.key} onClick={() => setActiveInnTab(entry.key)} className={`shrink-0 rounded-lg px-3 py-2 text-xs font-bold transition sm:px-4 sm:text-sm ${activeInnTab === entry.key ? "bg-brand-500 text-white" : "bg-white/5 text-gray-300 hover:bg-white/10 hover:text-white"}`}>
                            {entry.shortLabel}
                          </button>
                        ))}
                      </div>
                    )}
                    {selectedInningsTab ? <InningsScorecard innings={selectedInningsTab.innings} label={selectedInningsTab.label} /> : (
                      <EmptyState icon="" title="Scorecard not available yet" sub="Innings details will appear when scoring begins." />
                    )}
                  </div>
                )}

                {tab === "commentary" && (
                  <div className="min-w-0">
                    {commentarySections.length ? commentarySections.map((section, index) => (
                      <section key={section.key} className={index > 0 ? "mt-6 border-t border-white/10 pt-5" : ""} aria-label={section.label}>
                        <h2 className="mb-3 text-xs font-black uppercase tracking-[0.18em] text-gray-400">{section.label}</h2>
                        <CommentaryFeed commentary={section.innings.commentary} />
                      </section>
                    )) : <CommentaryFeed commentary={[]} />}
                  </div>
                )}

                {tab === "info" && (
                  <dl className="divide-y divide-white/5">
                    {[
                      ["Match", match.matchTitle || `${match.teamA} vs ${match.teamB}`],
                      ["Format", match.format],
                      ["Venue", match.venue],
                      ["City", match.city],
                      ["Date", match.matchDate ? dayjs(match.matchDate).format("ddd, D MMM YYYY · h:mm A") : "To be confirmed"],
                      ["Toss", match.tossWinner ? `${match.tossWinner} won and chose to ${match.tossDecision}` : "Not available"],
                      ["Series", match.series || (typeof match.tournament === "object" ? match.tournament?.name : "")],
                      ["Result", match.result || (match.status === "upcoming" ? "Match not started" : "Not available")],
                      match.statistics?.manOfTheMatch?.name && ["Player of the Match", `${match.statistics.manOfTheMatch.name}${match.statistics.manOfTheMatch.reason ? ` · ${match.statistics.manOfTheMatch.reason}` : ""}`],
                      match.statistics?.sixerKing?.name && match.statistics.sixerKing.sixes > 0 && ["Sixer King", match.statistics.sixerKing.tiedNames?.length > 1 ? `${match.statistics.sixerKing.tiedNames.join(" & ")} · ${match.statistics.sixerKing.sixes} sixes each` : `${match.statistics.sixerKing.name} · ${match.statistics.sixerKing.sixes} sixes`],
                      match.statistics?.fourKing?.name && match.statistics.fourKing.fours > 0 && ["Four King", match.statistics.fourKing.tiedNames?.length > 1 ? `${match.statistics.fourKing.tiedNames.join(" & ")} · ${match.statistics.fourKing.fours} fours each` : `${match.statistics.fourKing.name} · ${match.statistics.fourKing.fours} fours`],
                    ].filter(Boolean).map(([label, value]) => value && (
                      <div key={label} className="grid gap-1 py-3 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-4">
                        <dt className="text-xs font-bold uppercase tracking-wider text-gray-500">{label}</dt>
                        <dd className="break-words text-sm text-gray-100">{value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            </section>
          </div>

          <aside className="min-w-0 space-y-5 xl:sticky xl:top-24">
            <MatchAIWidgets matchId={id} />
            <QuickEmojiReactions />
            {embedUrl && (
              <section className="overflow-hidden rounded-xl border border-[#29415b] bg-[#10243b] p-1" aria-label="Match stream">
                <div className="aspect-video overflow-hidden rounded-xl bg-black"><iframe width="100%" height="100%" src={embedUrl} title="Match stream" frameBorder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowFullScreen /></div>
              </section>
            )}
          </aside>
        </div>
      </div>
    </main>
  );
}
