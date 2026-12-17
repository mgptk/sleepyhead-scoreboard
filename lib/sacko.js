// The Sacko: the tournament for the teams that missed the playoffs.
//
// Weeks 15–17. In weeks 15 and 16 the non-playoff teams all compete against
// each other on total points; the two lowest 15+16 totals go to the Sacko
// Bowl, a head-to-head game in week 17 whose loser "wins" the Sacko (last
// place). The other teams are ranked by their 15–17 total (most points = 7th).
//
// Teams that missed the playoffs may have no ESPN matchups in these weeks, so
// every team score here is computed from the team's starting lineup for that
// week (view=mRoster with scoringPeriodId set), not from ESPN's matchups.

import {
  NON_STARTER_SLOTS,
  PLAYOFF_SPOTS,
  buildActivePlayers,
  buildScoreboard,
  buildUpcomingPlayers,
  fallbackVariance,
  gameRemaining,
  gameStates,
  liveProjection,
  nameKey,
  nextKickoff,
  num,
  playerSd,
  projectionFor,
  round2,
  weekProjections,
} from "./espn.js";
import { SACKO_ADJUSTMENTS, SACKO_TEAMS } from "./records.js";

export const SACKO_WEEKS = [15, 16, 17];
export const SACKO_STAGE1_WEEKS = [15, 16]; // their total decides the Sacko Bowl; it's the view's Total
export const SACKO_BOWL_SPOTS = 2;

// "sacko" from the first Sacko week on, otherwise "splooge" (the regular
// season and Splooge Fest view). `override` ("splooge" or "sacko", e.g. from a
// PHASE setting) wins when given.
export function phaseFor(scoringPeriodId, override) {
  if (override === "splooge" || override === "sacko") return override;
  return scoringPeriodId != null && scoringPeriodId >= SACKO_WEEKS[0] ? "sacko" : "splooge";
}

function actualFor(player, scoringPeriodId) {
  const st = (player.stats || []).find(
    (x) => x.statSourceId === 0 && x.scoringPeriodId === scoringPeriodId && (x.statSplitTypeId == null || x.statSplitTypeId === 1)
  );
  return num(st && st.appliedTotal);
}

const starters = (team) =>
  ((team.roster && team.roster.entries) || []).filter((e) => !NON_STARTER_SLOTS.has(e.lineupSlotId));

// Each team's score for a scoring period from its starting lineup, as a Map of
// team id → { points, projected, variance }:
// - points: the starters' actual points;
// - projected: live projection per starter (games in progress use
//   liveProjection, finished games their points, games not started their
//   pregame projection);
// - variance: spread still to come, for the simulation.
// Without NFL game data (states null), projected is the starters' points
// plus pregame projections for those without points yet.
export function rosterWeekScores(rosterRaw, scoringPeriodId, states = null, remaining = new Map()) {
  const byTeam = new Map();
  for (const t of (rosterRaw && rosterRaw.teams) || []) {
    let points = 0;
    let projected = 0;
    let variance = 0;
    for (const e of starters(t)) {
      const p = (e.playerPoolEntry || {}).player || {};
      const actual = actualFor(p, scoringPeriodId) ?? 0;
      const pregame = projectionFor(p, scoringPeriodId) ?? 0;
      points += actual;
      const team = String(p.proTeamId);
      const state = states ? states.get(team) : null;
      if (state === "post") {
        projected += actual;
      } else if (state === "in") {
        const left = remaining.get(team) ?? 1;
        projected += liveProjection(actual, pregame, left, p.defaultPositionId);
        variance += playerSd(p.defaultPositionId, pregame) ** 2 * left;
      } else if (state === "pre") {
        projected += pregame;
        variance += playerSd(p.defaultPositionId, pregame) ** 2;
      } else {
        projected += actual || pregame;
        if (!actual) variance += playerSd(p.defaultPositionId, pregame) ** 2;
      }
    }
    byTeam.set(t.id, { points: round2(points), projected: round2(projected), variance });
  }
  return byTeam;
}

// The current week's mRoster response in the shape the Active Players code
// reads (one schedule entry per team), limited to the given team ids.
// appliedStatTotal is dropped: in mRoster data it isn't this week's total (it
// can be an older game's points), so only this week's stats are used.
export function rosterAsSchedule(rosterRaw, scoringPeriodId, teamIds) {
  return {
    scoringPeriodId,
    schedule: ((rosterRaw && rosterRaw.teams) || [])
      .filter((t) => teamIds.has(t.id))
      .map((t) => ({
        matchupPeriodId: scoringPeriodId,
        home: {
          teamId: t.id,
          rosterForCurrentScoringPeriod: {
            entries: ((t.roster && t.roster.entries) || []).map((e) => {
              const { appliedStatTotal, ...pool } = e.playerPoolEntry || {};
              return { ...e, playerPoolEntry: pool };
            }),
          },
        },
      })),
  };
}

// The Sacko teams: those named in `names` (SACKO_TEAMS in lib/records.js),
// matched by name like the records. If none match (or none are listed),
// everyone below the top PLAYOFF_SPOTS in the standings.
export function sackoTeamIds(teams, names = SACKO_TEAMS) {
  const wanted = new Set((names || []).map(nameKey));
  const named = teams.filter((t) => wanted.has(nameKey(t.name)));
  if (named.length) return new Set(named.map((t) => t.id));
  return new Set(
    [...teams].sort((a, b) => (a.standing ?? 99) - (b.standing ?? 99)).slice(PLAYOFF_SPOTS).map((t) => t.id)
  );
}

// Builds the API response for the Sacko view.
// - raw: main league response; nflRaw: NFL scoreboard (or null);
// - rosters: Map of scoring period → mRoster response, for every Sacko week up
//   to and including the current one, and later ones for projections.
export function assembleSacko({ raw, nflRaw = null, rosters = new Map(), records, sackoTeams, adjustments = SACKO_ADJUSTMENTS }) {
  const sp = raw.scoringPeriodId;
  const slotCounts = raw.settings && raw.settings.rosterSettings && raw.settings.rosterSettings.lineupSlotCounts;
  const data = buildScoreboard(raw, records);
  const ids = sackoTeamIds(data.teams, sackoTeams);
  // Listed names with no matching ESPN team (e.g. after a rename).
  const found = new Set(data.teams.filter((t) => ids.has(t.id)).map((t) => nameKey(t.name)));
  data.sackoUnmatched = (sackoTeams ?? SACKO_TEAMS).filter((n) => !found.has(nameKey(n)));
  const teams = data.teams.filter((t) => ids.has(t.id));

  const states = nflRaw ? gameStates(nflRaw) : null;
  const remaining = nflRaw ? gameRemaining(nflRaw) : new Map();

  // Per Sacko week: final scores (finished), live scores (current), or
  // best-lineup projections (later weeks).
  const weekData = new Map();
  for (const w of SACKO_WEEKS) {
    const r = rosters.get(w);
    if (!r) continue;
    if (w < sp) weekData.set(w, { kind: "final", scores: rosterWeekScores(r, w) });
    else if (w === sp) weekData.set(w, { kind: "live", scores: rosterWeekScores(r, w, states, remaining) });
    else weekData.set(w, { kind: "future", scores: weekProjections(r, w, slotCounts) });
  }

  // A team's distribution for week w: { mean, variance, decided }.
  const dist = (t, w) => {
    const wd = weekData.get(w);
    const s = wd && wd.scores.get(t.id);
    if (w < sp) return { mean: s ? s.points : 0, variance: 0, decided: true };
    if (w === sp) {
      const mean = s ? s.projected : t.projected ?? 0;
      const toCome = Math.max(0, mean - (s ? s.points : 0));
      const variance = s && s.variance > 0 ? s.variance : fallbackVariance(toCome);
      return { mean, variance, decided: false };
    }
    if (s && s.mean > 0) return { mean: s.mean, variance: s.variance, decided: false };
    const guess = t.projected ?? 0;
    return { mean: guess, variance: fallbackVariance(guess), decided: false };
  };

  // Starting adjustments (e.g. a penalty), by team name.
  const adjByName = new Map(Object.entries(adjustments || {}).map(([n, v]) => [nameKey(n), Number(v) || 0]));
  const adjOf = (t) => adjByName.get(nameKey(t.name)) ?? 0;

  const live = weekData.get(sp);
  for (const t of teams) {
    const s = live && live.kind === "live" ? live.scores.get(t.id) : null;
    t.points = s ? s.points : null;
    t.projected = s ? s.projected : null;
    // Totals over weeks 15 and 16 (the stage that decides the Sacko Bowl):
    // finished weeks + this week so far, and the projection for both weeks.
    let total = 0;
    let projectedTotal = 0;
    let any = false;
    for (const w of SACKO_STAGE1_WEEKS) {
      if (w > sp) {
        projectedTotal += dist(t, w).mean;
        continue;
      }
      any = true;
      const d = dist(t, w);
      if (w < sp) {
        total += d.mean;
        projectedTotal += d.mean;
      } else {
        total += t.points ?? 0;
        projectedTotal += d.mean;
      }
    }
    t.adjustment = adjOf(t);
    t.totalPoints = any ? round2(total + t.adjustment) : null;
    t.totalProjected = round2(projectedTotal + t.adjustment);
  }

  // Inputs for the browser's Sacko simulation (public/playoff.js).
  data.sacko = {
    count: SACKO_BOWL_SPOTS,
    teams: teams.map((t) => ({ id: t.id, seed: t.standing ?? 99, base: t.adjustment })),
    weeks: SACKO_STAGE1_WEEKS.map((w) => ({
      week: w,
      decided: w < sp,
      teams: teams.map((t) => {
        const d = dist(t, w);
        return { id: t.id, mean: round2(num(d.mean) ?? 0), sd: round2(Math.sqrt(num(d.variance) ?? 0)) };
      }),
    })),
  };

  // Active / Upcoming players: the Sacko teams' starters.
  const liveRoster = rosters.get(sp);
  if (liveRoster && states) {
    const rosterRaw = rosterAsSchedule(liveRoster, sp, ids);
    data.gameActive = [...states.values()].includes("in");
    data.activePlayers = buildActivePlayers(rosterRaw, teams, states, sp, sp, remaining);
    const next = data.gameActive ? null : nextKickoff(nflRaw);
    data.upcomingKickoff = next ? next.kickoff : null;
    data.upcomingPlayers = data.gameActive ? [] : buildUpcomingPlayers(rosterRaw, teams, next, sp, sp);
  } else {
    data.activePlayers = null;
    data.upcomingPlayers = null;
    data.upcomingKickoff = null;
    data.gameActive = states ? [...states.values()].includes("in") : null;
    data.playersError = "Live player data is unavailable right now. Try refreshing in a moment.";
  }

  data.phase = "sacko";
  data.week = sp;
  data.teams = teams;
  data.playoff = null;
  return data;
}
