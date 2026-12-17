// Fetches league data from ESPN's fantasy football API and reduces it to the
// small shape the scoreboard needs. Shared by the Cloudflare Pages Function
// and the local dev server.

import { LEAGUE_RECORDS } from "./records.js";

const ESPN_BASE = "https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons";
const VIEWS = ["mTeam", "mMatchupScore", "mScoreboard", "mSettings", "mStatus"];

export function leagueUrl(leagueId, season, { views = VIEWS, scoringPeriodId } = {}) {
  const params = views.map((v) => `view=${v}`);
  if (scoringPeriodId != null) params.push(`scoringPeriodId=${encodeURIComponent(scoringPeriodId)}`);
  return `${ESPN_BASE}/${encodeURIComponent(season)}/segments/0/leagues/${encodeURIComponent(leagueId)}?${params.join("&")}`;
}

export class EspnError extends Error {
  constructor(message, { status = 502, code = "espn_error", diagnostics } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.diagnostics = diagnostics;
  }
}

// Cleans up common copy-paste mistakes: whitespace, surrounding quotes, and a
// leading "espn_s2=" / "SWID=" name.
function cleanSecret(value, name) {
  let s = String(value ?? "").trim();
  s = s.replace(new RegExp(`^${name}\\s*[=:]\\s*`, "i"), "");
  s = s.replace(/;$/, "").trim();
  s = s.replace(/^["']+|["']+$/g, "").trim();
  return s;
}

// espn_s2 must be URL-encoded exactly as the browser stores it (it contains
// %2B, %2F, %3D). Some dev tools show it decoded; re-encode in that case.
export function normalizeEspnS2(value) {
  const s = cleanSecret(value, "espn_s2");
  if (!s.includes("%") && /[+/=\s]/.test(s)) return encodeURIComponent(s.replace(/\s+/g, ""));
  return s.replace(/\s+/g, "");
}

// SWID must include its curly braces; accept it with or without them.
export function normalizeSwid(value) {
  const s = cleanSecret(value, "swid").replace(/\s+/g, "");
  if (!s) return "";
  return s.startsWith("{") ? s : `{${s.replace(/[{}]/g, "")}}`;
}

const GUID = /^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/i;

// Facts about the configured cookies that help explain a rejection without
// revealing their values.
function describeCookies(espnS2, swid) {
  return {
    espnS2Set: Boolean(espnS2),
    espnS2Length: espnS2.length,
    swidSet: Boolean(swid),
    swidLooksValid: GUID.test(swid),
  };
}

// views / scoringPeriodId / matchupPeriodId are optional; they are used to
// fetch starting lineups for one week.
export async function fetchLeague(
  { leagueId, season, espnS2, swid, views, scoringPeriodId, matchupPeriodId },
  fetchImpl = fetch
) {
  if (!leagueId || !season) {
    throw new EspnError("League ID or season is not configured.", { status: 500, code: "config" });
  }
  const s2 = normalizeEspnS2(espnS2);
  const sw = normalizeSwid(swid);
  const cookies = describeCookies(s2, sw);

  if (!s2 || !sw) {
    throw new EspnError(
      "The ESPN_S2 and/or ESPN_SWID secrets are not set on the server, or the site was not redeployed after adding them.",
      { status: 500, code: "missing_secrets", diagnostics: cookies }
    );
  }

  const headers = {
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (compatible; league-scoreboard/1.0)",
    Cookie: `espn_s2=${s2}; SWID=${sw}`,
  };
  if (matchupPeriodId != null) {
    headers["X-Fantasy-Filter"] = JSON.stringify({ schedule: { filterMatchupPeriodIds: { value: [matchupPeriodId] } } });
  }

  let res;
  try {
    res = await fetchImpl(leagueUrl(leagueId, season, { views, scoringPeriodId }), { headers, redirect: "manual" });
  } catch {
    throw new EspnError("Could not reach ESPN. Try again in a moment.", { code: "network" });
  }
  const diagnostics = { ...cookies, espnStatus: res.status };

  if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
    throw new EspnError(
      "ESPN rejected the login. The league owner needs to update the ESPN cookies.",
      { code: "auth", diagnostics }
    );
  }
  if (res.status === 403) {
    throw new EspnError(
      "ESPN refused the request (403). Either the cookies are wrong or ESPN is blocking the server.",
      { code: "forbidden", diagnostics }
    );
  }
  if (res.status === 404) {
    throw new EspnError("ESPN could not find this league or season.", { code: "not_found", diagnostics });
  }
  if (!res.ok) {
    throw new EspnError(`ESPN returned an error (${res.status}). Try again in a moment.`, { diagnostics });
  }

  try {
    return await res.json();
  } catch {
    // ESPN serves an HTML login page instead of JSON when cookies are bad.
    throw new EspnError(
      "ESPN rejected the login. The league owner needs to update the ESPN cookies.",
      { code: "auth", diagnostics: { ...diagnostics, nonJson: true } }
    );
  }
}

export const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const round2 = (v) => (v == null ? null : Math.round(v * 100) / 100);

function teamName(t) {
  if (t.name && String(t.name).trim()) return String(t.name).trim();
  const joined = [t.location, t.nickname].filter(Boolean).join(" ").trim();
  return joined || t.abbrev || `Team ${t.id}`;
}

// A team's live score and projection for the current matchup period, read from
// its own side of the schedule entry. Opponents are never included.
function weekScores(schedule, matchupPeriodId) {
  const byTeam = new Map();
  for (const m of schedule || []) {
    if (m.matchupPeriodId !== matchupPeriodId) continue;
    for (const side of [m.home, m.away]) {
      if (!side || side.teamId == null) continue;
      byTeam.set(side.teamId, {
        points: num(side.totalPointsLive) ?? num(side.totalPoints),
        projected: num(side.totalProjectedPointsLive) ?? num(side.totalProjectedPoints),
      });
    }
  }
  return byTeam;
}

// The Splooge fest weeks (ESPN matchup periods) whose points are totaled.
export const FEST_WEEKS = [12, 13, 14];

// Final score of each team for a finished week.
function finalScores(schedule, matchupPeriodId) {
  const byTeam = new Map();
  for (const m of schedule || []) {
    if (m.matchupPeriodId !== matchupPeriodId) continue;
    for (const side of [m.home, m.away]) {
      if (!side || side.teamId == null) continue;
      byTeam.set(side.teamId, num(side.totalPoints) ?? num(side.totalPointsLive));
    }
  }
  return byTeam;
}

// The current week (ESPN matchup period) of a league response.
export function currentWeekOf(raw) {
  return (raw.status && raw.status.currentMatchupPeriod) ?? raw.scoringPeriodId ?? null;
}

// Fest weeks after the current one, whose projections come from rosters.
export function futureFestWeeks(currentWeek, weeks = FEST_WEEKS) {
  if (currentWeek == null || currentWeek < weeks[0]) return [];
  return weeks.filter((w) => w > currentWeek);
}

// ---- Score spreads and lineups -------------------------------------------

// How widely a player's score varies around his projection, by ESPN position
// id: standard deviation = cv x projection, but at least `min`. Starting
// estimates; tune here if the playoff odds look too confident or too loose.
export const POSITION_SPREAD = {
  1: { cv: 0.48, min: 5 }, // QB
  2: { cv: 0.66, min: 3.5 }, // RB
  3: { cv: 0.72, min: 3.5 }, // WR
  4: { cv: 0.72, min: 3 }, // TE
  5: { cv: 0.54, min: 3.5 }, // K
  16: { cv: 0.84, min: 3.5 }, // D/ST
};
const DEFAULT_SPREAD = { cv: 0.66, min: 3.5 };

export function playerSd(positionId, projected) {
  if (projected == null || projected <= 0) return 0; // out, on bye, or no projection
  const s = POSITION_SPREAD[positionId] || DEFAULT_SPREAD;
  return Math.max(s.min, s.cv * projected);
}

export function projectionFor(player, scoringPeriodId) {
  const st = (player.stats || []).find(
    (x) => x.statSourceId === 1 && x.scoringPeriodId === scoringPeriodId && (x.statSplitTypeId == null || x.statSplitTypeId === 1)
  );
  return num(st && st.appliedTotal);
}

// Picks a team's best lineup for a week by projection: each starting slot
// (from the league's lineupSlotCounts) gets the highest-projected unused
// player eligible for it, filling the most restrictive slots first. Players on
// IR are skipped. Without slot counts, the lineup as currently set is used.
export function bestLineup(entries, lineupSlotCounts, scoringPeriodId) {
  const players = entries
    .filter((e) => e.lineupSlotId !== 21)
    .map((e) => {
      const p = (e.playerPoolEntry || {}).player || {};
      return {
        id: p.id ?? e.playerId,
        positionId: p.defaultPositionId,
        eligible: p.eligibleSlots || [],
        projected: projectionFor(p, scoringPeriodId) ?? 0,
        slot: e.lineupSlotId,
      };
    });
  const slots = [];
  for (const [slot, count] of Object.entries(lineupSlotCounts || {})) {
    const id = Number(slot);
    if (NON_STARTER_SLOTS.has(id)) continue;
    for (let i = 0; i < count; i++) slots.push(id);
  }
  if (!slots.length) return players.filter((p) => !NON_STARTER_SLOTS.has(p.slot));
  const candidates = (slot) => players.filter((p) => p.eligible.includes(slot)).length;
  slots.sort((a, b) => candidates(a) - candidates(b));
  const used = new Set();
  const starters = [];
  for (const slot of slots) {
    let best = null;
    for (const p of players) {
      if (used.has(p) || !p.eligible.includes(slot)) continue;
      if (!best || p.projected > best.projected) best = p;
    }
    if (best) {
      used.add(best);
      starters.push(best);
    }
  }
  return starters;
}

// Each team's projected score for a future week, as { mean, variance }: its
// best lineup's projections, from a league response with view=mRoster and
// scoringPeriodId set to that week. Teams without projections are left out.
export function weekProjections(rosterRaw, scoringPeriodId, lineupSlotCounts) {
  const byTeam = new Map();
  for (const t of rosterRaw.teams || []) {
    const entries = (t.roster && t.roster.entries) || [];
    const starters = bestLineup(entries, lineupSlotCounts, scoringPeriodId);
    if (!starters.some((p) => p.projected > 0)) continue;
    let mean = 0;
    let variance = 0;
    for (const p of starters) {
      mean += p.projected;
      variance += playerSd(p.positionId, p.projected) ** 2;
    }
    byTeam.set(t.id, { mean: round2(mean), variance });
  }
  return byTeam;
}

// Adds each team's fest totals:
// - totalPoints: finished fest weeks' final scores plus the current week's
//   live score.
// - totalProjected: the projection for all fest weeks: finished weeks' finals,
//   the current week's live projection, and each future week's projection
//   from `future` (Map of week → Map of team id → projected points; a missing
//   projection counts as 0).
// Before the fest both are null.
export function addFestTotals(teams, schedule, currentWeek, weeks = FEST_WEEKS, future = new Map()) {
  const counted = weeks.filter((w) => currentWeek != null && w <= currentWeek);
  if (!counted.length) {
    teams.forEach((t) => Object.assign(t, { totalPoints: null, totalProjected: null }));
    return teams;
  }
  const finals = new Map(counted.filter((w) => w < currentWeek).map((w) => [w, finalScores(schedule, w)]));
  for (const t of teams) {
    let past = 0;
    for (const scores of finals.values()) past += scores.get(t.id) ?? 0;
    const live = counted.includes(currentWeek);
    let ahead = 0;
    for (const w of weeks) {
      if (w <= currentWeek) continue;
      const f = future.get(w) && future.get(w).get(t.id);
      ahead += f == null ? 0 : typeof f === "number" ? f : f.mean;
    }
    t.totalPoints = round2(past + (live ? t.points ?? 0 : 0));
    t.totalProjected = round2(past + (live ? t.projected ?? t.points ?? 0 : 0) + ahead);
  }
  return teams;
}

export const nameKey = (name) =>
  String(name).normalize("NFKC").replace(/[\u2018\u2019\u02BC`]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();

// Map of team name → { wins, losses, ties, pct, standing } from LEAGUE_RECORDS.
function recordOverrides(list) {
  const map = new Map();
  list.forEach(([name, record], i) => {
    const [wins = 0, losses = 0, ties = 0] = String(record).split("-").map(Number);
    const games = wins + losses + ties;
    map.set(nameKey(name), { wins, losses, ties, pct: games ? (wins + ties / 2) / games : null, standing: i + 1 });
  });
  return map;
}

// Standings from the custom records: by win %, then (same record) by fest
// total points so far, then by the order of the records list.
export function rankStandings(teams) {
  const pct = (t) => t.pct ?? (t.wins + t.losses + t.ties ? (t.wins + t.ties / 2) / (t.wins + t.losses + t.ties) : 0);
  [...teams]
    .sort(
      (a, b) =>
        pct(b) - pct(a) ||
        (b.totalPoints ?? -Infinity) - (a.totalPoints ?? -Infinity) ||
        (a.standing ?? 99) - (b.standing ?? 99)
    )
    .forEach((t, i) => { t.standing = i + 1; });
  return teams;
}

// future: optional Map of future fest week → Map of team id → { mean, variance }.
export function buildScoreboard(raw, records = LEAGUE_RECORDS, future = new Map()) {
  const overrides = recordOverrides(records);
  const week = currentWeekOf(raw);
  const scores = weekScores(raw.schedule, week);
  let customApplied = false;

  const teams = (raw.teams || []).map((t) => {
    const overall = (t.record && t.record.overall) || {};
    const s = scores.get(t.id) || {};
    const standing = num(t.playoffSeed) || num(t.rankCalculatedFinal) || num(t.currentProjectedRank);
    const custom = overrides.get(nameKey(teamName(t)));
    if (custom) customApplied = true;
    return {
      id: t.id,
      name: teamName(t),
      abbrev: t.abbrev || "",
      logo: typeof t.logo === "string" && /^https?:\/\//.test(t.logo) ? t.logo : null,
      standing: custom ? custom.standing : standing || null,
      wins: custom ? custom.wins : num(overall.wins) ?? 0,
      losses: custom ? custom.losses : num(overall.losses) ?? 0,
      ties: custom ? custom.ties : num(overall.ties) ?? 0,
      pct: custom ? custom.pct : num(overall.percentage),
      points: round2(s.points ?? null),
      projected: round2(s.projected ?? null),
    };
  });

  addFestTotals(teams, raw.schedule, week, FEST_WEEKS, future);
  if (customApplied) rankStandings(teams);

  return {
    leagueName: (raw.settings && raw.settings.name) || "Fantasy League",
    season: raw.seasonId ?? null,
    week,
    teams,
  };
}

// ---- Active players -------------------------------------------------------

// ESPN's public NFL scoreboard (no login). Used to tell which NFL games are in
// progress, since fantasy roster data has no "game in progress" flag.
const NFL_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard";
export const ROSTER_VIEWS = ["mMatchupScore", "mScoreboard"];
export const NON_STARTER_SLOTS = new Set([20, 21]); // 20 = bench, 21 = IR

// With week (and season) set, asks for that regular-season week, so the NFL
// games always match the fantasy week even when ESPN's default view has
// already moved on or not yet caught up.
export function nflScoreboardUrl({ week, season } = {}) {
  if (week == null) return NFL_SCOREBOARD;
  const params = new URLSearchParams({ seasontype: "2", week: String(week) });
  if (season != null) params.set("dates", String(season));
  return `${NFL_SCOREBOARD}?${params}`;
}

export async function fetchNflGames({ week, season } = {}, fetchImpl = fetch) {
  const res = await fetchImpl(nflScoreboardUrl({ week, season }), { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`NFL scoreboard returned ${res.status}`);
  return res.json();
}

// Map of NFL team id (same ids as fantasy proTeamId) → "pre" | "in" | "post".
export function gameStates(nflRaw) {
  const states = new Map();
  for (const ev of (nflRaw && nflRaw.events) || []) {
    const comp = (ev.competitions || [])[0] || {};
    const state = (comp.status && comp.status.type && comp.status.type.state) || (ev.status && ev.status.type && ev.status.type.state);
    for (const c of comp.competitors || []) {
      if (c.team && c.team.id != null) states.set(String(c.team.id), state);
    }
  }
  return states;
}

// Seconds left in a quarter from ESPN's status: `clock` (seconds) or
// `displayClock` ("7:32").
function clockSeconds(status) {
  if (typeof status.clock === "number" && Number.isFinite(status.clock)) return status.clock;
  const m = /^(\d+):(\d{2})/.exec(String(status.displayClock || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

// Fraction of regulation (4 x 15 minutes) left in a game, from 1 at kickoff to
// 0 at the end of the 4th quarter. Overtime counts as 0.
export function fractionRemaining(period, clock) {
  if (!period || period < 1) return 1;
  if (period > 4) return 0;
  return Math.max(0, Math.min(1, ((4 - period) * 900 + clock) / 3600));
}

// Map of NFL team id → fraction of its game remaining, for games in progress.
export function gameRemaining(nflRaw) {
  const remaining = new Map();
  for (const ev of (nflRaw && nflRaw.events) || []) {
    const comp = (ev.competitions || [])[0] || {};
    const status = comp.status || ev.status || {};
    const state = status.type && status.type.state;
    if (state !== "in") continue;
    const frac = fractionRemaining(Number(status.period), clockSeconds(status));
    for (const c of comp.competitors || []) {
      if (c.team && c.team.id != null) remaining.set(String(c.team.id), frac);
    }
  }
  return remaining;
}

// Live projection: points so far plus the pregame projection scaled by the
// share of the game still to play (ESPN's approach for in-game projections).
//
// Defenses (D/ST) work the other way: they start each game at
// DST_START_POINTS and mostly lose points as points are allowed. So the share
// of the game left scales the projected change from that start:
//   live = points - (DST_START_POINTS - pregame) x remaining
// e.g. 11 points after the 1st quarter, projected 6: 11 - (10 - 6) x 0.75 = 8.
// This only applies while the game is in progress (remaining is known).
export const DST_POSITION_ID = 16;
export const DST_START_POINTS = 10;

export function liveProjection(points, pregame, remaining, positionId = null) {
  if (pregame == null) return null;
  if (remaining == null) return pregame;
  if (positionId === DST_POSITION_ID) return (points ?? 0) - (DST_START_POINTS - pregame) * remaining;
  return (points ?? 0) + pregame * remaining;
}

// The next kickoff among games that haven't started: { kickoff (ISO time),
// teams (Set of NFL team ids playing at that time) }, or null if none.
// Games sharing the earliest kickoff time (e.g. Sunday 1 PM ET) all count.
export function nextKickoff(nflRaw) {
  let earliest = null;
  const games = [];
  for (const ev of (nflRaw && nflRaw.events) || []) {
    const comp = (ev.competitions || [])[0] || {};
    const status = comp.status || ev.status || {};
    if (!status.type || status.type.state !== "pre") continue;
    const time = Date.parse(comp.date || ev.date);
    if (!Number.isFinite(time)) continue;
    games.push({ time, comp });
    if (earliest == null || time < earliest) earliest = time;
  }
  if (earliest == null) return null;
  const teams = new Set();
  for (const g of games) {
    if (g.time !== earliest) continue;
    for (const c of g.comp.competitors || []) if (c.team && c.team.id != null) teams.add(String(c.team.id));
  }
  return { kickoff: new Date(earliest).toISOString(), teams };
}

// True when the league data already includes starting lineups for the week.
export function hasRosters(raw, matchupPeriodId) {
  return (raw.schedule || []).some(
    (m) =>
      m.matchupPeriodId === matchupPeriodId &&
      [m.home, m.away].some((s) => s && s.rosterForCurrentScoringPeriod && (s.rosterForCurrentScoringPeriod.entries || []).length)
  );
}

function shortName(team) {
  if (team.abbrev) return team.abbrev;
  return team.name.split(/\s+/).map((w) => w[0]).join("").slice(0, 4).toUpperCase();
}

// Starters whose NFL game is in progress, with this week's score and ESPN
// projection, and the abbreviation of the fantasy team they play for.
// remaining: optional map from gameRemaining(); when given, Projected is the
// live projection instead of the pregame one.
export function buildActivePlayers(rosterRaw, teams, states, scoringPeriodId, matchupPeriodId, remaining = new Map()) {
  return lineupPlayers(rosterRaw, teams, (team) => states.get(team) === "in", scoringPeriodId, matchupPeriodId, remaining);
}

// Starters whose NFL team is in `next.teams` (from nextKickoff): the players
// in the next game or games. Scores are 0 and Projected is the pregame value.
export function buildUpcomingPlayers(rosterRaw, teams, next, scoringPeriodId, matchupPeriodId) {
  if (!next) return [];
  return lineupPlayers(rosterRaw, teams, (team) => next.teams.has(team), scoringPeriodId, matchupPeriodId, new Map(), {
    notStarted: true,
  });
}

// Starters (not bench or IR) for the week whose NFL team passes include(id).
// notStarted: their games haven't kicked off, so their points are 0 (ESPN's
// appliedStatTotal can hold an older game's points at that point).
function lineupPlayers(rosterRaw, teams, include, scoringPeriodId, matchupPeriodId, remaining = new Map(), { notStarted = false } = {}) {
  const abbrevs = new Map(teams.map((t) => [t.id, shortName(t)]));
  const players = [];
  for (const m of rosterRaw.schedule || []) {
    if (m.matchupPeriodId !== matchupPeriodId) continue;
    for (const side of [m.home, m.away]) {
      if (!side || !side.rosterForCurrentScoringPeriod) continue;
      for (const entry of side.rosterForCurrentScoringPeriod.entries || []) {
        if (NON_STARTER_SLOTS.has(entry.lineupSlotId)) continue;
        const pool = entry.playerPoolEntry || {};
        const p = pool.player || {};
        if (!include(String(p.proTeamId))) continue;
        const stats = p.stats || [];
        const stat = (source) =>
          stats.find(
            (st) => st.statSourceId === source && st.scoringPeriodId === scoringPeriodId && (st.statSplitTypeId == null || st.statSplitTypeId === 1)
          );
        const actual = stat(0);
        const proj = stat(1);
        const points = notStarted ? 0 : num(actual && actual.appliedTotal) ?? num(pool.appliedStatTotal) ?? 0;
        const pregame = num(proj && proj.appliedTotal);
        players.push({
          id: p.id ?? entry.playerId ?? null,
          name: p.fullName || "Unknown player",
          teamId: side.teamId,
          teamAbbrev: abbrevs.get(side.teamId) || "",
          points: round2(points),
          projected: round2(liveProjection(points, pregame, remaining.get(String(p.proTeamId)), p.defaultPositionId)),
          pregameProjected: round2(pregame),
        });
      }
    }
  }
  return players;
}

// ---- Playoff odds ---------------------------------------------------------

export const LAST_REGULAR_WEEK = 14;
export const PLAYOFF_SPOTS = 6;

// Score distribution for the week in progress, per team: points already
// scored are locked in; what's left of each starter's game varies around his
// projection for the remaining share of the game.
export function liveWeekDistribution(rosterRaw, matchupPeriodId, scoringPeriodId, states, remaining) {
  const byTeam = new Map();
  for (const m of rosterRaw.schedule || []) {
    if (m.matchupPeriodId !== matchupPeriodId) continue;
    for (const side of [m.home, m.away]) {
      if (!side || !side.rosterForCurrentScoringPeriod) continue;
      let mean = 0;
      let variance = 0;
      for (const entry of side.rosterForCurrentScoringPeriod.entries || []) {
        if (NON_STARTER_SLOTS.has(entry.lineupSlotId)) continue;
        const pool = entry.playerPoolEntry || {};
        const p = pool.player || {};
        const stats = p.stats || [];
        const actual = stats.find(
          (x) => x.statSourceId === 0 && x.scoringPeriodId === scoringPeriodId && (x.statSplitTypeId == null || x.statSplitTypeId === 1)
        );
        const points = num(actual && actual.appliedTotal) ?? num(pool.appliedStatTotal) ?? 0;
        const projected = projectionFor(p, scoringPeriodId) ?? 0;
        const team = String(p.proTeamId);
        const state = states.get(team);
        const left = state === "post" ? 0 : state === "in" ? remaining.get(team) ?? 1 : 1;
        if (state === "in") mean += liveProjection(points, projected, left, p.defaultPositionId);
        else if (state === "post") mean += points;
        else mean += projected; // not started: the pregame projection
        variance += playerSd(p.defaultPositionId, projected) ** 2 * left;
      }
      byTeam.set(side.teamId, { mean, variance });
    }
  }
  return byTeam;
}

// Rough spread for a team score when player detail is missing.
export const fallbackVariance = (mean) => (0.18 * (mean || 0)) ** 2;

// Inputs for the browser's playoff simulation (public/playoff.js):
// - teams: record so far, fest points already locked in, and a seed (current
//   standing) for the last tiebreak;
// - weeks: each week left through LAST_REGULAR_WEEK, with each team's score
//   distribution { id, mean, sd }.
// Weeks already in the records (wins + losses + ties) aren't simulated again.
export function buildPlayoffInputs({ teams, raw, week, live, future = new Map() }) {
  const played = Math.max(0, ...teams.map((t) => t.wins + t.losses + t.ties));
  const first = played + 1;
  const simWeeks = [];
  for (let w = first; w <= LAST_REGULAR_WEEK; w++) simWeeks.push(w);

  const festBase = new Map(teams.map((t) => [t.id, 0]));
  for (const w of FEST_WEEKS) {
    if (w >= first || week == null || w > week) continue;
    const finals = w < week ? finalScores(raw.schedule, w) : new Map(teams.map((t) => [t.id, t.points ?? 0]));
    for (const t of teams) festBase.set(t.id, festBase.get(t.id) + (finals.get(t.id) ?? 0));
  }

  const weeks = simWeeks.map((w) => {
    let dist;
    if (week != null && w < week) {
      const finals = finalScores(raw.schedule, w);
      dist = (t) => ({ mean: finals.get(t.id) ?? 0, variance: 0 });
    } else if (w === week) {
      // Mean: ESPN's live team projection (the PROJ column), which already
      // includes points scored. Spread: from the starters still to play; if the
      // player data has none (e.g. projections missing before kickoff), a
      // team-level spread on the points still to come.
      dist = (t) => {
        const l = live && live.get(t.id);
        const mean = t.projected ?? (l ? l.mean : t.points ?? 0);
        const toCome = Math.max(0, mean - (t.points ?? 0));
        const variance = l && l.variance > 0 ? l.variance : fallbackVariance(toCome);
        return { mean, variance };
      };
    } else {
      const f = future.get(w);
      dist = (t) => {
        const d = f && f.get(t.id);
        if (d && d.mean > 0 && d.variance > 0) return d;
        return { mean: t.projected ?? 0, variance: fallbackVariance(t.projected) };
      };
    }
    const finite = (v) => (Number.isFinite(v) ? v : 0);
    return {
      week: w,
      fest: FEST_WEEKS.includes(w),
      // Only a finished week counts as decided; a week with no spread is not.
      decided: week != null && w < week,
      teams: teams.map((t) => {
        const d = dist(t);
        return { id: t.id, mean: round2(finite(d.mean)), sd: round2(finite(Math.sqrt(d.variance))) };
      }),
    };
  });

  return {
    spots: PLAYOFF_SPOTS,
    weeks,
    teams: teams.map((t) => ({
      id: t.id,
      wins: t.wins,
      losses: t.losses,
      ties: t.ties,
      fest: round2(festBase.get(t.id)),
      seed: t.standing ?? 99,
    })),
  };
}

// Builds the full API response from ESPN responses. Used by the Pages
// Function and the local dev server so both run the same code.
// - raw: main league response; rosterRaw: league response with this week's
//   lineups (or null); nflRaw: NFL scoreboard (or null);
// - futureRosters: Map of future fest week → league response with view=mRoster.
export function assembleScoreboard({ raw, rosterRaw = null, nflRaw = null, futureRosters = new Map(), records }) {
  const week = currentWeekOf(raw);
  const slotCounts = raw.settings && raw.settings.rosterSettings && raw.settings.rosterSettings.lineupSlotCounts;
  const future = new Map();
  for (const [w, r] of futureRosters) {
    const proj = weekProjections(r, w, slotCounts);
    if (proj.size) future.set(w, proj);
  }
  const data = buildScoreboard(raw, records, future);

  let live = null;
  if (rosterRaw && nflRaw) {
    const states = gameStates(nflRaw);
    const remaining = gameRemaining(nflRaw);
    const sp = rosterRaw.scoringPeriodId ?? raw.scoringPeriodId;
    data.gameActive = [...states.values()].includes("in");
    data.activePlayers = buildActivePlayers(rosterRaw, data.teams, states, sp, week, remaining);
    // With no game in progress: the starters in the next game(s) instead.
    const next = data.gameActive ? null : nextKickoff(nflRaw);
    data.upcomingKickoff = next ? next.kickoff : null;
    data.upcomingPlayers = data.gameActive ? [] : buildUpcomingPlayers(rosterRaw, data.teams, next, sp, week);
    live = liveWeekDistribution(rosterRaw, week, sp, states, remaining);
  } else {
    data.activePlayers = null;
    data.upcomingPlayers = null;
    data.upcomingKickoff = null;
    data.gameActive = null;
    data.playersError = "Live player data is unavailable right now. Try refreshing in a moment.";
  }
  data.playoff = buildPlayoffInputs({ teams: data.teams, raw, week, live, future });
  data.phase = "splooge";
  return data;
}
