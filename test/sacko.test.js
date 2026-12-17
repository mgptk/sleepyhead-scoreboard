import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { phaseFor, rosterWeekScores, sackoTeamIds, assembleSacko, rosterAsSchedule } from "../lib/sacko.js";
import { assembleScoreboard } from "../lib/espn.js";
import { simulateSacko, formatOdds } from "../public/playoff.js";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

function sackoSample(week = 16) {
  const raw = fixture("sample-league.json");
  raw.scoringPeriodId = week;
  raw.status.currentMatchupPeriod = week;
  const rosters = new Map([15, 16, 17].map((w) => [w, fixture(`sample-roster-${w}.json`)]));
  return assembleSacko({ raw, nflRaw: fixture("sample-nfl.json"), rosters, records: [] });
}

test("phase: Splooge Fest before week 15, the Sacko from week 15", () => {
  assert.equal(phaseFor(14), "splooge");
  assert.equal(phaseFor(15), "sacko");
  assert.equal(phaseFor(17), "sacko");
  assert.equal(phaseFor(null), "splooge");
  assert.equal(phaseFor(16, "splooge"), "splooge"); // PHASE setting wins
  assert.equal(phaseFor(10, "sacko"), "sacko");
  assert.equal(phaseFor(16, "other"), "sacko"); // unknown setting ignored
});

test("Sacko teams: everyone below the top 6", () => {
  const teams = Array.from({ length: 11 }, (_, i) => ({ id: i + 1, standing: 11 - i }));
  assert.deepEqual([...sackoTeamIds(teams)].sort((a, b) => a - b), [1, 2, 3, 4, 5]); // standings 7–11
});

test("week scores come from each team's starters", () => {
  const entry = (slot, proTeamId, positionId, actual, projected) => ({
    lineupSlotId: slot,
    playerPoolEntry: { player: { proTeamId, defaultPositionId: positionId, stats: [
      { statSourceId: 0, scoringPeriodId: 16, appliedTotal: actual },
      { statSourceId: 1, scoringPeriodId: 16, appliedTotal: projected },
    ] } },
  });
  const raw = { teams: [{ id: 1, roster: { entries: [
    entry(4, 1, 3, 20, 12), // game over
    entry(4, 2, 3, 6, 10), // halftime: 6 + 10 x 0.5
    entry(2, 3, 2, 0, 14), // not started
    entry(16, 2, 16, 11, 6), // D/ST at halftime: 11 - (10 - 6) x 0.5
    entry(20, 1, 3, 30, 15), // bench: ignored
  ] } }] };
  const states = new Map([["1", "post"], ["2", "in"], ["3", "pre"]]);
  const s = rosterWeekScores(raw, 16, states, new Map([["2", 0.5]])).get(1);
  assert.equal(s.points, 37);
  assert.equal(s.projected, 20 + 11 + 14 + 9);
  assert.ok(s.variance > 0);
  // A finished week (no game data): points only.
  const final = rosterWeekScores(raw, 16).get(1);
  assert.equal(final.points, 37);
  // Shape for the Active Players code, limited to the given teams.
  assert.equal(rosterAsSchedule(raw, 16, new Set([1])).schedule.length, 1);
  assert.equal(rosterAsSchedule(raw, 16, new Set([2])).schedule.length, 0);
});

test("Sacko view: 5 teams, totals over weeks 15–17, simulation inputs for 15–16", () => {
  const data = sackoSample(16);
  assert.equal(data.phase, "sacko");
  assert.equal(data.week, 16);
  assert.equal(data.teams.length, 5);
  assert.equal(data.playoff, null);
  const wk15 = fixture("sample-roster-15.json");
  const w15 = rosterWeekScores(wk15, 15);
  for (const t of data.teams) {
    // Total = week 15 final + week 16 so far.
    assert.ok(Math.abs(t.totalPoints - (w15.get(t.id).points + t.points)) < 0.02);
    assert.ok(t.totalProjected > t.totalPoints);
  }
  assert.deepEqual(data.sacko.weeks.map((w) => [w.week, w.decided]), [[15, true], [16, false]]);
  assert.equal(data.sacko.count, 2);
  // Players: only the Sacko teams' starters.
  const ids = new Set(data.teams.map((t) => t.id));
  assert.ok(data.activePlayers.length > 0);
  assert.ok(data.activePlayers.every((p) => ids.has(p.teamId)));
});

test("Sacko odds: two teams per run, exact once weeks 15 and 16 are final", () => {
  const data = sackoSample(16);
  const r = simulateSacko(data.sacko);
  assert.equal(r.exact, false);
  const sum = [...r.odds.values()].reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 2) < 1e-9);
  assert.deepEqual([...simulateSacko(data.sacko).odds], [...r.odds]); // fixed seed

  // Week 17: both stage-one weeks final → exact 100% / 0%.
  const done = sackoSample(17);
  assert.deepEqual(done.sacko.weeks.map((w) => w.decided), [true, true]);
  const e = simulateSacko(done.sacko);
  assert.equal(e.exact, true);
  const totals = done.teams.map((t) => ({ id: t.id, total: done.sacko.weeks.reduce((s, w) => s + w.teams.find((x) => x.id === t.id).mean, 0) }));
  const bottom = totals.sort((a, b) => a.total - b.total).slice(0, 2).map((t) => t.id).sort();
  const hit = [...e.odds].filter(([, p]) => p === 1).map(([id]) => id).sort();
  assert.deepEqual(hit, bottom);
  assert.equal(formatOdds(1, true), "100%");
});

test("simple Sacko odds: a far lower total is almost surely in the Bowl", () => {
  const input = {
    count: 2,
    teams: [1, 2, 3, 4, 5].map((id) => ({ id, seed: id })),
    weeks: [{ week: 15, decided: false, teams: [
      { id: 1, mean: 60, sd: 10 }, { id: 2, mean: 120, sd: 10 }, { id: 3, mean: 121, sd: 10 }, { id: 4, mean: 122, sd: 10 }, { id: 5, mean: 200, sd: 10 },
    ] }],
  };
  const { odds } = simulateSacko(input);
  assert.ok(odds.get(1) > 0.999);
  assert.ok(odds.get(5) < 0.001);
  assert.ok(odds.get(2) > 0.2 && odds.get(4) < 0.5);
});

test("the Splooge Fest view is unchanged before week 15", () => {
  const raw = fixture("sample-league.json");
  const data = assembleScoreboard({ raw, rosterRaw: raw, nflRaw: fixture("sample-nfl.json"), records: [] });
  assert.equal(data.phase, "splooge");
  assert.equal(data.teams.length, 11);
  assert.ok(data.playoff);
});
