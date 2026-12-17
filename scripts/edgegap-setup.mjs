#!/usr/bin/env node
// Sets up the Edgegap side of this sample through the Edgegap API (no dashboard):
//   registry -> docker build + push (short-lived credentials) -> application -> app version -> matchmaker
// and prints the `supabase secrets set` command for the Edge Functions.
//
//   export EDGEGAP_API_TOKEN="token <your API token>"      # Edgegap dashboard > Account > API tokens
//   SUPABASE_URL=https://<ref>.supabase.co node scripts/edgegap-setup.mjs
//
// Options (env fallback):
//   --name       matchmaker instance name        (EDGEGAP_NAME,    default sumo-supabase)
//   --app        application name                (EDGEGAP_APP,     default sumo-supabase)
//   --tag        image tag + version name        (EDGEGAP_VERSION, default UTC YYYYMMDD-HHMM)
//   --supabase-url  project URL for the game server (SUPABASE_URL; without it the server accepts anyone)
//   --secret     GAME_SERVER_SECRET              (GAME_SERVER_SECRET, default: random, printed)
//   --skip-build reuse the newest tag already in the registry instead of building
//   --no-matchmaker  stop after the app version
//   --delete     stop and remove the matchmaker instance
// Free tier matchmakers run 3 h; run the script again to start it again. Needs Node 22+ and Docker (unless --skip-build).
// The matchmaker URL/token and the secret are printed only, never written to tracked files.
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
const { values: o } = parseArgs({
  options: {
    name: { type: "string", default: process.env.EDGEGAP_NAME ?? "sumo-supabase" },
    app: { type: "string", default: process.env.EDGEGAP_APP ?? "sumo-supabase" },
    tag: { type: "string", default: process.env.EDGEGAP_VERSION ?? stamp },
    "supabase-url": { type: "string", default: process.env.SUPABASE_URL ?? "" },
    secret: { type: "string", default: process.env.GAME_SERVER_SECRET ?? "" },
    "skip-build": { type: "boolean", default: false },
    "no-matchmaker": { type: "boolean", default: false },
    delete: { type: "boolean", default: false },
  },
});
let auth = process.env.EDGEGAP_API_TOKEN;
if (!auth) throw new Error('Set EDGEGAP_API_TOKEN (the value starts with "token ").');
if (!/^(token|Bearer) /.test(auth)) auth = `token ${auth}`;

const API = process.env.EDGEGAP_API_URL ?? "https://api.edgegap.com";
const MM = `${API}/v3/managed-services/matchmaking`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = new URL("..", import.meta.url);

async function api(method, path, body, ok404 = false) {
  const res = await fetch(API + path, {
    method,
    headers: { authorization: auth, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (ok404 && res.status === 404) return null;
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
const run = (cmd, args, input) => {
  const r = spawnSync(cmd, args, { stdio: [input ? "pipe" : "inherit", "inherit", "inherit"], input, cwd: root });
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed`);
};

async function findMatchmaker() {
  const list = (await api("GET", "/v3/managed-services/matchmaking/instances?limit=100")).data ?? [];
  return list.find((i) => i.name === o.name);
}

if (o.delete) {
  const inst = await findMatchmaker();
  if (!inst) process.exit(console.log(`matchmaker '${o.name}' not found`) ?? 0);
  if (inst.status !== "stopped") {
    await api("POST", `/v3/managed-services/matchmaking/instances/${inst.id}/stop`);
    for (let i = 0; i < 60 && (await api("GET", `/v3/managed-services/matchmaking/instances/${inst.id}`)).status !== "stopped"; i++) await sleep(5000);
  }
  await api("DELETE", `/v3/managed-services/matchmaking/instances/${inst.id}`);
  console.log(`matchmaker '${o.name}' deleted`);
  process.exit(0);
}

// 1. Registry (POST is idempotent, no body)
const reg = await api("POST", "/v3/container-registry");
const image = `${reg.project}/${o.app}`;
console.log(`registry: ${reg.registry_host}/${reg.project}`);

// 2. Build and push with short-lived credentials (deleted afterwards)
let tag = o.tag;
if (!o["skip-build"]) {
  const cred = await api("POST", "/v3/container-registry/short-lived-credentials", { label: "sumo-supabase-setup" });
  try {
    run("docker", ["login", reg.registry_host, "--username", cred.username, "--password-stdin"], cred.secret);
    const ref = `${reg.registry_host}/${image}:${tag}`;
    run("docker", ["build", "--platform", "linux/amd64", "-t", ref, "."]);
    run("docker", ["push", ref]);
  } finally {
    await api("DELETE", `/v3/container-registry/short-lived-credentials/${cred.id}`).catch(() => {});
    spawnSync("docker", ["logout", reg.registry_host], { stdio: "ignore" });
  }
} else {
  const tags = await api("GET", `/v1/container-registry/images/${encodeURIComponent(image)}/tags`).catch(() => null);
  console.log(`--skip-build: using tag ${tag}${tags ? "" : " (not checked)"}`);
}

// 3. Application (409 = exists) and version
const icon = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
await api("POST", "/v1/app", { name: o.app, is_active: true, image: icon }).catch((e) => { if (!/ 409 /.test(e.message)) throw e; });
const secret = o.secret || randomBytes(32).toString("hex");
const envs = [{ key: "REQUIRE_TICKET", value: "1", is_hidden: false }, { key: "GAME_SERVER_SECRET", value: secret, is_hidden: true }];
if (o["supabase-url"]) envs.push({ key: "SUPABASE_URL", value: o["supabase-url"], is_hidden: false });
const existing = await api("GET", `/v1/app/${o.app}/version/${tag}`, undefined, true);
if (!existing) {
  await api("POST", `/v1/app/${o.app}/version`, {
    name: tag, is_active: true, docker_repository: reg.registry_host, registry_profile: "Edgegap",
    docker_image: image, docker_tag: tag, req_cpu: 256, req_memory: 512, req_video: 0, max_duration: 30,
    ports: [{ port: 7777, protocol: "WS", to_check: false, tls_upgrade: true, name: "gameport" }],
    envs,
  });
  console.log(`app version: ${o.app} / ${tag}`);
} else console.log(`app version ${tag} already exists, kept (its env vars are unchanged)`);

// 4. Matchmaker from edgegap/matchmaker-config.json (idempotent by name)
let access = null;
if (!o["no-matchmaker"]) {
  let inst = await findMatchmaker();
  if (!inst) {
    const config = JSON.parse(await readFile(new URL("edgegap/matchmaker-config.json", root), "utf8"));
    for (const p of Object.values(config.profiles)) p.application = { name: o.app, version: tag };
    inst = await api("POST", "/v3/managed-services/matchmaking/instances", {
      name: o.name, description: "Supabase + Edgegap Sumo Push", config, tier: "free", location: null, service_version: "3.3.3",
    });
    console.log(`matchmaker '${o.name}' created`);
  } else console.log(`matchmaker '${o.name}' reused (its config still points at the version it was created with)`);
  if (inst.status !== "running") await api("POST", `/v3/managed-services/matchmaking/instances/${inst.id}/start`);
  for (let i = 0; i < 60; i++) {
    access = await api("GET", `/v3/managed-services/matchmaking/instances/${inst.id}/access`);
    if (access.url && access.token) break;
    await sleep(5000);
  }
  if (!access?.url) throw new Error("matchmaker did not start in time");
}

console.log("\nDone. Next, in the Supabase project:\n");
if (access) {
  console.log(`  npx supabase secrets set EDGEGAP_MM_URL=${access.url} EDGEGAP_MM_TOKEN=${access.token} GAME_SERVER_SECRET=${secret}`);
} else console.log(`  npx supabase secrets set GAME_SERVER_SECRET=${secret}`);
console.log("  npx supabase functions deploy matchmaking");
console.log("  npx supabase functions deploy report-match");
console.log(`\nApp version ${o.app} / ${tag}. The values above are printed only: keep them out of git.`);
