import { simulatePlayoffs, simulateSacko, clinchStatus, formatOdds } from "./playoff.js";

const API_URL = "/api/scoreboard";

// Automatic refresh: every 5 seconds while an NFL game is in progress,
// otherwise once a minute (which is also how a game starting is noticed).
const LIVE_REFRESH_MS = 5000;
const IDLE_REFRESH_MS = 60000;

// The title is "Splooge <word>". After every update the word changes to a
// random one that wasn't among the RECENT_WORDS most recently shown.
const TITLE_WORDS = ["Week", "Break", "Fest", "Party", "Mania", "Spectacular", "Special", "Classic", "Showdown", "Blast", "Spray", "Splash"];
const RECENT_WORDS = 6;
const recentWords = ["Week"]; // the page starts on "Splooge Week"

// Default sort for each screen, applied whenever the screen is opened.
const SCREEN_SORT = {
  current: { key: "record", dir: "desc" },
  total: { key: "points", dir: "desc" },
  active: { key: "points", dir: "desc" },
  upcoming: { key: "projected", dir: "desc" },
};

// The Sacko view (weeks 15+) shows only the teams that missed the playoffs,
// with Sacko % in place of POFF % and no W-L column.
function isSacko() {
  return Boolean(state.data && state.data.phase === "sacko");
}

function resetTeamSort() {
  const d = isSacko() && state.mode === "current" ? { key: "playoff", dir: "desc" } : SCREEN_SORT[state.mode];
  state.sortKey = d.key;
  state.sortDir = d.dir;
  renderSortHeaders();
}

// Resets the players sort when the players screen changes between Active
// Players and Upcoming (or is opened with force).
function resetPlayerSort(force = false) {
  const mode = playersMode();
  if (!force && state.pSortFor === mode) return;
  state.pSortFor = mode;
  state.pSortKey = SCREEN_SORT[mode].key;
  state.pSortDir = SCREEN_SORT[mode].dir;
  renderSortHeaders();
}

// Default sort direction for each sortable column.
const DEFAULT_DIR = { playoff: "desc", record: "desc", points: "desc", projected: "desc" };

const state = {
  data: null,
  sortKey: "record",
  sortDir: "desc",
  mode: "current", // "current" (this week's points) or "total" (fest points)
  odds: null, // { odds: Map(team id → playoff chance), exact }
  oddsKey: null, // inputs the odds were computed from
  view: "teams", // "teams" (scoreboard) or "players" (active players)
  pSortKey: "points",
  pSortDir: "desc",
  pSortFor: null, // players mode ("active" / "upcoming") the sort was last reset for
  loading: false,
  timer: null,
};

const $ = (id) => document.getElementById(id);
const rowsEl = $("rows");
const bannerEl = $("banner");
const boardEl = $("board");
const playersBtn = $("players-toggle");

function view(t) {
  return { standing: t.standing, wins: t.wins, losses: t.losses, ties: t.ties, pct: t.pct };
}

function playoffChance(t) {
  if (!state.odds) return null;
  const status = state.odds.status.get(t.id);
  if (status === "clinched") return 1;
  if (status === "eliminated") return 0;
  return state.odds.odds.get(t.id) ?? null;
}

// Re-runs the playoff simulation only when its inputs changed.
function updateOdds() {
  if (isSacko()) {
    const input = state.data.sacko;
    const key = input ? JSON.stringify(input) : null;
    if (key === state.oddsKey) return;
    state.odds = input ? { ...simulateSacko(input), status: new Map() } : null;
    state.oddsKey = key;
    return;
  }
  const input = state.data && state.data.playoff;
  if (!input) {
    state.odds = null;
    state.oddsKey = null;
    return;
  }
  const key = JSON.stringify(input);
  if (key === state.oddsKey) return;
  const sim = simulatePlayoffs(input);
  const certain = new Set([...sim.odds].filter(([, p]) => p === 0 || p === 1).map(([id]) => id));
  state.odds = { ...sim, status: clinchStatus(input, { only: certain }) };
  state.oddsKey = key;
}

// Points and projection for the selected mode: this week's, or in "total"
// mode the Splooge fest totals (weeks 12–14).
// In the Sacko view (no toggle) these are always the week 15+16 totals.
function scores(t) {
  if (state.mode === "total" || isSacko()) return { points: t.totalPoints, projected: t.totalProjected };
  return { points: t.points, projected: t.projected };
}

function recordValue(v) {
  if (v.wins == null) return null;
  const games = v.wins + v.losses + v.ties;
  if (v.pct != null) return v.pct;
  return games ? (v.wins + v.ties / 2) / games : 0;
}

function sortValue(t, key) {
  if (key === "record") return recordValue(view(t));
  if (key === "playoff") return playoffChance(t);
  return scores(t)[key];
}

function sortedTeams(teams, key, dir) {
  const sign = dir === "asc" ? 1 : -1;
  return [...teams].sort((a, b) => {
    const va = sortValue(a, key);
    const vb = sortValue(b, key);
    // Missing values always go last, whatever the direction.
    if (va == null && vb != null) return 1;
    if (vb == null && va != null) return -1;
    if (va != null && vb != null && va !== vb) return (va - vb) * sign;
    // Tie-break by standings so the order is stable and sensible.
    return (view(a).standing ?? 99) - (view(b).standing ?? 99);
  });
}

function fmtPoints(v) {
  return v == null ? "—" : v.toFixed(2);
}

function fmtRecord(v) {
  if (v.wins == null) return "—";
  return v.ties ? `${v.wins}-${v.losses}-${v.ties}` : `${v.wins}-${v.losses}`;
}

function initials(t) {
  if (t.abbrev) return t.abbrev.slice(0, 4).toUpperCase();
  return t.name.split(/\s+/).map((w) => w[0]).join("").slice(0, 3).toUpperCase();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function logoNode(t) {
  const fallback = () => el("span", "logo fallback", initials(t));
  if (!t.logo) return fallback();
  const img = el("img", "logo");
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.src = t.logo;
  img.addEventListener("error", () => img.replaceWith(fallback()), { once: true });
  return img;
}

function renderRows() {
  if (!state.data) return;
  const teams = sortedTeams(state.data.teams, state.sortKey, state.sortDir);
  const frag = document.createDocumentFragment();
  teams.forEach((t, i) => {
    const row = el("div", "row");
    row.setAttribute("role", "row");
    row.append(el("span", "c-idx", String(i + 1)));
    const team = el("span", "c-team");
    const text = el("span", "team-text");
    text.append(el("span", "name", t.name));
    if (t.abbrev) text.append(el("span", "abbr", t.abbrev));
    team.append(logoNode(t), text);
    team.title = t.name;
    row.append(team);
    const v = view(t);
    row.append(el("span", "c-std", formatOdds(playoffChance(t), state.odds && state.odds.exact, state.odds && state.odds.status.get(t.id))));
    row.append(el("span", "c-rec", fmtRecord(v)));
    const sc = scores(t);
    row.append(el("span", "c-pts", fmtPoints(sc.points)));
    row.append(el("span", "c-proj", fmtPoints(sc.projected)));
    frag.append(row);
  });
  rowsEl.replaceChildren(frag);
}

function sortedPlayers(players, key, dir) {
  const sign = dir === "asc" ? 1 : -1;
  return [...players].sort((a, b) => {
    const va = a[key];
    const vb = b[key];
    if (va == null && vb != null) return 1;
    if (vb == null && va != null) return -1;
    if (va != null && vb != null && va !== vb) return (va - vb) * sign;
    return a.name.localeCompare(b.name);
  });
}

function ordinal(n) {
  if (n == null) return "—";
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th";
  return `${n}${s}`;
}

function nextTitleWord() {
  const eligible = TITLE_WORDS.filter((w) => !recentWords.includes(w));
  const word = eligible[Math.floor(Math.random() * eligible.length)];
  recentWords.push(word);
  while (recentWords.length > RECENT_WORDS) recentWords.shift();
  return word;
}

// Rolls the new word in from the top while the old one rolls out the bottom.
function rollTitleWord() {
  const slot = $("title-word");
  const word = nextTitleWord();
  const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const incoming = el("span", "word", word);
  // Drop any word still rolling out from a previous change.
  slot.querySelectorAll(".word.out").forEach((n) => n.remove());
  const old = slot.querySelector(".word");
  if (reduce || !old) {
    slot.replaceChildren(incoming);
    slot.style.width = "";
    return;
  }
  const from = old.getBoundingClientRect().width;
  old.className = "word out";
  incoming.className = "word in";
  slot.append(incoming);
  const to = incoming.getBoundingClientRect().width;
  slot.style.width = `${from}px`;
  void slot.offsetWidth; // start the width transition from the old width
  slot.style.width = `${to}px`;
  const done = () => {
    old.remove();
    incoming.className = "word";
    slot.style.width = "";
  };
  incoming.addEventListener("animationend", done, { once: true });
  setTimeout(() => { if (old.isConnected) done(); }, 1000);
}

// "active" while an NFL game is in progress (or when that's unknown);
// otherwise "upcoming": the starters in the next game(s).
function playersMode() {
  return state.data && state.data.gameActive === false ? "upcoming" : "active";
}

function kickoffText(iso) {
  const d = new Date(iso);
  const day = d.toLocaleDateString([], { weekday: "short" });
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return `Kickoff ${day} ${time}`;
}

function renderPlayers() {
  const d = state.data;
  if (!d) return;
  resetPlayerSort();
  const upcoming = playersMode() === "upcoming";
  const list = upcoming ? d.upcomingPlayers : d.activePlayers;
  const note = $("players-note");
  note.hidden = !(state.view === "players" && upcoming && d.upcomingKickoff);
  if (!note.hidden) note.textContent = kickoffText(d.upcomingKickoff);
  if (list == null) {
    rowsEl.replaceChildren(el("div", "empty", d.playersError || "Live player data is unavailable right now."));
    return;
  }
  if (!list.length) {
    const msg = !upcoming
      ? "No starters are in a game right now."
      : d.upcomingKickoff
        ? "No starters are playing in the next game."
        : "No more games this week.";
    rowsEl.replaceChildren(el("div", "empty", msg));
    return;
  }
  const teamsById = new Map(d.teams.map((t) => [t.id, t]));
  const frag = document.createDocumentFragment();
  for (const p of sortedPlayers(list, state.pSortKey, state.pSortDir)) {
    const row = el("div", "row");
    row.setAttribute("role", "row");
    const player = el("span", "c-player");
    player.append(el("span", "name", p.name));
    player.title = p.name;
    row.append(player);
    const fteam = el("span", "c-fteam");
    fteam.append(el("span", "abbr-main", p.teamAbbrev));
    const team = teamsById.get(p.teamId);
    if (team) fteam.append(el("span", "abbr", `${ordinal(team.standing)} · ${fmtRecord(team)}`));
    row.append(fteam);
    row.append(el("span", "c-pts", fmtPoints(p.points)));
    row.append(el("span", "c-proj", fmtPoints(p.projected)));
    frag.append(row);
  }
  rowsEl.replaceChildren(frag);
}

function render() {
  if (state.view === "players") renderPlayers();
  else renderRows();
}

function setView(view) {
  state.view = view;
  const players = view === "players";
  boardEl.classList.toggle("players", players);
  document.querySelector(".teams-head").hidden = players;
  document.querySelector(".players-head").hidden = !players;
  if (!players) $("players-note").hidden = true;
  playersBtn.setAttribute("aria-pressed", String(players));
  document.querySelector(".segmented").classList.toggle("dimmed", players);
  rowsEl.scrollTop = 0;
  render();
}

function renderSkeleton() {
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 11; i++) {
    const row = el("div", "row skeleton");
    row.append(el("span", "c-idx", String(i + 1)));
    const team = el("span", "c-team");
    const bar = el("span", "bar");
    bar.style.width = `${50 + ((i * 37) % 40)}%`;
    team.append(el("span", "logo"), bar);
    row.append(team);
    for (const c of ["c-std", "c-rec", "c-pts", "c-proj"]) {
      const cell = el("span", c);
      cell.append(el("span", "bar"));
      row.append(cell);
    }
    frag.append(row);
  }
  rowsEl.replaceChildren(frag);
}

function renderSortHeaders() {
  document.querySelectorAll(".sort").forEach((btn) => {
    const isPlayer = btn.dataset.pkey != null;
    const active = isPlayer ? btn.dataset.pkey === state.pSortKey : btn.dataset.key === state.sortKey;
    const dir = isPlayer ? state.pSortDir : state.sortDir;
    if (active) btn.setAttribute("aria-sort", dir === "asc" ? "ascending" : "descending");
    else btn.removeAttribute("aria-sort");
  });
}

function renderHeader() {
  const d = state.data;
  if (!d) return;
  // Phase: Splooge Fest (regular season) or the Sacko.
  const sacko = isSacko();
  $("title-prefix").textContent = sacko ? "Sacko" : "Splooge";
  document.title = sacko ? "Sacko Week" : "Splooge Week";
  const oddsLabel = $("odds-label");
  oddsLabel.textContent = sacko ? "SACKO %" : "POFF %";
  oddsLabel.setAttribute("aria-label", sacko ? "Chance of the Sacko Bowl" : "Playoff chance");
  boardEl.classList.toggle("phase-sacko", sacko);
  // Sacko view: no Current/Total toggle; the points column is the 15+16 total.
  document.querySelector(".segmented").hidden = sacko;
  const ptsLabel = $("pts-label");
  ptsLabel.querySelector(".lbl-short").textContent = sacko ? "Total" : "Pts";
  ptsLabel.querySelector(".lbl-long").textContent = sacko ? "Total" : "Points";
  ptsLabel.setAttribute("aria-label", sacko ? "Total points, weeks 15 and 16" : "Points");
  // Players button: "Active Players" with a live dot during games, else "Upcoming".
  const upcoming = playersMode() === "upcoming";
  $("players-label").textContent = upcoming ? "Upcoming" : "Active Players";
  playersBtn.classList.toggle("live", !upcoming);
  const parts = [];
  if (d.week != null) parts.push(`Week ${d.week}`);
  if (d.fetchedAt) {
    const t = new Date(d.fetchedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    parts.push(`Updated ${t}`);
  }
  if (d.sample) parts.push("Sample data");
  // One span per part so a narrow screen wraps between parts, not inside one.
  const nodes = [];
  parts.forEach((p, i) => {
    if (i) nodes.push(document.createTextNode(" · "));
    nodes.push(el("span", "meta-part", p));
  });
  $("subtitle").replaceChildren(...nodes);
}

function showBanner(message, kind = "error") {
  if (!message) {
    bannerEl.hidden = true;
    bannerEl.textContent = "";
    return;
  }
  bannerEl.className = kind === "info" ? "banner info" : "banner";
  bannerEl.textContent = message;
  bannerEl.hidden = false;
}

function scheduleRefresh() {
  clearTimeout(state.timer);
  state.timer = null;
  if (document.hidden) return; // paused while the page isn't visible
  const delay = state.data && state.data.gameActive ? LIVE_REFRESH_MS : IDLE_REFRESH_MS;
  state.timer = setTimeout(load, delay);
}

async function load() {
  if (state.loading) return;
  clearTimeout(state.timer);
  state.loading = true;
  if (!state.data) renderSkeleton();
  try {
    const res = await fetch(API_URL, { cache: "no-store" });
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok || !body || body.error) {
      throw new Error((body && body.error) || `Could not load scores (${res.status}).`);
    }
    state.data = body;
    // Switching between the Splooge Fest and Sacko views: use the new view's default sort.
    if (state.phaseShown !== (body.phase || "splooge")) {
      state.phaseShown = body.phase || "splooge";
      resetTeamSort();
    }
    updateOdds();
    showBanner(null);
    renderHeader();
    rollTitleWord();
    render();
  } catch (err) {
    const msg = err instanceof TypeError ? "Network error. Check your connection and try again." : err.message;
    showBanner(state.data ? `${msg} Showing the last scores loaded.` : msg);
    if (!state.data) {
      rowsEl.replaceChildren();
      $("subtitle").textContent = "Scores unavailable";
    }
  } finally {
    state.loading = false;
    scheduleRefresh();
  }
}

document.querySelectorAll(".sort[data-key]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const key = btn.dataset.key;
    if (key === state.sortKey) state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
    else {
      state.sortKey = key;
      state.sortDir = DEFAULT_DIR[key];
    }
    renderSortHeaders();
    renderRows();
  });
});

document.querySelectorAll(".sort[data-pkey]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const key = btn.dataset.pkey;
    if (key === state.pSortKey) state.pSortDir = state.pSortDir === "asc" ? "desc" : "asc";
    else {
      state.pSortKey = key;
      state.pSortDir = "desc";
    }
    renderSortHeaders();
    renderPlayers();
  });
});

// Current / Projected. Tapping either while on Active Players returns to the
// scoreboard in that mode.
document.querySelectorAll(".segmented button").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (state.mode === btn.dataset.mode && state.view === "teams") return;
    state.mode = btn.dataset.mode;
    resetTeamSort();
    document.querySelectorAll(".segmented button").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.mode === state.mode));
    });
    if (state.view !== "teams") setView("teams");
    else renderRows();
  });
});

playersBtn.addEventListener("click", () => {
  if (state.view === "players") {
    resetTeamSort();
    setView("teams");
  } else {
    resetPlayerSort(true);
    setView("players");
  }
});


document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    clearTimeout(state.timer);
    state.timer = null;
  } else {
    load();
  }
});

renderSortHeaders();
load();
