// Runs every 15 minutes on Netlify:
//  • when a GW's deadline has passed, emails the admin its picks (Excel) + a full backup — once per GW
//  • keeps a daily snapshot of all data (last 14 kept), restorable from Admin → Data
import { getGw, listGwNumbers, db } from "../../lib/store.mjs";
import { mailGwBackup, takeSnapshot, listSnapshots } from "../../lib/backup.mjs";
import { mailEnabled } from "../../lib/mail.mjs";

export const config = { schedule: "*/15 * * * *" };

export default async () => {
  const log = [];
  try {
    const now = Date.now();
    for (const n of await listGwNumbers()) {
      const gw = await getGw(n);
      if (!gw || gw.status !== "open" || !gw.deadline || now < Date.parse(gw.deadline) || gw.backupMailedAt) continue;
      if (now - Date.parse(gw.deadline) > 3 * 864e5) continue; // only recent deadlines; older GWs use "Email backup now"
      if (!mailEnabled()) { log.push(`GW${n}: email not set up`); continue; }
      try {
        const r = await mailGwBackup(gw, "deadline passed");
        const fresh = await getGw(n); // re-read so nothing an admin saved meanwhile is lost
        fresh.backupMailedAt = new Date().toISOString();
        await (await db()).set(`gw/${n}`, fresh);
        log.push(`GW${n}: emailed ${r.count} picks to ${r.to.join(", ")}`);
      } catch (e) { log.push(`GW${n}: ${e.message}`); }
    }
    const last = (await listSnapshots())[0];
    const lastAt = last ? Date.parse(last.slice(7).replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z$/, "T$1:$2:$3.$4Z")) : 0;
    if (!lastAt || now - lastAt > 23 * 3600e3) log.push(`snapshot: ${(await takeSnapshot("daily")).key}`);
  } catch (e) {
    log.push("error: " + e.message);
  }
  console.log("[backup-cron]", log.join(" | ") || "nothing to do");
  return new Response("ok");
};
