#!/usr/bin/env node
// Edgegap-only check (no Supabase): players join the matchmaker as groups, land on one deployment,
// play a full match with their tickets, and the server stops itself.
//   EDGEGAP_MM_URL=https://<id>.edgegap.net EDGEGAP_MM_TOKEN=<token> node tools/mm-roundtrip.mjs [players]
// The game server must run without SUPABASE_URL (it then accepts any token) and REQUIRE_TICKET=1.
import { playSession } from "./lib/bot.mjs";

const url = process.env.EDGEGAP_MM_URL;
const token = process.env.EDGEGAP_MM_TOKEN;
if (!url || !token) throw new Error("Set EDGEGAP_MM_URL and EDGEGAP_MM_TOKEN.");
const PLAYERS = Number(process.argv[2] ?? 2);
const t0 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(3)}s] ${m}`);
const mm = async (method, path, body) => {
  const res = await fetch(url + path, { method, headers: { authorization: token, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.json();
};

async function queue(i) {
  const g = await mm("POST", "/groups", { profile: "sumo", attributes: {}, is_ready: true });
  const gid = g.group_id ?? g.data?.group_id, member = g.member_id ?? g.data?.member_id;
  let last;
  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    const s = await mm("GET", `/groups/${gid}/members/${member}`);
    if (s.status !== last) log(`p${i}: ${s.status}`);
    last = s.status;
    if (s.status === "HOST_ASSIGNED") return { name: `rt-${i}`, ticket: s.ticket_id, url: `wss://${s.assignment.ports.gameport.link}` };
    if (["EXPIRED", "CANCELLED"].includes(s.status)) throw new Error(`p${i}: ${s.status}`);
  }
}
const seats = await Promise.all(Array.from({ length: PLAYERS }, (_, i) => new Promise((r) => setTimeout(r, i * 400)).then(() => queue(i + 1))));
log(`assigned: ${[...new Set(seats.map((s) => s.url))].join(", ")}`);
const reports = await Promise.all(seats.map((s) => playSession({ ...s, maxSeconds: 330, until: (r) => r.phases.includes("over") && r.result })));
let bad = 0;
for (const r of reports) {
  log(`${r.name}: phases ${r.phases.join(">")} error=${r.error} match=${r.match ? "yes" : "no"}`);
  if (r.error || !r.match || !r.phases.includes("over")) bad++;
}
const target = new URL(seats[0].url.replace(/^wss/, "https"));
let stopped = false;
for (let i = 0; i < 45 && !stopped; i++) {
  try { await fetch(target, { signal: AbortSignal.timeout(4000) }); await new Promise((r) => setTimeout(r, 2000)); } catch { stopped = true; }
}
log(stopped ? "server stopped itself" : "server still up");
process.exit(bad || !stopped ? 1 : 0);
