// Backups: (1) daily snapshots of all data kept in storage under backup/<time>,
// (2) an email to the admin when a GW's deadline passes, with an Excel of everyone's picks
// and a full data backup file that can be restored from Admin → Data.
import { db, getPlayers, getPreds, getConfig } from "./store.mjs";
import { buildXlsx } from "./xlsx.mjs";
import { gwRows } from "./scoring.mjs";
import { sendMail, mailEnabled } from "./mail.mjs";

export const KEEP_SNAPSHOTS = 14;
const SKIP = (k) => k.startsWith("backup/") || k.startsWith("fail/") || k === "__probe__";

export async function exportAll() {
  const d = await db();
  const keys = (await d.list("")).filter((k) => !SKIP(k));
  const data = {};
  await Promise.all(keys.map(async (k) => { data[k] = await d.get(k); }));
  return { exportedAt: new Date().toISOString(), data };
}

export async function listSnapshots() {
  const keys = await (await db()).list("backup/");
  return keys.sort().reverse(); // newest first
}

export async function takeSnapshot(reason = "daily") {
  const d = await db();
  const snap = await exportAll();
  snap.reason = reason;
  const key = `backup/${snap.exportedAt.replace(/[:.]/g, "-")}`;
  await d.set(key, snap);
  const all = await listSnapshots();
  for (const old of all.slice(KEEP_SNAPSHOTS)) await d.del(old);
  return { key, records: Object.keys(snap.data).length };
}

export async function getSnapshot(key) {
  if (!String(key).startsWith("backup/")) throw new Error("Not a backup");
  return (await db()).get(key);
}

const sc = (p, id) => p?.scores?.[id] ?? "";

/** Excel of one GW: everyone's picks, the questions, and points if any results are in. */
export async function gwWorkbook(gw) {
  const [players, preds, cfg] = await Promise.all([getPlayers(), getPreds(gw.gw), getConfig()]);
  const names = Object.fromEntries(players.map((p) => [p.id, p.name]));
  const label = (m) => `${m.home} v ${m.away}`;
  const qs = gw.questions || [], scen = gw.scenarios || [];
  const ids = Object.keys(preds).sort((a, b) => (names[a] || a).localeCompare(names[b] || b));
  const picks = [["Player", "Saved at (IST)", ...gw.matches.map(label), "Joker", ...qs.map((_, i) => `B${i + 1}`), "Scenarios"]];
  const ist = (iso) => iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
  for (const pid of ids) {
    const p = preds[pid];
    const jm = gw.matches.find((m) => m.id === p.joker);
    picks.push([names[pid] || p.name || pid, ist(p.ts), ...gw.matches.map((m) => sc(p, m.id)), jm ? label(jm) : "",
      ...qs.map((q) => p.answers?.[q.id] ?? ""), (p.scenarios || []).map((n) => `S${n}`).join(", ")]);
  }
  const questions = [["Item", "Question / scenario", "Points", "Answer / happened?"],
    ...qs.map((q, i) => [`B${i + 1}`, q.text, q.points, q.answer ? `${q.answer}${q.tolerance ? ` (±${q.tolerance})` : ""}` : ""]),
    ...scen.map((s) => [`S${s.n}`, s.text, s.points ?? s.n, s.hit === true ? "Yes" : s.hit === false ? "No" : ""]),
    ...gw.matches.map((m) => [label(m), "Result", "", m.h != null && m.a != null ? `${m.h}-${m.a}` : ""])];
  const sheets = [{ name: `GW${gw.gw} picks`, rows: picks }, { name: "Questions & results", rows: questions }];
  if (gw.matches.some((m) => m.h != null && m.a != null)) {
    const rows = gwRows(gw, preds, players, cfg.points);
    sheets.push({ name: "Points so far", rows: [["#", "Player", "PP", "GD", "CW", "Joker", ...qs.map((_, i) => `B${i + 1}`), "Scenarios", "Total"],
      ...rows.map((r) => [r.rank, r.name, r.PP, r.GD, r.CW, r.J, ...qs.map((q) => r.bonus?.[q.id] || 0), r.S, r.T])] });
  }
  return { buffer: buildXlsx(sheets), count: ids.length };
}

export function adminRecipients() {
  return (process.env.ADMIN_EMAIL || process.env.GMAIL_USER || "").split(",").map((s) => s.trim()).filter(Boolean);
}

/** Email the admin a GW's picks (Excel) plus a full backup file. */
export async function mailGwBackup(gw, why = "deadline passed") {
  const to = adminRecipients();
  if (!mailEnabled() || !to.length) throw new Error("Email isn't set up (GMAIL_USER / GMAIL_APP_PASSWORD / ADMIN_EMAIL)");
  const { buffer, count } = await gwWorkbook(gw);
  const snap = await takeSnapshot(`GW${gw.gw} ${why}`);
  const full = await getSnapshot(snap.key);
  const day = new Date().toISOString().slice(0, 10);
  const ok = await sendMail(to.join(","), `SFFC Predictor — GW${gw.gw} picks backup (${why})`,
    `<div style="font-family:Arial,sans-serif;font-size:14px">GW${gw.gw}: ${why}. <b>${count}</b> predictions are locked in.<br><br>
     Attached:<br>• <b>GW${gw.gw}-picks.xlsx</b>: everyone's picks, the questions and scenarios${gw.matches.some((m) => m.h != null) ? ", and points so far" : ""}<br>
     • <b>sffc-predictor-backup-${day}.json</b>: the full site data. Restore it from Admin → Data → Restore if ever needed.<br><br>No action needed.</div>`,
    [
      { filename: `GW${gw.gw}-picks.xlsx`, content: buffer, contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      { filename: `sffc-predictor-backup-${day}.json`, content: Buffer.from(JSON.stringify(full)), contentType: "application/json" },
    ]);
  if (!ok) throw new Error("Sending the email failed — check the function log");
  return { to, count, snapshot: snap.key };
}
