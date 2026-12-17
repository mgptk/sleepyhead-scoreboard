// Local preview server: node scripts/dev.mjs
//   With ESPN_S2 and ESPN_SWID set, it loads the real league from ESPN.
//   Otherwise (or with SAMPLE=1) it serves made-up sample data, labeled as such.
//   SAMPLE_PHASE=sacko shows the Sacko view; SAMPLE_IDLE=1 has no live games.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { onRequestGet } from "../functions/api/scoreboard.js";
import { assembleScoreboard } from "../lib/espn.js";
import { assembleSacko } from "../lib/sacko.js";

const root = fileURLToPath(new URL("../public/", import.meta.url));
const port = Number(process.env.PORT) || 8788;
const useSample = process.env.SAMPLE === "1" || !(process.env.ESPN_S2 && process.env.ESPN_SWID);
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml" };

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  if (url.pathname === "/api/scoreboard") {
    if (useSample) {
      const fixture = async (name) => JSON.parse(await readFile(new URL(`../test/fixtures/${name}`, import.meta.url)));
      const raw = await fixture("sample-league.json");
      const nflRaw = await fixture("sample-nfl.json");
      // SAMPLE_IDLE=1: no game in progress (in-progress sample games count as finished).
      if (process.env.SAMPLE_IDLE === "1") {
        for (const ev of nflRaw.events) if (ev.competitions[0].status.type.state === "in") ev.competitions[0].status.type.state = "post";
      }
      // SAMPLE_PHASE=sacko: the Sacko view, as if it were week 16.
      if (process.env.SAMPLE_PHASE === "sacko") {
        raw.scoringPeriodId = 16;
        raw.status.currentMatchupPeriod = 16;
        const rosters = new Map();
        for (const w of [15, 16, 17]) rosters.set(w, await fixture(`sample-roster-${w}.json`));
        const data = { ...assembleSacko({ raw, nflRaw, rosters }), fetchedAt: new Date().toISOString(), sample: true };
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(data));
      }
      const futureRosters = new Map([[14, await fixture("sample-roster-14.json")]]);
      const data = { ...assembleScoreboard({ raw, rosterRaw: raw, nflRaw, futureRosters }), fetchedAt: new Date().toISOString(), sample: true };
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(data));
    }
    const r = await onRequestGet({ request: new Request(url), env: process.env });
    res.writeHead(r.status, Object.fromEntries(r.headers));
    return res.end(await r.text());
  }
  const path = normalize(join(root, url.pathname === "/" ? "index.html" : url.pathname));
  if (!path.startsWith(root)) { res.writeHead(403); return res.end(); }
  try {
    const body = await readFile(path);
    res.writeHead(200, { "Content-Type": types[extname(path)] || "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404); res.end("Not found");
  }
}).listen(port, () => console.log(`Scoreboard on http://localhost:${port} (${useSample ? "sample data" : "live ESPN data"})`));
