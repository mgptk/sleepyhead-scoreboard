// Playoff odds by Monte Carlo simulation, run in the browser.
//
// Input (built by buildPlayoffInputs in lib/espn.js):
//   { spots, teams: [{ id, wins, losses, ties, fest, seed }],
//     weeks: [{ week, fest, decided, teams: [{ id, mean, sd }] }] }
//   (decided: the week is finished; its means are final scores, sd 0)
//
// Each iteration plays out every remaining week: each team's score is drawn
// from a normal distribution (mean, sd), floored at 0. Teams are ranked by
// score: the top half win, the bottom half lose, and with an odd number of
// teams the median team ties. Fest weeks' scores add to the fest total. The
// final order is by win %, then fest total, then seed; the top `spots` teams
// make the playoffs. A fixed seed keeps the odds steady between refreshes.

// Small, fast seeded random number generator (mulberry32).
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Standard normal draws (Box–Muller), using both values of each pair.
function normal(rand) {
  let spare = null;
  return () => {
    if (spare != null) {
      const v = spare;
      spare = null;
      return v;
    }
    let u = 0;
    while (u === 0) u = rand();
    const r = Math.sqrt(-2 * Math.log(u));
    const theta = 2 * Math.PI * rand();
    spare = r * Math.sin(theta);
    return r * Math.cos(theta);
  };
}

// Sorts the index array in place with insertion sort: much faster than
// Array.prototype.sort for ~11 items sorted tens of thousands of times.
function insertionSort(order, before) {
  for (let i = 1; i < order.length; i++) {
    const v = order[i];
    let j = i - 1;
    while (j >= 0 && before(v, order[j])) {
      order[j + 1] = order[j];
      j--;
    }
    order[j + 1] = v;
  }
}

// Returns a Map of team id → chance of making the playoffs (0 to 1), and
// whether the result is exact (no weeks left to simulate).
export function simulatePlayoffs(input, { iterations = 10000, seed = 20261 } = {}) {
  const teams = input.teams;
  const n = teams.length;
  const spots = input.spots;
  const index = new Map(teams.map((t, i) => [t.id, i]));
  const weeks = input.weeks.map((w) => {
    const mean = new Float64Array(n);
    const sd = new Float64Array(n);
    for (const t of w.teams) {
      const i = index.get(t.id);
      if (i == null) continue;
      mean[i] = t.mean;
      sd[i] = t.sd;
    }
    return { fest: w.fest, mean, sd };
  });
  const exact = weeks.length === 0;
  const runs = exact ? 1 : iterations;

  const gauss = normal(rng(seed));
  const made = new Float64Array(n);
  const wins = new Float64Array(n);
  const losses = new Float64Array(n);
  const ties = new Float64Array(n);
  const fest = new Float64Array(n);
  const score = new Float64Array(n);
  const order = Array.from({ length: n }, (_, i) => i);
  const seedOf = teams.map((t) => t.seed);
  const mid = n % 2 === 1 ? (n - 1) / 2 : -1;
  const pct = new Float64Array(n);
  // "a ranks ahead of b" for a week's scores and for the final standings.
  const higherScore = (a, b) => score[a] > score[b] || (score[a] === score[b] && seedOf[a] < seedOf[b]);
  const higherStanding = (a, b) =>
    pct[a] > pct[b] ||
    (pct[a] === pct[b] && (fest[a] > fest[b] || (fest[a] === fest[b] && seedOf[a] < seedOf[b])));

  for (let it = 0; it < runs; it++) {
    for (let i = 0; i < n; i++) {
      wins[i] = teams[i].wins;
      losses[i] = teams[i].losses;
      ties[i] = teams[i].ties;
      fest[i] = teams[i].fest;
    }
    for (const w of weeks) {
      for (let i = 0; i < n; i++) {
        const s = w.mean[i] + w.sd[i] * gauss();
        score[i] = s > 0 ? s : 0;
        if (w.fest) fest[i] += score[i];
      }
      insertionSort(order, higherScore);
      for (let r = 0; r < n; r++) {
        const i = order[r];
        if (r === mid) ties[i]++;
        else if (r < n / 2) wins[i]++;
        else losses[i]++;
      }
    }
    for (let i = 0; i < n; i++) {
      const g = wins[i] + losses[i] + ties[i];
      pct[i] = g ? (wins[i] + ties[i] / 2) / g : 0;
    }
    insertionSort(order, higherStanding);
    for (let r = 0; r < spots && r < n; r++) made[order[r]]++;
  }

  const odds = new Map();
  teams.forEach((t, i) => odds.set(t.id, made[i] / runs));
  return { odds, exact };
}

// ---- Clinched / eliminated --------------------------------------------------
//
// Exact check over every possible outcome of the open weeks: every week not
// marked `decided` (finished). Decided weeks are applied as they ended.
// - Clinched: even losing every open week with the lowest score, while the
//   other teams get the results that hurt most, the team finishes in the top
//   `spots`.
// - Eliminated: even winning every open week with the highest score, while the
//   other teams get the results that help most, it can't finish in the top
//   `spots`.
// Ties in record go to fest points. If a fest week is still open, any tie can
// go either way (scores are open-ended), so it counts against the team when
// checking "clinched" and for it when checking "eliminated". Otherwise the
// fixed fest totals, then seed, decide.
// Returns a Map of team id → "clinched" | "eliminated" | null. With more than
// maxOpenWeeks open, nothing is checked (null for all). `only` limits the check
// to some team ids (a clinched team makes the playoffs in every simulated run
// and an eliminated team in none, so only those need checking).
export function clinchStatus(input, { maxOpenWeeks = 3, only = null } = {}) {
  const teams = input.teams;
  const n = teams.length;
  const spots = input.spots;
  const status = new Map(teams.map((t) => [t.id, null]));
  const index = new Map(teams.map((t, i) => [t.id, i]));
  const isOpen = (w) => w.decided !== true;
  const open = input.weeks.filter(isOpen);
  if (open.length > maxOpenWeeks || n < 2) return status;

  // Standing points (2 per win, 1 per tie), fest totals and seeds after the
  // weeks that are already decided.
  const pts = teams.map((t) => 2 * t.wins + t.ties);
  const fest = teams.map((t) => t.fest);
  const seed = teams.map((t) => t.seed);
  const nW = Math.floor(n / 2);
  const nT = n % 2;
  for (const w of input.weeks.filter((x) => !isOpen(x))) {
    const mean = new Array(n).fill(0);
    for (const t of w.teams) if (index.has(t.id)) mean[index.get(t.id)] = t.mean;
    const order = teams.map((_, i) => i).sort((a, b) => mean[b] - mean[a] || seed[a] - seed[b]);
    order.forEach((i, r) => {
      if (nT && r === nW) pts[i] += 1;
      else if (r < nW) pts[i] += 2;
      if (w.fest) fest[i] += mean[i];
    });
  }
  const k = open.length;
  const openFest = open.some((w) => w.fest);
  const fixedAhead = (i, x) => fest[i] > fest[x] || (fest[i] === fest[x] && seed[i] < seed[x]);

  // Over all ways to hand out the open weeks' results to `others` (each week:
  // w wins and t ties left, the rest losses), the most (best = max) or fewest
  // (best = min) of them finishing ahead of a team with `target` points.
  function search(others, target, w0, t0, best) {
    const memo = new Map();
    const options = [];
    (function build(prefix) {
      if (prefix.length === k) return options.push(prefix);
      for (const r of [2, 1, 0]) build([...prefix, r]);
    })([]);
    function go(i, wRem, tRem) {
      if (i === others.length) return wRem.every((v) => v === 0) && tRem.every((v) => v === 0) ? 0 : null;
      const key = `${i}|${wRem}|${tRem}`;
      if (memo.has(key)) return memo.get(key);
      const left = others.length - i;
      let result = null;
      for (const opt of options) {
        let ok = true;
        let gain = 0;
        const w2 = wRem.slice();
        const t2 = tRem.slice();
        for (let j = 0; j < k && ok; j++) {
          const r = opt[j];
          if (r === 2) ok = w2[j]-- > 0;
          else if (r === 1) ok = t2[j]-- > 0;
          else ok = left - wRem[j] - tRem[j] > 0;
          gain += r;
        }
        if (!ok) continue;
        if (w2.some((v, j) => v + t2[j] > left - 1)) continue;
        const rest = go(i + 1, w2, t2);
        if (rest == null) continue;
        const o = others[i];
        const p = o.pts + gain;
        const ahead = p > target || (p === target && o.tieAhead) ? 1 : 0;
        const total = rest + ahead;
        if (result == null || (best === "max" ? total > result : total < result)) result = total;
      }
      memo.set(key, result);
      return result;
    }
    return go(0, new Array(k).fill(w0), new Array(k).fill(t0));
  }

  teams.forEach((team, x) => {
    if (only && !only.has(team.id)) return;
    const rivals = teams.map((_, i) => i).filter((i) => i !== x);
    // Clinched? Team x loses every open week.
    const worst = search(
      rivals.map((i) => ({ pts: pts[i], tieAhead: openFest || fixedAhead(i, x) })),
      pts[x],
      nW,
      nT,
      "max"
    );
    if (worst != null && worst <= spots - 1) {
      status.set(team.id, "clinched");
      return;
    }
    // Eliminated? Team x wins every open week.
    if (k > 0 && nW === 0) return;
    const bestCase = search(
      rivals.map((i) => ({ pts: pts[i], tieAhead: !openFest && fixedAhead(i, x) })),
      pts[x] + 2 * k,
      nW - (k > 0 ? 1 : 0),
      nT,
      "min"
    );
    if (bestCase != null && bestCase >= spots) status.set(team.id, "eliminated");
  });
  return status;
}

// Display text: clinched and eliminated teams show 100% and 0%. Otherwise a
// simulated 0 or 1 isn't a certainty, so it shows as <1% or >99%; an exact
// result (no weeks left) shows 0% or 100%.
export function formatOdds(p, exact, status = null) {
  if (status === "clinched") return "100%";
  if (status === "eliminated") return "0%";
  if (p == null) return "—";
  if (exact) return `${Math.round(p * 100)}%`;
  if (p >= 0.995) return ">99%";
  if (p < 0.005) return "<1%";
  return `${Math.min(99, Math.max(1, Math.round(p * 100)))}%`;
}

// ---- Sacko odds ---------------------------------------------------------------
//
// Input (built by assembleSacko in lib/sacko.js):
//   { count, teams: [{ id, seed, base }],   (base: starting adjustment, e.g. -20)
//     weeks: [{ week, decided, teams: [{ id, mean, sd }] }] }
// The weeks are the Sacko's first stage (15 and 16). Each iteration draws every
// team's score for each week (decided weeks: their final scores) and adds them
// up; the `count` lowest totals go to the Sacko Bowl. Returns a Map of team id
// → chance of going to the Sacko Bowl, and whether it's exact (both weeks
// final).
export function simulateSacko(input, { iterations = 10000, seed = 20262 } = {}) {
  const teams = input.teams;
  const n = teams.length;
  const index = new Map(teams.map((t, i) => [t.id, i]));
  const weeks = input.weeks.map((w) => {
    const mean = new Float64Array(n);
    const sd = new Float64Array(n);
    for (const t of w.teams) {
      const i = index.get(t.id);
      if (i == null) continue;
      mean[i] = t.mean;
      sd[i] = w.decided ? 0 : t.sd;
    }
    return { mean, sd };
  });
  const exact = input.weeks.every((w) => w.decided);
  const runs = exact ? 1 : iterations;
  const gauss = normal(rng(seed));
  const total = new Float64Array(n);
  const hits = new Float64Array(n);
  const order = Array.from({ length: n }, (_, i) => i);
  const seedOf = teams.map((t) => t.seed);
  const baseOf = teams.map((t) => t.base || 0);
  // "a ranks below b": lower total; on an exact tie, the worse (higher) seed.
  const lower = (a, b) => total[a] < total[b] || (total[a] === total[b] && seedOf[a] > seedOf[b]);

  for (let it = 0; it < runs; it++) {
    for (let i = 0; i < n; i++) {
      let sum = baseOf[i];
      for (const w of weeks) {
        const s = w.mean[i] + w.sd[i] * gauss();
        sum += s > 0 ? s : 0;
      }
      total[i] = sum;
    }
    insertionSort(order, lower);
    for (let r = 0; r < input.count && r < n; r++) hits[order[r]]++;
  }

  const odds = new Map();
  teams.forEach((t, i) => odds.set(t.id, hits[i] / runs));
  return { odds, exact };
}
