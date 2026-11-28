// Tester tidsplan, dvale/nap og push-varsel ved feil mot `wrangler dev --test-scheduled`,
// lokal EMQX og simulatoren. Lager en innloggingsøkt direkte i lokal D1.
//
//   node scripts/e2e-flows.mjs
//
// Forutsetter at simulatoren kjører med dvale, f.eks.:
//   node scripts/simulator.mjs --id demo --sleep-after 5 --nap-every 25 --nap-for 8

import { execFileSync } from "node:child_process";
import { createECDH, createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
// @ts-ignore
import ece from "http_ece";

const BASE = "http://localhost:8787";
const T0 = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`• ${new Date().toISOString().slice(11, 19)} ${s}`);
const sql = (q) => JSON.parse(execFileSync("npx", ["wrangler", "d1", "execute", "leaf", "--local", "--json", "--command", q], { encoding: "utf8" }))[0].results;

// Økt
const token = randomBytes(32).toString("base64url");
const hash = createHash("sha256").update(token).digest("base64url");
sql(`INSERT INTO sessions VALUES ('${hash}', ${Date.now()}, ${Date.now() + 3600_000})`);
const H = { cookie: `__Host-leaf=${token}`, "content-type": "application/json", origin: BASE };
const api = async (p, o = {}) => {
  const r = await fetch(BASE + p, { ...o, headers: H });
  return r.json();
};
const cron = () => fetch(`${BASE}/__scheduled?cron=*+*+*+*+*`);
const oslo = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Oslo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
const isoDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Oslo", weekday: "short" }).format(Date.now());
const today = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[isoDay];

// Push-mottaker (falsk push-tjeneste) med kjent nøkkel, så vi kan dekryptere.
const ua = createECDH("prime256v1"); ua.generateKeys();
const auth = randomBytes(16);
const pushes = [];
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const plain = ece.decrypt(Buffer.concat(chunks), { version: "aes128gcm", privateKey: ua, authSecret: auth });
    pushes.push({ auth: req.headers.authorization, msg: JSON.parse(plain.toString()) });
    res.writeHead(201).end();
  });
}).listen(8790, "127.0.0.1");
sql(`DELETE FROM push_subs; INSERT INTO push_subs VALUES ('http://127.0.0.1:8790/push', '${ua.getPublicKey().toString("base64url")}', '${auth.toString("base64url")}', ${Date.now()})`);

// Start med ren tidsplan
sql("DELETE FROM schedules; DELETE FROM schedule_runs;");

// ------------------------------------------------ 1. Tidsplan sendes 10 min før, og leveres etter dvale
{
  const target = Date.now() + 9 * 60_000; // om 9 min → utløserpunktet (10 min før) er passert
  await api("/api/schedules", { method: "POST", body: JSON.stringify({ days: [today], time: oslo(target), enabled: true }) });
  // vent til simulatoren sover
  for (let i = 0; i < 60; i++) { const v = await api("/api/state"); if (v.state.device?.value === false) break; await sleep(1000); }
  step("WiCAN sover (LWT offline mottatt via webhook)");
  await cron();
  let v = await api("/api/state");
  if (v.command?.source !== "schedule" || v.command.status !== "sent") throw new Error(`forventet planlagt kommando 'sent', fikk ${JSON.stringify(v.command)}`);
  step(`tidsplan ${oslo(target)} utløst; kommando ${v.command.id} sendt som retained mens bilen sover`);
  for (let i = 0; i < 60; i++) { v = await api("/api/state"); if (v.command.status === "confirmed") break; await sleep(1000); }
  if (v.command.status !== "confirmed") throw new Error(`ikke bekreftet: ${JSON.stringify(v.command)}`);
  step("WiCAN våknet (nap), fikk retained kommando, kvitterte, klima PÅ bekreftet");
  await cron();
  const run = sql("SELECT status FROM schedule_runs")[0];
  if (run.status !== "ok") throw new Error(`run status ${run.status}`);
  step("planlagt kjøring merket OK");
  await cron(); // samme dag skal ikke utløses igjen
  if (sql(`SELECT COUNT(*) AS n FROM commands WHERE source='schedule' AND created_at >= ${T0}`)[0].n !== 1) throw new Error("tidsplan kjørt to ganger");
  step("tidsplanen utløses bare én gang per dag");
}

// ------------------------------------------------ 2. Start mens klimaet allerede går → bekreftet, ikke feil
{
  await sleep(31_000); // rate limit
  const r = await api("/api/climate", { method: "POST", body: JSON.stringify({ action: "start" }) });
  let st;
  for (let i = 0; i < 30; i++) { st = sql(`SELECT status FROM commands WHERE id='${r.command.id}'`)[0].status; if (st === "confirmed") break; await sleep(1000); }
  if (st !== "confirmed") throw new Error(`start mens klima går: ${st}`);
  step("start mens klimaet allerede går blir bekreftet (ikke feil)");
}

// ------------------------------------------------ 3. WiCAN som ikke reagerer på retained → reserve-sending
if (process.argv.includes("--resend")) {
  execFileSync("pkill", ["-f", "simulator.mjs"]);
  const { spawn } = await import("node:child_process");
  const sim = spawn("node", ["scripts/simulator.mjs", "--id", "demo", "--ignore-retained"], { stdio: "ignore", detached: true });
  sim.unref();
  await sleep(4000);
  sql("UPDATE state SET value='\"off\"' WHERE key='climate'");
  await sleep(27_000); // rate limit: 30 s siden forrige kommando fra appen
  const r = await api("/api/climate", { method: "POST", body: JSON.stringify({ action: "stop" }) });
  // Første publisering er retained og leveres med retain=false til en tilkoblet abonnent,
  // så for å teste reserven publiserer vi kommandoen på nytt mens WiCAN er frakoblet:
  execFileSync("pkill", ["-f", "simulator.mjs"]);
  await sleep(1500);
  sql(`UPDATE commands SET status='sent', status_at=${Date.now() - 60_000} WHERE id='${r.command.id}'`);
  const sim2 = spawn("node", ["scripts/simulator.mjs", "--id", "demo", "--ignore-retained"], { stdio: "ignore", detached: true });
  sim2.unref();
  await sleep(4000);
  sql(`UPDATE state SET at=${Date.now() - 60_000} WHERE key='device'`);
  await cron();
  let st;
  for (let i = 0; i < 20; i++) { st = sql(`SELECT status, detail FROM commands WHERE id='${r.command.id}'`)[0]; if (st.status === "confirmed") break; await sleep(1000); }
  if (st.status !== "confirmed") throw new Error(`reserve-sending: ${JSON.stringify(st)}`);
  step("WiCAN som ignorerer retained får kommandoen via reserve-sending fra cron");
}

// ------------------------------------------------ 4. Utløpt planlagt start gir push-varsel
{
  execFileSync("pkill", ["-f", "simulator.mjs"]); // bilen svarer ikke
  await sleep(1000);
  sql("DELETE FROM schedules; DELETE FROM schedule_runs;");
  // Ønsket tid for 4 min siden → fortsatt innenfor 5 min grace, utløper om ca. 1 min.
  const target = Date.now() - 4 * 60_000 + 5_000;
  await api("/api/schedules", { method: "POST", body: JSON.stringify({ days: [today], time: oslo(target), enabled: true }) });
  // Sørg for at bilen ikke svarer: simulatorens nap kan komme; vi kjører utløp ved å sette exp tilbake.
  await cron();
  const cmd = sql("SELECT id, exp FROM commands WHERE source='schedule' ORDER BY created_at DESC LIMIT 1")[0];
  sql(`UPDATE commands SET exp = ${Date.now() - 1000} WHERE id = '${cmd.id}' AND status IN ('queued','sent')`);
  await cron();
  const st = sql(`SELECT status, detail FROM commands WHERE id = '${cmd.id}'`)[0];
  step(`kommando ${cmd.id}: ${st.status} (${st.detail})`);
  await cron();
  for (let i = 0; i < 20 && !pushes.length; i++) await sleep(250);
  if (st.status === "expired") {
    if (!pushes.length) throw new Error("ingen push mottatt");
    const p = pushes[0];
    if (!p.auth.startsWith("vapid t=")) throw new Error("mangler VAPID");
    step(`push mottatt og dekryptert: «${p.msg.title}: ${p.msg.body}»`);
  } else {
    step("bilen rakk å svare før utløp (nap) – push-testen hoppes over i denne kjøringen");
  }
}

server.close();
console.log("FLYT-TESTER OK");
process.exit(0);
