import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { FiActivity, FiArrowRight, FiCalendar, FiRefreshCw } from "react-icons/fi";
import { GiTrophy } from "react-icons/gi";
import { matchAPI, newsAPI, tournamentAPI } from "../services/api";
import MatchCard from "../components/match/MatchCard";
import Spinner, { EmptyState } from "../components/common/Spinner";
import { formatInningsScore, getActiveInnings, getTeamScore } from "../utils/matchSelectors";
import { getImageUrl, handleImageError } from "../utils/imageUtils";

function SectionHeading({ eyebrow, title, to, linkText, icon: Icon }) {
  return (
    <div className="mb-5 flex items-end justify-between gap-4">
      <div>
        {eyebrow && <p className="mb-2 text-[10px] font-black uppercase tracking-[0.24em] text-brand-400">{eyebrow}</p>}
        <h2 className="flex items-center gap-2 text-xl font-black tracking-tight text-white sm:text-2xl">
          {Icon && <Icon aria-hidden="true" className="text-brand-400" />}
          {title}
        </h2>
      </div>
      {to && (
        <Link to={to} className="group inline-flex shrink-0 items-center gap-2 rounded-full px-3 py-2 text-xs font-bold text-gray-300 transition hover:bg-white/5 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400">
          {linkText}
          <FiArrowRight aria-hidden="true" className="transition-transform group-hover:translate-x-1" />
        </Link>
      )}
    </div>
  );
}

function TeamScore({ name, shortName, image, score, align = "left" }) {
  const teamName = shortName || name || "Team";
  return (
    <div className={`min-w-0 ${align === "right" ? "text-right" : "text-left"}`}>
      <div className={`mb-3 flex items-center gap-3 ${align === "right" ? "justify-end" : ""}`}>
        {align !== "right" && <TeamImage image={image} name={name} />}
        <span className="truncate text-sm font-extrabold text-white sm:text-base">{teamName}</span>
        {align === "right" && <TeamImage image={image} name={name} />}
      </div>
      <div className="truncate text-xl font-black tabular-nums tracking-tight text-white sm:text-2xl">
        {score ? formatInningsScore(score) : <span className="text-xs font-semibold uppercase tracking-wider text-gray-500">Yet to bat</span>}
      </div>
    </div>
  );
}

function TeamImage({ image, name }) {
  if (image) {
    return <img src={getImageUrl(image)} alt={`${name || "Team"} crest`} className="h-10 w-10 shrink-0 rounded-xl border border-white/10 bg-white/5 object-contain p-1.5" onError={(event) => handleImageError(event, { hideOnFallback: true })} />;
  }
  return (
    <span aria-hidden="true" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-xs font-black uppercase text-brand-300">
      {(name || "T").trim().slice(0, 2)}
    </span>
  );
}

function MatchSpotlight({ match }) {
  const teamAScore = getTeamScore(match, "teamA");
  const teamBScore = getTeamScore(match, "teamB");
  const activeInnings = getActiveInnings(match);
  const isLive = match.status === "live";

  return (
    <Link to={`/matches/${match._id}`} aria-label={`Open ${match.teamA} versus ${match.teamB}`} className="group block rounded-2xl border border-[#29415b] bg-[#10243b] p-5 transition hover:border-brand-400/40 hover:bg-[#142b45] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400 sm:p-6">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {isLive ? (
            <span className="inline-flex items-center gap-2 rounded-full border border-brand-400/30 bg-brand-500/15 px-3 py-1.5 text-[10px] font-black uppercase tracking-[0.18em] text-brand-200">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-brand-400" /> Live now
            </span>
          ) : (
            <span className="rounded-full border border-blue-400/25 bg-blue-400/10 px-3 py-1.5 text-[10px] font-black uppercase tracking-[0.18em] text-blue-200">Next fixture</span>
          )}
          {match.format && <span className="text-xs font-bold text-gray-500">{match.format}</span>}
        </div>
        <span className="text-[10px] font-semibold uppercase tracking-wider text-gray-500">{match.series || match.tournament?.name || "Match centre"}</span>
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 sm:gap-5">
        <TeamScore name={match.teamA} shortName={match.teamAShort} image={match.teamAFlag} score={teamAScore} />
        <span aria-hidden="true" className="rounded-full border border-[#29415b] bg-[#0b1d32] px-2.5 py-1.5 text-[9px] font-black uppercase tracking-widest text-gray-400">vs</span>
        <TeamScore name={match.teamB} shortName={match.teamBShort} image={match.teamBFlag} score={teamBScore} align="right" />
      </div>

      <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-4">
        <div className="min-w-0 text-xs text-gray-400">
          {isLive ? `${activeInnings?.battingTeam || "Live innings"}${activeInnings?.balls != null ? ` · ${Math.floor(activeInnings.balls / 6)}.${activeInnings.balls % 6} overs` : ""}` : match.matchDate ? new Date(match.matchDate).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "Schedule to be confirmed"}
          {match.venue ? ` · ${match.venue}` : ""}
        </div>
        {isLive && match.recentBalls?.length > 0 && (
          <div className="flex items-center gap-1.5" aria-label="Recent deliveries">
            {match.recentBalls.slice(-4).map((ball, index) => (
              <span key={`${ball}-${index}`} className={`flex h-7 min-w-7 items-center justify-center rounded-lg px-1 text-[10px] font-black ${ball === "W" ? "bg-red-500 text-white" : ball === "6" ? "bg-amber-300 text-gray-950" : ball === "4" ? "bg-blue-500 text-white" : "bg-white/10 text-gray-200"}`}>{ball}</span>
            ))}
          </div>
        )}
      </div>
      {match.status === "completed" && match.result && <p className="mt-4 text-sm font-bold text-gray-300">{match.result}</p>}
    </Link>
  );
}

function NewsSpotlight({ story }) {
  return (
    <Link to={`/news/${story._id}`} className="group relative flex min-h-[300px] overflow-hidden rounded-2xl border border-[#29415b] bg-[#10243b] p-6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400 sm:min-h-[340px] sm:p-8">
      {story.image && <img src={getImageUrl(story.image)} alt="" aria-hidden="true" onError={(event) => handleImageError(event, { hideOnFallback: true })} className="absolute inset-0 h-full w-full object-cover opacity-40 transition duration-700 group-hover:scale-[1.03]" />}
      <div className="absolute inset-0 bg-gradient-to-t from-[#07182d] via-[#07182d]/75 to-[#07182d]/10" />
      <div className="relative mt-auto max-w-lg">
        <span className="mb-4 inline-flex rounded-full bg-brand-500/15 px-3 py-1.5 text-[10px] font-black uppercase tracking-[0.2em] text-brand-300">Latest story</span>
        <h2 className="text-2xl font-black leading-tight tracking-tight text-white sm:text-3xl">{story.title}</h2>
        <span className="mt-5 inline-flex items-center gap-2 text-sm font-bold text-brand-300">Read the story <FiArrowRight aria-hidden="true" /></span>
      </div>
    </Link>
  );
}

export default function HomePage() {
  const [live, setLive] = useState([]);
  const [upcoming, setUpcoming] = useState([]);
  const [recent, setRecent] = useState([]);
  const [news, setNews] = useState([]);
  const [tournaments, setTournaments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.allSettled([
      matchAPI.getAll({ status: "live", limit: 6 }),
      matchAPI.getAll({ status: "upcoming", limit: 6 }),
      matchAPI.getAll({ status: "completed", limit: 4 }),
      newsAPI.getAll({ limit: 5 }),
      tournamentAPI.getAll({ active: "true", featured: "true" }),
    ]).then(([liveResult, upcomingResult, recentResult, newsResult, tournamentResult]) => {
      if (!active) return;
      const results = [liveResult, upcomingResult, recentResult, newsResult, tournamentResult];
      setLoadError(results.some((result) => result.status === "rejected"));
      setLive(liveResult.status === "fulfilled" ? liveResult.value.data.matches || [] : []);
      setUpcoming(upcomingResult.status === "fulfilled" ? upcomingResult.value.data.matches || [] : []);
      setRecent(recentResult.status === "fulfilled" ? recentResult.value.data.matches || [] : []);
      setNews(newsResult.status === "fulfilled" ? newsResult.value.data.news || [] : []);
      setTournaments(tournamentResult.status === "fulfilled" ? tournamentResult.value.data.tournaments || [] : []);
      setLoading(false);
    });
    return () => { active = false; };
  }, [retryKey]);

  if (loading) {
    return (
      <main className="min-h-[70vh] bg-[#07182d] px-4 py-12 sm:px-6" aria-label="Loading homepage">
        <div className="mx-auto max-w-7xl animate-pulse space-y-8">
          <div className="grid gap-5 lg:grid-cols-2">
            <div className="h-72 rounded-2xl bg-[#10243b]" />
            <div className="h-72 rounded-2xl bg-[#10243b]" />
          </div>
          <Spinner size="md" />
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"><div className="h-52 rounded-2xl bg-[#10243b]" /><div className="h-52 rounded-2xl bg-[#10243b]" /><div className="h-52 rounded-2xl bg-[#10243b]" /></div>
        </div>
      </main>
    );
  }

  const featuredLive = live[0];
  const featuredNews = featuredLive ? null : news[0];
  const featuredUpcoming = !featuredLive && !featuredNews ? upcoming[0] : null;
  const visibleUpcoming = featuredUpcoming ? upcoming.slice(1) : upcoming;

  return (
    <main className="relative isolate min-h-screen overflow-hidden bg-[#07182d] pb-16 text-white sm:pb-20">
      <div className="mx-auto max-w-7xl px-4 pb-8 pt-8 sm:px-6 sm:pt-12 lg:px-8">
        {loadError && (
          <div role="alert" className="mb-6 flex flex-col gap-3 rounded-2xl border border-amber-400/25 bg-amber-400/10 p-4 text-sm text-amber-100 sm:flex-row sm:items-center sm:justify-between">
            <span>Some homepage sections could not be loaded. The available sections are still shown.</span>
            <button type="button" onClick={() => setRetryKey((value) => value + 1)} className="inline-flex items-center gap-2 self-start font-bold text-amber-200 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 sm:self-auto">
              <FiRefreshCw aria-hidden="true" /> Try again
            </button>
          </div>
        )}

        <section className="grid items-stretch gap-5 lg:grid-cols-[0.9fr_1.1fr]" aria-labelledby="home-title">
          <div className="flex min-h-[300px] flex-col justify-center rounded-2xl border border-[#29415b] bg-[#10243b] p-6 sm:min-h-[360px] sm:p-9 lg:p-10">
            <div className="mb-5 inline-flex w-fit items-center gap-2 rounded-full border border-brand-400/20 bg-brand-500/10 px-3 py-1.5 text-[10px] font-black uppercase tracking-[0.2em] text-brand-300">
              {featuredLive ? <><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-brand-400" /> Live match centre</> : <><FiActivity aria-hidden="true" /> The Hitrack Blaster</>}
            </div>
            <h1 id="home-title" className="max-w-xl text-4xl font-black leading-[1.02] tracking-[-0.04em] text-white sm:text-5xl lg:text-6xl">
              Cricket, with every moment in play.
            </h1>
            <p className="mt-5 max-w-lg text-sm leading-6 text-gray-300 sm:text-base sm:leading-7">
              Follow live scores, explore tournament tables, and catch up on the latest results and stories.
            </p>
            <div className="mt-7 flex flex-wrap gap-3">
              <Link to="/matches" className="inline-flex items-center gap-2 rounded-xl bg-brand-500 px-5 py-3 text-sm font-extrabold text-white transition hover:bg-brand-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-200">
                Explore matches <FiArrowRight aria-hidden="true" />
              </Link>
              <Link to="/tournaments" className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-5 py-3 text-sm font-bold text-gray-200 transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400">
                Browse tournaments
              </Link>
            </div>
          </div>

          <div className="min-w-0">
            {featuredLive ? <MatchSpotlight match={featuredLive} /> : featuredNews ? <NewsSpotlight story={featuredNews} /> : featuredUpcoming ? <MatchSpotlight match={featuredUpcoming} /> : (
              <div className="flex min-h-[300px] flex-col justify-center rounded-2xl border border-dashed border-[#29415b] bg-[#10243b] p-6 sm:min-h-[360px] sm:p-8">
                <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-500/10 text-brand-300"><FiCalendar aria-hidden="true" size={22} /></div>
                <h2 className="text-xl font-extrabold text-white">The next fixture will appear here</h2>
                <p className="mt-2 max-w-sm text-sm leading-6 text-gray-400">There are no live matches, featured stories, or upcoming fixtures to spotlight right now.</p>
              </div>
            )}
          </div>
        </section>

        {live.length > (featuredLive ? 1 : 0) && (
          <section className="mt-12" aria-labelledby="live-matches-heading">
            <SectionHeading eyebrow="Follow every delivery" title="More live matches" to="/matches?status=live" linkText="All live matches" icon={FiActivity} />
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {live.slice(featuredLive ? 1 : 0).map((match) => <MatchCard key={match._id} match={match} variant="navy" />)}
            </div>
          </section>
        )}

        <div className="mt-12 grid gap-10 lg:grid-cols-2 lg:gap-8">
          <section aria-labelledby="upcoming-heading">
            <SectionHeading eyebrow="Plan your next watch" title="Upcoming fixtures" to="/matches?status=upcoming" linkText="Full schedule" icon={FiCalendar} />
            {visibleUpcoming.length ? (
              <div className="grid gap-4 md:grid-cols-2">{visibleUpcoming.map((match) => <MatchCard key={match._id} match={match} variant="navy" />)}</div>
            ) : featuredUpcoming ? (
              <div className="rounded-xl border border-[#29415b] bg-[#10243b] p-5 text-sm text-gray-300">The next fixture is featured above.</div>
            ) : (
              <div className="rounded-xl border border-[#29415b] bg-[#10243b] px-4 py-2"><EmptyState icon="" title="No upcoming fixtures" sub="The schedule will appear here when matches are added." /></div>
            )}
          </section>

          <section aria-labelledby="recent-heading">
            <SectionHeading eyebrow="The latest results" title="Recently completed" to="/matches?status=completed" linkText="All results" icon={GiTrophy} />
            {recent.length ? (
              <div className="grid gap-4 md:grid-cols-2">{recent.map((match) => <MatchCard key={match._id} match={match} variant="navy" />)}</div>
            ) : (
              <div className="rounded-xl border border-[#29415b] bg-[#10243b] px-4 py-2"><EmptyState icon="" title="No recent results" sub="Completed match results will show here." /></div>
            )}
          </section>
        </div>

        <section className="mt-12" aria-labelledby="tournaments-heading">
          <SectionHeading eyebrow="Find your competition" title="Featured tournaments" to="/tournaments" linkText="Explore all" icon={GiTrophy} />
          {tournaments.length ? (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {tournaments.map((tournament) => (
                <Link key={tournament._id} to={`/tournaments/${tournament._id}`} className="group flex min-w-0 items-center gap-4 rounded-xl border border-[#29415b] bg-[#10243b] p-4 transition hover:border-brand-400/30 hover:bg-[#142b45] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400">
                  {tournament.logo ? <img src={getImageUrl(tournament.logo)} alt={`${tournament.name} logo`} onError={(event) => handleImageError(event, { hideOnFallback: true })} className="h-12 w-12 shrink-0 rounded-xl border border-white/10 bg-white/5 object-contain p-2" /> : <span aria-hidden="true" className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-brand-500/10 text-brand-300"><GiTrophy size={19} /></span>}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-extrabold text-white group-hover:text-brand-300">{tournament.name}</span>
                    <span className="mt-1 block truncate text-xs text-gray-500">{[tournament.format, tournament.host].filter(Boolean).join(" · ") || "Tournament"}</span>
                  </span>
                  <FiArrowRight aria-hidden="true" className="shrink-0 text-gray-500 transition group-hover:translate-x-1 group-hover:text-brand-300" />
                </Link>
              ))}
            </div>
          ) : (
            <div className="flex flex-col items-start justify-between gap-4 rounded-xl border border-[#29415b] bg-[#10243b] p-5 sm:flex-row sm:items-center">
              <div><h3 className="font-bold text-white">No featured tournaments right now</h3><p className="mt-1 text-sm text-gray-400">Browse all competitions and their standings.</p></div>
              <Link to="/tournaments" className="inline-flex shrink-0 items-center gap-2 rounded-xl border border-white/10 px-4 py-2.5 text-sm font-bold text-gray-200 hover:bg-white/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400">View tournaments <FiArrowRight aria-hidden="true" /></Link>
            </div>
          )}
        </section>

        {news.length > (featuredNews ? 1 : 0) && (
          <section className="mt-12" aria-labelledby="stories-heading">
            <SectionHeading eyebrow="From the newsroom" title="Latest stories" to="/news" linkText="More stories" />
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {news.slice(featuredNews ? 1 : 0, 5).map((story) => (
                <Link key={story._id} to={`/news/${story._id}`} className="group overflow-hidden rounded-xl border border-[#29415b] bg-[#10243b] transition hover:border-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400">
                  {story.image && <img src={getImageUrl(story.image)} alt="" onError={(event) => handleImageError(event, { hideOnFallback: true })} className="h-36 w-full object-cover transition duration-500 group-hover:scale-[1.02]" />}
                  <span className="block p-4"><span className="line-clamp-2 font-bold leading-5 text-gray-100 group-hover:text-brand-300">{story.title}</span><span className="mt-3 inline-flex items-center gap-1 text-xs font-bold text-brand-300">Read story <FiArrowRight aria-hidden="true" /></span></span>
                </Link>
              ))}
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
