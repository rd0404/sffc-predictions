// Storage: Netlify Blobs in production. Set LOCAL_STORE_DIR to use plain JSON files instead (local testing).
//
// Keys
//   config                 league settings
//   players                [{ id, name, email, salt, pinHash, active }]
//   gw/<n>                 gameweek: deadline, matches, questions, scenarios, status
//   pred/<n>/<playerId>    one player's prediction for a gameweek
//   final/<n>              locked snapshot of a finished gameweek (gw + preds + rows). Never rewritten
//                          unless an admin unlocks it on purpose.
//   fail/<playerId>        wrong-passkey counter (lockout)

import { promises as fs } from "node:fs";
import path from "node:path";

let impl = null;

function fileStore(dir) {
  const file = (k) => path.join(dir, encodeURIComponent(k) + ".json");
  return {
    async get(k) {
      try { return JSON.parse(await fs.readFile(file(k), "utf8")); } catch { return null; }
    },
    async set(k, v) { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(file(k), JSON.stringify(v)); },
    async del(k) { try { await fs.unlink(file(k)); } catch {} },
    async list(prefix) {
      try {
        return (await fs.readdir(dir)).filter((f) => f.endsWith(".json"))
          .map((f) => decodeURIComponent(f.slice(0, -5))).filter((k) => k.startsWith(prefix));
      } catch { return []; }
    },
  };
}

/*
 * Netlify Blobs with automatic fallback — the same fix as the SFFC site.
 * Every read/write is tried on each way of connecting, in order, until one works:
 *   1. Netlify's automatic credentials, strong consistency (normal case)
 *   2. Netlify's automatic credentials, default consistency
 *   3. A saved token: NETLIFY_SITE_ID + NETLIFY_BLOBS_TOKEN env vars (backup if 1–2 break)
 * The first one that works is remembered, so normal requests pay no extra cost.
 */
const STORE = "sffc-predictor";
let blobsMod = null;
let preferred = 0;

function candidates(getStore) {
  const list = [
    { name: "automatic", make: () => getStore({ name: STORE, consistency: "strong" }) },
    { name: "automatic-eventual", make: () => getStore(STORE) },
  ];
  const siteID = (process.env.NETLIFY_SITE_ID || "").trim();
  const token = (process.env.NETLIFY_BLOBS_TOKEN || "").trim();
  if (siteID && token) list.push({ name: "manual-token", make: () => getStore({ name: STORE, siteID, token }) });
  return list;
}

/** Run op(store) on each connection until one works. Exported for tests. */
export async function withFallback(list, op) {
  let firstErr = null;
  const order = [preferred, ...list.map((_, i) => i).filter((i) => i !== preferred)].filter((i) => i < list.length);
  for (const i of order) {
    try {
      const out = await op(list[i].make());
      if (i !== preferred) { console.warn(`[blobs] using "${list[i].name}" connection`); preferred = i; }
      return out;
    } catch (e) {
      if (!firstErr) firstErr = e;
      console.error(`[blobs] "${list[i].name}" failed: ${e.message}`);
    }
  }
  const err = new Error("Storage unavailable: " + (firstErr?.message || "Netlify Blobs is not configured"));
  err.storage = true;
  throw err;
}

async function blobStore() {
  blobsMod = blobsMod || (await import("@netlify/blobs"));
  const run = (op) => withFallback(candidates(blobsMod.getStore), op);
  return {
    get: (k) => run((s) => s.get(k, { type: "json" })),
    set: (k, v) => run((s) => s.setJSON(k, v)),
    del: (k) => run((s) => s.delete(k)),
    list: (prefix) => run(async (s) => {
      const out = [];
      for await (const page of s.list({ prefix, paginate: true })) out.push(...page.blobs.map((b) => b.key));
      return out;
    }),
  };
}

/** Test each connection separately — shown on Admin → Data → Storage check. */
export async function probeStorage() {
  if (process.env.LOCAL_STORE_DIR) return { mode: "local files", ok: true };
  blobsMod = blobsMod || (await import("@netlify/blobs"));
  const res = { tokenSet: !!(process.env.NETLIFY_SITE_ID && process.env.NETLIFY_BLOBS_TOKEN), connections: [] };
  for (const c of candidates(blobsMod.getStore)) {
    try {
      const s = c.make();
      await s.setJSON("__probe__", { at: new Date().toISOString() });
      const back = await s.get("__probe__", { type: "json" });
      res.connections.push({ name: c.name, ok: !!back });
    } catch (e) { res.connections.push({ name: c.name, ok: false, error: e.message }); }
  }
  res.ok = res.connections.some((c) => c.ok);
  return res;
}

export const isStorageError = (e) => !!(e && (e.storage || /blobs|401|403|unauthor|forbidden|credential|not configured|uncachedEdgeURL/i.test(String(e.message || e))));

export async function db() {
  if (!impl) impl = process.env.LOCAL_STORE_DIR ? fileStore(process.env.LOCAL_STORE_DIR) : await blobStore();
  return impl;
}

export const DEFAULT_CONFIG = {
  name: "SFFC Predictor League",
  season: "2026-27",
  scenarioPicks: 3,
  requirePasskey: false, // players just pick their name; switch on in Admin → Settings
  points: { pp: 3, gd: 1, cw: 0.5 },
  phases: [
    { id: "p1", name: "Phase 1", from: 1, to: 19 },
    { id: "p2", name: "Phase 2", from: 20, to: 38 },
  ],
};

export async function getConfig() {
  const d = await db();
  return { ...DEFAULT_CONFIG, ...((await d.get("config")) || {}) };
}

export async function getPlayers() {
  return (await (await db()).get("players")) || [];
}

export async function listGwNumbers() {
  const keys = await (await db()).list("gw/");
  return keys.map((k) => Number(k.split("/")[1])).filter(Number.isFinite).sort((a, b) => a - b);
}

export async function getGw(n) {
  return (await db()).get(`gw/${n}`);
}

export async function getPreds(n) {
  const d = await db();
  const keys = await d.list(`pred/${n}/`);
  const vals = await Promise.all(keys.map((k) => d.get(k)));
  const out = {};
  keys.forEach((k, i) => { if (vals[i]) out[k.split("/")[2]] = vals[i]; });
  return out;
}

export const slug = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
