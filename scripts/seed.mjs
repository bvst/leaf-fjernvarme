// Fyller databasen med realistiske testdata (en uke med oppvarming, én feilet morgen).
//   node scripts/seed.mjs --local     (wrangler dev)
//   node scripts/seed.mjs --remote    (Cloudflare, mens appen kjører i demomodus)
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const where = process.argv.includes("--remote") ? "--remote" : "--local";
const now = Date.now();
const TZ = "Europe/Oslo";

const parts = (ms) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" }).formatToParts(ms).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, wd: { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday] };
};
const localToUtc = (y, m, d, h, mi) => {
  const naive = Date.UTC(y, m - 1, d, h, mi);
  for (const off of [2, 1]) { const t = naive - off * 3600_000; const p = parts(t); if (p.h === h && p.mi === mi && p.d === d) return t; }
  return naive - 3600_000;
};
const q = (v) => (v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

const sql = [
  "DELETE FROM state; DELETE FROM climate_sessions; DELETE FROM commands; DELETE FROM schedule_runs; DELETE FROM events; DELETE FROM battery_snapshots; DELETE FROM bms_live;",
  "DELETE FROM schedules; INSERT INTO schedules (id, days, time, enabled, lead_min) VALUES (1, '1,2,3,4,5', '07:15', 1, 10);",
];
const t = parts(now);
let n = 0;
for (let i = 7; i >= 1; i--) {
  const day = new Date(Date.UTC(t.y, t.m - 1, t.d - i));
  const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate();
  const wd = ((day.getUTCDay() + 6) % 7) + 1;
  if (wd > 5) continue;
  const target = localToUtc(y, m, d, 7, 15);
  const id = `c_seed${++n}`;
  const date = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  if (i === 3) {
    // En morgen der WiCAN ikke våknet i tide.
    sql.push(`INSERT INTO commands VALUES (${q(id)}, 'start', 'schedule', ${target - 600_000}, ${target + 300_000}, 'expired', ${target + 300_000}, 'Bilen svarte ikke før 07:20');`);
    sql.push(`INSERT INTO schedule_runs (schedule_id, local_date, target_at, command_id, status, notified) VALUES (1, ${q(date)}, ${target}, ${q(id)}, 'failed', 1);`);
    continue;
  }
  const start = target - 600_000 + (60 + n * 37) * 1000; // 1–4 min etter sending
  sql.push(`INSERT INTO commands VALUES (${q(id)}, 'start', 'schedule', ${target - 600_000}, ${target + 300_000}, 'confirmed', ${start}, NULL);`);
  sql.push(`INSERT INTO schedule_runs (schedule_id, local_date, target_at, command_id, status) VALUES (1, ${q(date)}, ${target}, ${q(id)}, 'ok');`);
  sql.push(`INSERT INTO climate_sessions (started_at, ended_at, source, command_id) VALUES (${start}, ${start + 15 * 60_000}, 'schedule', ${q(id)});`);
}
// Manuell start i går ettermiddag
{
  const y = new Date(now - 86400_000); const p = parts(y.getTime());
  const s = localToUtc(p.y, p.m, p.d, 15, 42);
  sql.push(`INSERT INTO commands VALUES ('c_seedapp', 'start', 'app', ${s - 50_000}, ${s + 540_000}, 'confirmed', ${s}, NULL);`);
  sql.push(`INSERT INTO climate_sessions (started_at, ended_at, source, command_id) VALUES (${s}, ${s + 11 * 60_000}, 'app', 'c_seedapp');`);
}
const st = (k, v, ago) => sql.push(`INSERT INTO state VALUES (${q(k)}, ${q(JSON.stringify(v))}, ${now - ago});`);
st("soc", 81.5, 34 * 60_000);
st("charging", "finished", 34 * 60_000);
st("v12", 12.6, 4 * 60_000);
st("climate", "off", 34 * 60_000);
st("device", false, 4 * 60_000);

// Batterihistorikk: ett bilde per døgn i 400 døgn. Sakte aldring, sesongvariasjon i temperatur,
// og en celle (#42) som gradvis blir svakere – slik LeafSpy-brukere ofte ser.
{
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 400; i >= 0; i--) {
    const at = now - i * 86400_000 - 3 * 3600_000 + Math.round(rnd() * 3600_000);
    const age = (400 - i) / 400;
    const doy = new Date(at).getUTCMonth() * 30.4 + new Date(at).getUTCDate();
    const temp = Math.round(8 + 11 * Math.sin(((doy - 110) / 365) * 2 * Math.PI) + (rnd() - 0.5) * 4);
    const hx = Math.round((78.6 - 3.1 * age + (rnd() - 0.5) * 0.4) * 100) / 100;
    const ah = Math.round((52.4 - 2.1 * age + (temp - 10) * 0.03 + (rnd() - 0.5) * 0.2) * 100) / 100;
    const soh = Math.round(79.4 - 3.2 * age); // bilen rapporterer heltall, og verdien faller i trinn
    const soc = Math.round(40 + rnd() * 50);
    const base = 3600 + soc * 5.2;
    const cells = Array.from({ length: 96 }, (_, c) => Math.round(base + (rnd() - 0.5) * 12 - (c === 41 ? 6 + 14 * age : 0)));
    const min = Math.min(...cells), max = Math.max(...cells);
    const avg = Math.round((cells.reduce((a, b) => a + b, 0) / 96) * 10) / 10;
    const temps = [temp, temp + 1, temp];
    sql.push(`INSERT INTO battery_snapshots (at, soc, soh, hx, ah, pack_v, cell_min, cell_max, cell_avg, min_cell, max_cell, temps, cells) VALUES (${at}, ${soc}, ${soh}, ${hx}, ${ah}, ${Math.round(cells.reduce((a, b) => a + b, 0) / 10) / 100}, ${min}, ${max}, ${avg}, ${cells.indexOf(min) + 1}, ${cells.indexOf(max) + 1}, ${q(JSON.stringify(temps))}, ${q(JSON.stringify(cells))});`);
    if (i === 0) {
      for (let c = 0; c < 96; c++) sql.push(`INSERT INTO bms_live VALUES ('c${String(c + 1).padStart(2, "0")}', ${cells[c]}, ${at});`);
    }
  }
}

const file = join(tmpdir(), `leaf-seed-${now}.sql`);
writeFileSync(file, sql.join("\n"));
execFileSync("npx", ["wrangler", "d1", "execute", "leaf", where, "--file", file], { stdio: "inherit" });
console.log(`Testdata lagt inn (${where}).`);
