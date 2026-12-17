// Cloudflare Pages Function: GET /api/scoreboard
//
// Required secrets (Pages project → Settings → Variables and Secrets):
//   ESPN_S2    – the espn_s2 cookie from a logged-in browser
//   ESPN_SWID  – the SWID cookie (with or without curly braces)
// Optional variables:
//   PHASE      – "splooge" or "sacko" to force a view; otherwise weeks 15+
//                show the Sacko view and earlier weeks the Splooge Fest view
//   LEAGUE_ID  – defaults to 58300197
//   SEASON     – defaults to 2026
//
// Responses are cached briefly so that many people refreshing at once only
// cause one round of requests to ESPN: LIVE_CACHE_SECONDS while an NFL game is
// in progress (the page refreshes every 5 seconds then), IDLE_CACHE_SECONDS
// otherwise.

import {
  fetchLeague,
  EspnError,
  ROSTER_VIEWS,
  fetchNflGames,
  hasRosters,
  currentWeekOf,
  futureFestWeeks,
  assembleScoreboard,
} from "../../lib/espn.js";
import { SACKO_WEEKS, assembleSacko, phaseFor } from "../../lib/sacko.js";

const LIVE_CACHE_SECONDS = 4;
const IDLE_CACHE_SECONDS = 30;
const DEFAULT_LEAGUE_ID = "58300197";
const DEFAULT_SEASON = "2026";

// Per-isolate memory cache plus in-flight request sharing. Backed up by the
// Cloudflare Cache API, which is shared across isolates in a data center.
let memo = null; // { key, expires, body, ttl }
let inflight = null; // { key, promise }

// Rosters for future fest weeks (for their projections) change slowly, so
// they're kept longer than the live data.
const FUTURE_CACHE_SECONDS = 600;
let futureMemo = null; // { key, expires, value: Map(week → mRoster response) }

async function loadFutureRosters(creds, week) {
  const weeks = futureFestWeeks(week);
  const key = `${creds.leagueId}:${creds.season}:${week}`;
  if (!weeks.length) return new Map();
  if (futureMemo && futureMemo.key === key && futureMemo.expires > Date.now()) return futureMemo.value;
  const results = await Promise.allSettled(
    weeks.map((w) => fetchLeague({ ...creds, views: ["mRoster"], scoringPeriodId: w }))
  );
  const value = new Map();
  results.forEach((r, i) => { if (r.status === "fulfilled") value.set(weeks[i], r.value); });
  // Only keep a complete set for the full time; retry sooner if something failed.
  const complete = value.size === weeks.length;
  futureMemo = { key, expires: Date.now() + (complete ? FUTURE_CACHE_SECONDS : 60) * 1000, value };
  return value;
}

function json(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

// Sacko view: each Sacko week's lineups (view=mRoster). Finished and future
// weeks change slowly and are kept FUTURE_CACHE_SECONDS; the current week is
// fetched on every load.
const sackoMemo = new Map(); // `${league}:${season}:${week}:${current}` → { expires, value }

async function loadSackoRosters(creds, current) {
  const rosters = new Map();
  await Promise.all(
    SACKO_WEEKS.map(async (w) => {
      const key = `${creds.leagueId}:${creds.season}:${w}:${current}`;
      const hit = sackoMemo.get(key);
      if (w !== current && hit && hit.expires > Date.now()) return rosters.set(w, hit.value);
      try {
        const value = await fetchLeague({ ...creds, views: ["mRoster"], scoringPeriodId: w });
        rosters.set(w, value);
        if (w !== current) sackoMemo.set(key, { expires: Date.now() + FUTURE_CACHE_SECONDS * 1000, value });
      } catch {
        /* missing week: the view falls back to projections */
      }
    })
  );
  return rosters;
}

async function load(env) {
  const creds = {
    leagueId: env.LEAGUE_ID || DEFAULT_LEAGUE_ID,
    season: env.SEASON || DEFAULT_SEASON,
    espnS2: env.ESPN_S2,
    swid: env.ESPN_SWID,
  };
  const raw = await fetchLeague(creds);
  const week = currentWeekOf(raw);

  if (phaseFor(raw.scoringPeriodId ?? week, env.PHASE) === "sacko") {
    const [nflRaw, rosters] = await Promise.all([
      fetchNflGames({ week: raw.scoringPeriodId, season: creds.season }).catch(() => null),
      loadSackoRosters(creds, raw.scoringPeriodId),
    ]);
    const data = assembleSacko({ raw, nflRaw, rosters });
    data.fetchedAt = new Date().toISOString();
    return { body: JSON.stringify(data), ttl: data.gameActive ? LIVE_CACHE_SECONDS : IDLE_CACHE_SECONDS };
  }

  // Everything beyond the main league data is optional: a failure here never
  // breaks the scoreboard itself.
  const [rosterRaw, nflRaw, futureRosters] = await Promise.all([
    hasRosters(raw, week)
      ? raw
      : fetchLeague({ ...creds, views: ROSTER_VIEWS, scoringPeriodId: raw.scoringPeriodId, matchupPeriodId: week }).catch(() => null),
    fetchNflGames({ week: raw.scoringPeriodId, season: creds.season }).catch(() => null),
    loadFutureRosters(creds, week).catch(() => new Map()),
  ]);

  const data = assembleScoreboard({ raw, rosterRaw, nflRaw, futureRosters });
  data.fetchedAt = new Date().toISOString();
  return { body: JSON.stringify(data), ttl: data.gameActive ? LIVE_CACHE_SECONDS : IDLE_CACHE_SECONDS };
}

export async function onRequestGet({ request, env, waitUntil }) {
  const leagueId = env.LEAGUE_ID || DEFAULT_LEAGUE_ID;
  const season = env.SEASON || DEFAULT_SEASON;
  const key = `${leagueId}:${season}`;
  const now = Date.now();

  if (memo && memo.key === key && memo.expires > now) return json(memo.body);

  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(new URL(`/__espn-cache/${key}`, request.url).toString());
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const body = await hit.text();
        memo = { key, expires: now + LIVE_CACHE_SECONDS * 1000, body };
        return json(body);
      }
    } catch {
      /* cache unavailable; fall through */
    }
  }

  try {
    if (!inflight || inflight.key !== key) {
      inflight = { key, promise: load(env) };
      inflight.promise.finally(() => {
        if (inflight && inflight.key === key) inflight = null;
      }).catch(() => {});
    }
    const { body, ttl } = await inflight.promise;
    memo = { key, expires: Date.now() + ttl * 1000, body };
    if (cache) {
      const put = cache
        .put(cacheKey, new Response(body, { headers: { "Cache-Control": `max-age=${ttl}` } }))
        .catch(() => {});
      if (waitUntil) waitUntil(put);
    }
    return json(body);
  } catch (err) {
    const e = err instanceof EspnError ? err : new EspnError("Something went wrong loading scores.");
    return json(JSON.stringify({ error: e.message, code: e.code, diagnostics: e.diagnostics }), e.status);
  }
}
