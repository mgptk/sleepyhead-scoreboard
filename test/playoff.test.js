import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  playerSd,
  bestLineup,
  buildActivePlayers,
  weekProjections,
  liveWeekDistribution,
  buildPlayoffInputs,
  assembleScoreboard,
} from "../lib/espn.js";
import { simulatePlayoffs, clinchStatus, formatOdds } from "../public/playoff.js";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

test("player spread by position, growing with the projection", () => {
  assert.ok(Math.abs(playerSd(1, 20) - 9.6) < 1e-9); // QB: 0.48 x 20
  assert.equal(playerSd(1, 5), 5); // QB minimum
  assert.ok(Math.abs(playerSd(3, 10) - 7.2) < 1e-9); // WR: 0.72 x 10
  assert.equal(playerSd(3, 0), 0); // out or on bye
  assert.ok(Math.abs(playerSd(99, 10) - 6.6) < 1e-9); // unknown position: default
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
  assert.ok(Math.abs(d.variance - (7.2 ** 2 * 0.5 + 7.2 ** 2)) < 1e-9); // WR sd 7.2 at 10 projected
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
  assert.equal(inp.weeks[0].decided, false);
  assert.deepEqual(inp.weeks[1].teams[1], { id: 2, mean: 100, sd: 15 });
  assert.deepEqual(inp.teams.map((t) => t.fest), [100, 80]); // week 12 final locked in

  // Records updated through week 13 before ESPN moved on: only week 14 left.
  inp = buildPlayoffInputs({ teams: [team(1, 10, 3, 0, 90, 90), team(2, 8, 5, 0, 95, 95)], raw, week: 13, live, future });
  assert.deepEqual(inp.weeks.map((w) => w.week), [14]);
  assert.deepEqual(inp.teams.map((t) => t.fest), [190, 175]); // weeks 12 and 13

  // Records still through week 12 but ESPN already in week 14: week 13's
  // final is locked (no spread), week 14 is live.
  inp = buildPlayoffInputs({ teams: [team(1, 9, 3, 0, 0, 110), team(2, 8, 4, 0, 0, 100)], raw, week: 14, live, future });
  // (week 14's mean is ESPN's team projection, 110; spread from the live data)
  assert.deepEqual(inp.weeks.map((w) => [w.week, w.decided, w.teams[0].mean, w.teams[0].sd]), [[13, true, 90, 0], [14, false, 110, 10]]);
  assert.equal(inp.spots, 6);
});

test("simulation: locked weeks give exact results; fest points break ties", () => {
  const teams = [1, 2, 3].map((id) => ({ id, wins: 5, losses: 5, ties: 0, fest: 0, seed: id }));
  // One locked week: 3 scores most (W), 2 median (T), 1 least (L). 2 spots.
  const week = { week: 14, fest: true, decided: true, teams: [{ id: 1, mean: 80, sd: 0 }, { id: 2, mean: 90, sd: 0 }, { id: 3, mean: 100, sd: 0 }] };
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

// 11 teams, 6 spots, like the league. Records as [wins, losses, ties].
function league(records, { fest = [], openWeeks = [14], festWeeks = [14] } = {}) {
  const teams = records.map(([w, l, t = 0], i) => ({ id: i + 1, wins: w, losses: l, ties: t, fest: fest[i] ?? 100, seed: i + 1 }));
  const weeks = openWeeks.map((week) => ({ week, fest: festWeeks.includes(week), teams: teams.map((t) => ({ id: t.id, mean: 100, sd: 20 })) }));
  return { spots: 6, teams, weeks };
}

test("clinched and eliminated with one week left", () => {
  // 13-0 is in no matter what; 0-13 is out no matter what.
  const recs = [[13, 0], [9, 4], [8, 5], [7, 6], [7, 6], [7, 6], [6, 7], [6, 7], [5, 8], [4, 9], [0, 13]];
  const st = clinchStatus(league(recs));
  assert.equal(st.get(1), "clinched");
  assert.equal(st.get(11), "eliminated");
  assert.equal(st.get(6), null); // 7-6: depends on the last week
  // 9-4: at worst 9-5. At most 5 teams can reach 9-5 or better (8-5 team and
  // the 7-6 teams can't all win), so... check it's not called eliminated.
  assert.notEqual(st.get(2), "eliminated");
});

test("clinch depends on whether ties can still go either way", () => {
  // Team 1 (8-5) loses week 14 → 8-6. Five teams at 7-6 can each reach 8-6
  // with a win, and the 7-6-type ties then decide: plus team 2 (9-4) ahead.
  const recs = [[8, 5], [9, 4], [7, 6], [7, 6], [7, 6], [7, 6], [7, 6], [3, 10], [3, 10], [3, 10], [3, 10]];
  // Week 14 is a fest week: ties can go either way → not clinched.
  assert.equal(clinchStatus(league(recs)).get(1), null);
  // Week 14 not a fest week, and team 1 has the best fixed fest total: it wins
  // every tie at 8-6, and only team 2 can finish above 8-6 → clinched.
  const fest = [500, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
  assert.equal(clinchStatus(league(recs, { fest, festWeeks: [] })).get(1), "clinched");
  // Same, but team 1 has the lowest fest total: it loses ties → not clinched.
  const low = [1, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
  assert.equal(clinchStatus(league(recs, { fest: low, festWeeks: [] })).get(1), null);
});

test("week results are limited: 5 wins, 1 tie, 5 losses each week", () => {
  // Team 7 (5-8) can reach 6-8 at best. Teams 1-6 are 7-6: if they all lose
  // they stay 7-7, still ahead → team 7 eliminated.
  const recs = [[7, 6], [7, 6], [7, 6], [7, 6], [7, 6], [7, 6], [5, 8], [5, 8], [5, 8], [5, 8], [5, 8]];
  assert.equal(clinchStatus(league(recs)).get(7), "eliminated");
  // Teams 1-6 at 7-6 vs the 5-8 teams: the 5-8 teams can reach at most 6-8,
  // below 7-7, so every 7-6 team has clinched.
  const st = clinchStatus(league(recs));
  for (let id = 1; id <= 6; id++) assert.equal(st.get(id), "clinched");
});

test("two open weeks, and decided weeks are applied first", () => {
  const recs = [[12, 0], [6, 6], [6, 6], [6, 6], [6, 6], [6, 6], [6, 6], [6, 6], [6, 6], [6, 6], [0, 12]];
  const inp = league(recs, { openWeeks: [13, 14], festWeeks: [13, 14] });
  let st = clinchStatus(inp);
  assert.equal(st.get(1), "clinched");
  assert.equal(st.get(11), "eliminated"); // 0-12 can reach 2-12 at best
  assert.equal(st.get(5), null);
  // Week 13 already decided: team 5 scored most, team 11 least.
  inp.weeks[0].decided = true;
  inp.weeks[0].teams = inp.weeks[0].teams.map((t) => ({ id: t.id, mean: t.id === 5 ? 200 : 150 - t.id, sd: 0 }));
  st = clinchStatus(inp);
  assert.equal(st.get(1), "clinched");
  // Too many open weeks: no check.
  const many = league(recs, { openWeeks: [11, 12, 13, 14] });
  assert.ok([...clinchStatus(many).values()].every((v) => v === null));
});

test("clinched and eliminated agree with the simulation", () => {
  const data = assembleScoreboard({
    raw: fixture("sample-league.json"),
    rosterRaw: fixture("sample-league.json"),
    nflRaw: fixture("sample-nfl.json"),
    futureRosters: new Map([[14, fixture("sample-roster-14.json")]]),
    records: [],
  });
  const { odds } = simulatePlayoffs(data.playoff);
  for (const [id, st] of clinchStatus(data.playoff)) {
    if (st === "clinched") assert.equal(odds.get(id), 1);
    if (st === "eliminated") assert.equal(odds.get(id), 0);
  }
  assert.equal(formatOdds(0.999, false, "clinched"), "100%");
  assert.equal(formatOdds(0.001, false, "eliminated"), "0%");
});

test("the league's real week 13 standings: nothing decided before kickoff", () => {
  // Standings from Dec 1 with weeks 13 and 14 still to play.
  const recs = [[9, 3], [9, 3], [7, 5], [7, 5], [6, 5, 1], [6, 6], [5, 6, 1], [5, 7], [5, 7], [4, 8], [2, 10]];
  const teams = recs.map(([w, l, t = 0], i) => ({ id: i + 1, wins: w, losses: l, ties: t, fest: 100, seed: i + 1 }));
  // Even if week 13's spreads came through as 0, the week isn't decided.
  const weeks = [13, 14].map((week) => ({ week, fest: true, decided: false, teams: teams.map((t) => ({ id: t.id, mean: week === 13 ? 0 : 110, sd: week === 13 ? 0 : 20 })) }));
  const st = clinchStatus({ spots: 6, teams, weeks });
  const name = ["Brock", "Cook", "Pickens", "Love", "Emeka", "You Likey", "Benja", "Bijst", "Pukake", "Epstienne", "Chiggys"];
  const result = Object.fromEntries(name.map((n, i) => [n, st.get(i + 1)]));
  assert.deepEqual(result, {
    Brock: "clinched", // 9-5 at worst; at most 3 teams can reach 9-5
    Cook: "clinched",
    Pickens: null, // 7-7 at worst: the 5-7 teams can reach 7-7 too
    Love: null,
    Emeka: null,
    "You Likey": null,
    Benja: null,
    Bijst: null, // can reach 7-7
    Pukake: null,
    Epstienne: null, // 6-8 at best, and can still squeeze into 6th on fest points
    Chiggys: "eliminated", // 4-10 at best: nine teams are already past that
  });
});

test("current week: no player spread falls back to a team spread; mean is ESPN's projection", () => {
  const raw = { schedule: [] };
  const teams = [{ id: 1, wins: 6, losses: 6, ties: 0, points: 0, projected: 110, standing: 1 }];
  const live = new Map([[1, { mean: 0, variance: 0 }]]); // projections missing before kickoff
  const inp = buildPlayoffInputs({ teams, raw, week: 13, live });
  assert.equal(inp.weeks[0].teams[0].mean, 110);
  assert.ok(inp.weeks[0].teams[0].sd > 15);
  // Future week with no usable projection: ESPN's current projection and a team spread.
  const fut = buildPlayoffInputs({ teams, raw, week: 13, live, future: new Map([[14, new Map([[1, { mean: 0, variance: 0 }]])]]) });
  assert.equal(fut.weeks[1].teams[0].mean, 110);
  assert.ok(fut.weeks[1].teams[0].sd > 15);
});

// ---- Upcoming players ------------------------------------------------------

import { nextKickoff, buildUpcomingPlayers, nflScoreboardUrl } from "../lib/espn.js";

test("next kickoff: all games sharing the earliest start time", () => {
  const game = (state, date, a, b) => ({ date, competitions: [{ date, status: { type: { state } }, competitors: [{ team: { id: a } }, { team: { id: b } }] }] });
  const sunday = { events: [
    game("pre", "2026-12-13T18:00Z", "1", "2"), // 1 PM ET
    game("pre", "2026-12-13T18:00Z", "3", "4"), // 1 PM ET
    game("pre", "2026-12-13T21:25Z", "5", "6"), // 4:25 PM ET
    game("pre", "2026-12-14T01:20Z", "7", "8"), // Sunday night
    game("post", "2026-12-11T01:15Z", "9", "10"), // Thursday, finished
  ] };
  const next = nextKickoff(sunday);
  assert.equal(next.kickoff, "2026-12-13T18:00:00.000Z");
  assert.deepEqual([...next.teams].sort(), ["1", "2", "3", "4"]);
  // Monday: only the Monday night game is left.
  const monday = { events: [game("post", "2026-12-06T18:00Z", "1", "2"), game("pre", "2026-12-08T01:15Z", "11", "12")] };
  assert.deepEqual([...nextKickoff(monday).teams].sort(), ["11", "12"]);
  // Nothing left to play.
  assert.equal(nextKickoff({ events: [game("post", "2026-12-06T18:00Z", "1", "2")] }), null);
});

test("upcoming players: starters in the next game(s), with pregame projections", () => {
  const data = assembleScoreboard({
    raw: fixture("sample-league.json"),
    rosterRaw: fixture("sample-league.json"),
    nflRaw: fixture("sample-nfl.json"),
    records: [],
  });
  // Sample games are in progress, so the Upcoming list isn't built.
  assert.equal(data.gameActive, true);
  assert.deepEqual(data.upcomingPlayers, []);
  assert.equal(data.upcomingKickoff, null);

  // Same week with no game in progress: the next slot is the two 4:25 games.
  const nfl = fixture("sample-nfl.json");
  for (const ev of nfl.events) if (ev.competitions[0].status.type.state === "in") ev.competitions[0].status.type.state = "post";
  const idle = assembleScoreboard({ raw: fixture("sample-league.json"), rosterRaw: fixture("sample-league.json"), nflRaw: nfl, records: [] });
  assert.equal(idle.gameActive, false);
  assert.deepEqual(idle.activePlayers, []);
  assert.equal(idle.upcomingKickoff, "2026-12-06T21:25:00.000Z");
  const next = nextKickoff(nfl);
  assert.equal(next.teams.size, 4);
  const raw = fixture("sample-league.json");
  const entries = raw.schedule.filter((m) => m.matchupPeriodId === 13).flatMap((m) => [m.home, m.away]).filter(Boolean)
    .flatMap((s) => s.rosterForCurrentScoringPeriod.entries);
  const expected = entries.filter((e) => e.lineupSlotId !== 20 && e.lineupSlotId !== 21 && next.teams.has(String(e.playerPoolEntry.player.proTeamId)));
  assert.equal(idle.upcomingPlayers.length, expected.length);
  assert.ok(idle.upcomingPlayers.length > 0);
  for (const p of idle.upcomingPlayers) assert.ok(p.projected === p.pregameProjected);
  // Helper with no next game.
  assert.deepEqual(buildUpcomingPlayers(raw, idle.teams, null, 13, 13), []);
});

test("NFL scoreboard URL asks for the fantasy week", () => {
  assert.equal(nflScoreboardUrl(), "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard");
  assert.equal(
    nflScoreboardUrl({ week: 14, season: "2026" }),
    "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?seasontype=2&week=14&dates=2026"
  );
});

test("defense live projection in Active Players and the playoff live week", () => {
  const dst = (proTeamId, actual, projected) => ({
    playerId: 500 + proTeamId,
    lineupSlotId: 16,
    playerPoolEntry: { player: { id: 500 + proTeamId, fullName: `D/ST ${proTeamId}`, proTeamId, defaultPositionId: 16, stats: [
      { statSourceId: 0, statSplitTypeId: 1, scoringPeriodId: 14, appliedTotal: actual },
      { statSourceId: 1, statSplitTypeId: 1, scoringPeriodId: 14, appliedTotal: projected },
    ] } },
  });
  const raw = { schedule: [{ matchupPeriodId: 14, home: { teamId: 1, rosterForCurrentScoringPeriod: { entries: [
    dst(1, 11, 6), // end of the 1st quarter
    dst(2, 0, 7), // not started: ESPN may show 0 before kickoff
  ] } } }] };
  const states = new Map([["1", "in"], ["2", "pre"]]);
  const remaining = new Map([["1", 0.75]]);
  const players = buildActivePlayers(raw, [{ id: 1, name: "T", abbrev: "T" }], states, 14, 14, remaining);
  assert.deepEqual(players.map((p) => [p.name, p.points, p.projected]), [["D/ST 1", 11, 8]]);
  const d = liveWeekDistribution(raw, 14, 14, states, remaining).get(1);
  assert.equal(d.mean, 8 + 7); // in progress: 8; not started: pregame 7
});
