import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  playerSd,
  bestLineup,
  weekProjections,
  liveWeekDistribution,
  buildPlayoffInputs,
  assembleScoreboard,
} from "../lib/espn.js";
import { simulatePlayoffs, formatOdds } from "../public/playoff.js";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

test("player spread by position, growing with the projection", () => {
  assert.equal(playerSd(1, 20), 8); // QB: 0.4 x 20
  assert.equal(playerSd(1, 5), 4); // QB minimum
  assert.equal(playerSd(3, 10), 6); // WR: 0.6 x 10
  assert.equal(playerSd(3, 0), 0); // out or on bye
  assert.equal(playerSd(99, 10), 5.5); // unknown position: default
});

test("best lineup fills restrictive slots first, then flex, skipping IR", () => {
  const p = (id, pos, eligible, projected, slot = 20) => ({
    lineupSlotId: slot,
    playerPoolEntry: { player: { id, defaultPositionId: pos, eligibleSlots: eligible, stats: [{ statSourceId: 1, scoringPeriodId: 14, appliedTotal: projected }] } },
  });
  const RB = [2, 23, 20], WR = [4, 23, 20], QB = [0, 20];
  const entries = [
    p(1, 1, QB, 18, 0),
    p(2, 2, RB, 0, 2), // starter on bye
    p(3, 2, RB, 12, 2),
    p(4, 2, RB, 14), // bench RB
    p(5, 3, WR, 11, 4),
    p(6, 3, WR, 9),
    p(7, 3, WR, 13), // bench WR
    p(8, 2, RB, 30, 21), // on IR: can't start
  ];
  const starters = bestLineup(entries, { 0: 1, 2: 2, 4: 1, 23: 1, 20: 4, 21: 1 }, 14);
  assert.deepEqual(starters.map((x) => x.id).sort(), [1, 3, 4, 5, 7]);
  const total = starters.reduce((a, x) => a + x.projected, 0);
  assert.equal(total, 18 + 14 + 12 + 13 + 11);
});

test("week projections use the best lineup from the sample week 14 rosters", () => {
  const raw = fixture("sample-league.json");
  const proj = weekProjections(fixture("sample-roster-14.json"), 14, raw.settings.rosterSettings.lineupSlotCounts);
  assert.equal(proj.size, 11);
  const t1 = proj.get(1);
  assert.ok(t1.mean > 0 && t1.variance > 0);
  // Team 1's starting RB is on bye (0) and a bench player is projected 19.5:
  // the best lineup includes the bench player.
  const asSet = weekProjections(fixture("sample-roster-14.json"), 14, undefined).get(1);
  assert.ok(t1.mean > asSet.mean);
});

test("live week: scored points are locked, the rest of each game varies", () => {
  const entry = (proTeamId, positionId, actual, projected, slot = 2) => ({
    lineupSlotId: slot,
    playerPoolEntry: { player: { proTeamId, defaultPositionId: positionId, stats: [
      { statSourceId: 0, scoringPeriodId: 13, appliedTotal: actual },
      { statSourceId: 1, scoringPeriodId: 13, appliedTotal: projected },
    ] } },
  });
  const raw = { schedule: [{ matchupPeriodId: 13, home: { teamId: 1, rosterForCurrentScoringPeriod: { entries: [
    entry(1, 3, 20, 10), // game over: 20 locked, no spread
    entry(2, 3, 5, 10), // halftime: 5 + 10 x 0.5
    entry(3, 3, 0, 10), // not started: full projection and spread
    entry(3, 3, 0, 10, 20), // bench: ignored
  ] } } }] };
  const states = new Map([["1", "post"], ["2", "in"], ["3", "pre"]]);
  const remaining = new Map([["2", 0.5]]);
  const d = liveWeekDistribution(raw, 13, 13, states, remaining).get(1);
  assert.equal(d.mean, 20 + 10 + 10);
  assert.equal(d.variance, 36 * 0.5 + 36); // WR sd 6 at 10 projected
});

test("simulated weeks come from games already in the records", () => {
  const team = (id, w, l, t, points, projected) => ({ id, wins: w, losses: l, ties: t, points, projected, standing: id });
  const raw = { schedule: [
    { matchupPeriodId: 12, home: { teamId: 1, totalPoints: 100 }, away: { teamId: 2, totalPoints: 80 } },
    { matchupPeriodId: 13, home: { teamId: 1, totalPoints: 90 }, away: { teamId: 2, totalPoints: 95 } },
  ] };
  const future = new Map([[14, new Map([[1, { mean: 110, variance: 400 }], [2, { mean: 100, variance: 225 }]])]]);
  const live = new Map([[1, { mean: 120, variance: 100 }], [2, { mean: 105, variance: 81 }]]);

  // Records through week 12, ESPN in week 13: simulate 13 (live) and 14.
  let inp = buildPlayoffInputs({ teams: [team(1, 9, 3, 0, 50, 120), team(2, 8, 4, 0, 40, 105)], raw, week: 13, live, future });
  assert.deepEqual(inp.weeks.map((w) => w.week), [13, 14]);
  assert.deepEqual(inp.weeks[0].teams[0], { id: 1, mean: 120, sd: 10 });
  assert.deepEqual(inp.weeks[1].teams[1], { id: 2, mean: 100, sd: 15 });
  assert.deepEqual(inp.teams.map((t) => t.fest), [100, 80]); // week 12 final locked in

  // Records updated through week 13 before ESPN moved on: only week 14 left.
  inp = buildPlayoffInputs({ teams: [team(1, 10, 3, 0, 90, 90), team(2, 8, 5, 0, 95, 95)], raw, week: 13, live, future });
  assert.deepEqual(inp.weeks.map((w) => w.week), [14]);
  assert.deepEqual(inp.teams.map((t) => t.fest), [190, 175]); // weeks 12 and 13

  // Records still through week 12 but ESPN already in week 14: week 13's
  // final is locked (no spread), week 14 is live.
  inp = buildPlayoffInputs({ teams: [team(1, 9, 3, 0, 0, 110), team(2, 8, 4, 0, 0, 100)], raw, week: 14, live, future });
  assert.deepEqual(inp.weeks.map((w) => [w.week, w.teams[0].mean, w.teams[0].sd]), [[13, 90, 0], [14, 120, 10]]);
  assert.equal(inp.spots, 6);
});

test("simulation: locked weeks give exact results; fest points break ties", () => {
  const teams = [1, 2, 3].map((id) => ({ id, wins: 5, losses: 5, ties: 0, fest: 0, seed: id }));
  // One locked week: 3 scores most (W), 2 median (T), 1 least (L). 2 spots.
  const week = { week: 14, fest: true, teams: [{ id: 1, mean: 80, sd: 0 }, { id: 2, mean: 90, sd: 0 }, { id: 3, mean: 100, sd: 0 }] };
  const { odds } = simulatePlayoffs({ spots: 2, teams, weeks: [week] }, { iterations: 50 });
  assert.deepEqual([...odds.values()], [0, 1, 1]);

  // Same record: higher fest total gets in.
  const tied = [
    { id: 1, wins: 6, losses: 6, ties: 0, fest: 300, seed: 2 },
    { id: 2, wins: 6, losses: 6, ties: 0, fest: 250, seed: 1 },
  ];
  const r = simulatePlayoffs({ spots: 1, teams: tied, weeks: [] });
  assert.equal(r.exact, true);
  assert.deepEqual([...r.odds.values()], [1, 0]);
});

test("simulation: odds are sensible, sum to the spots, and are repeatable", () => {
  const data = assembleScoreboard({
    raw: fixture("sample-league.json"),
    rosterRaw: fixture("sample-league.json"),
    nflRaw: fixture("sample-nfl.json"),
    futureRosters: new Map([[14, fixture("sample-roster-14.json")]]),
    records: [],
  });
  const t0 = Date.now();
  const a = simulatePlayoffs(data.playoff);
  const ms = Date.now() - t0;
  const b = simulatePlayoffs(data.playoff);
  assert.deepEqual([...a.odds], [...b.odds]); // fixed seed
  const sum = [...a.odds.values()].reduce((x, y) => x + y, 0);
  assert.ok(Math.abs(sum - 6) < 1e-9);
  // The 9-3 team is far more likely to get in than the 2-10 team.
  const byRecord = (w, l) => data.teams.find((t) => t.wins === w && t.losses === l).id;
  assert.ok(a.odds.get(byRecord(9, 3)) > 0.95);
  assert.ok(a.odds.get(byRecord(2, 10)) < 0.05);
  assert.ok(ms < 1000, `simulation took ${ms} ms`);
});

test("odds display", () => {
  assert.equal(formatOdds(0.4721, false), "47%");
  assert.equal(formatOdds(1, false), ">99%");
  assert.equal(formatOdds(0.996, false), ">99%");
  assert.equal(formatOdds(0, false), "<1%");
  assert.equal(formatOdds(0.004, false), "<1%");
  assert.equal(formatOdds(0.006, false), "1%");
  assert.equal(formatOdds(1, true), "100%");
  assert.equal(formatOdds(0, true), "0%");
  assert.equal(formatOdds(null, false), "—");
});
