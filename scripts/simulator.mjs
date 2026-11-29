// Simulert WiCAN Pro + Leaf, over ekte MQTT. Oppfører seg som planlagt WiCAN-oppsett:
//  - publiserer wican/<id>/status (retained, LWT offline) og wican/<id>/autopid
//  - abonnerer på leaf/v1/cmd (retained) og kvitterer på leaf/v1/ack
//  - «sover» (kobler brått fra, uten DISCONNECT, så LWT slår inn) og tar «naps»
//
//   node scripts/simulator.mjs --url mqtt://127.0.0.1:1883 --user wican --pass wican-dev-pass --id demo
//     [--sleep-after 60] [--nap-every 30] [--nap-for 15] [--climate-min 15] [--speed 1]
//
// --speed 60 får klima til å gå 60× fortere (15 min klima = 15 s).

import mqtt from "mqtt";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const URL_ = arg("url", "mqtt://127.0.0.1:1883");
const USER = arg("user", "wican");
const PASS = arg("pass", "wican-dev-pass");
const ID = arg("id", "demo");
const SLEEP_AFTER = +arg("sleep-after", 0);   // s våken uten lading/klima før dvale (0 = aldri)
const NAP_EVERY = +arg("nap-every", 300);     // s mellom naps
const NAP_FOR = +arg("nap-for", 20);          // s våken per nap
const CLIMATE_MIN = +arg("climate-min", 15);
const SPEED = +arg("speed", 1);
const CA = arg("ca");
const IGNORE_RETAINED = process.argv.includes("--ignore-retained"); // test av reserve-sending

const car = { soc: 64.5, charging: process.argv.includes("--charging"), climate: false, climateSince: 0, v12: 12.6 };
const executed = new Set(); // tapes ved dvale, som variabler i et WiCAN-skript
let client = null;
let awakeSince = 0;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function autopid() {
  const v12 = car.charging || car.climate ? 13.9 : car.v12;
  return {
    soc: car.soc, chg: car.charging ? 4 : 1, ac_relay: car.charging ? 32 : 0, qc_relay: 0,
    hvac_b0: car.climate ? 0x10 : 0, hvac_b1: car.climate ? 0x4b : 0, battery_voltage: v12,
  };
}

// LBC-data (grupper 01/02/04 + 0x5BC), slik WiCAN-profilen wican/leaf-aze0.json publiserer dem.
// Sendes i to meldinger for å teste at backend setter sammen biter.
function lbc() {
  const base = 3600 + car.soc * 5.2;
  const cells = {};
  for (let c = 1; c <= 96; c++) cells[`c${String(c).padStart(2, "0")}`] = Math.round(base + (Math.random() - 0.5) * 12 - (c === 42 ? 18 : 0));
  return [
    { lbc_hx: 75.42, lbc_ah: 50.31, soh_b4: 76 << 1, lbc_t1: 11, lbc_t2: 12, lbc_t3: 255, lbc_t4: 11, lbc_packv: 381.6,
      ...Object.fromEntries(Object.entries(cells).slice(0, 48)) },
    Object.fromEntries(Object.entries(cells).slice(48)),
  ];
}
let lastLbc = 0;
const LBC_EVERY = +arg("lbc-every", 300); // s, som autopid-perioden i profilen

function wake(reason) {
  if (client) return;
  executed.clear();
  awakeSince = Date.now();
  log(`våkner (${reason})`);
  client = mqtt.connect(URL_, {
    username: USER, password: PASS, clientId: `wican-${ID}`, clean: true, reconnectPeriod: 0,
    protocolVersion: 4, ...(CA ? { ca: CA } : {}),
    will: { topic: `wican/${ID}/status`, payload: '{"status":"offline"}', retain: true, qos: 1 },
  });
  client.on("connect", () => {
    log("koblet til broker");
    client.publish(`wican/${ID}/status`, '{"status":"online"}', { retain: true, qos: 1 });
    client.subscribe("leaf/v1/cmd", { qos: 1 });
    client.publish(`wican/${ID}/autopid`, JSON.stringify(autopid()));
  });
  client.on("message", (topic, buf, packet) => {
    const s = buf.toString();
    if (!s) return;
    if (IGNORE_RETAINED && packet.retain) { log("ignorerer retained kommando (--ignore-retained)"); return; }
    let cmd; try { cmd = JSON.parse(s); } catch { return; }
    log(`kommando ${cmd.a} ${cmd.id} (retained=${packet.retain})`);
    const ack = (r) => client.publish("leaf/v1/ack", JSON.stringify({ id: cmd.id, r }), { qos: 1 });
    if (executed.has(cmd.id)) { log("allerede utført → dup"); return ack("dup"); }
    executed.add(cmd.id);
    if (cmd.exp * 1000 < Date.now()) return ack("expired");
    ack("sent"); // her ville WiCAN sendt 0x679/0x5C0 + 25 × 0x56E på ch-bussen
    setTimeout(() => {
      car.climate = cmd.a === "start";
      car.climateSince = Date.now();
      log(`klima ${car.climate ? "PÅ" : "AV"}`);
      client?.publish(`wican/${ID}/autopid`, JSON.stringify(autopid()));
    }, 3000);
  });
  client.on("error", (e) => log("mqtt-feil:", e.message));
}

function sleep() {
  if (!client) return;
  log("sovner (brå frakobling → LWT offline)");
  client.stream.destroy(); // ingen ren DISCONNECT, slik en WiCAN som skrur av radio oppfører seg
  client.end(true);
  client = null;
  setTimeout(() => nap(), NAP_EVERY * 1000);
}

function nap() {
  if (client) return;
  wake("nap");
  setTimeout(() => { if (!car.climate && !car.charging) sleep(); }, NAP_FOR * 1000);
}

setInterval(() => {
  if (car.climate && Date.now() - car.climateSince > (CLIMATE_MIN * 60_000) / SPEED) {
    car.climate = false;
    log("klima AV (bilens tidsgrense)");
  }
  if (!client) return;
  client.publish(`wican/${ID}/autopid`, JSON.stringify(autopid()));
  // LBC polles bare når bilen er våken (pause voltage 13,0 V i WiCAN): lading eller klima.
  const awake = car.charging || car.climate;
  if (awake && Date.now() - lastLbc > LBC_EVERY * 1000) {
    lastLbc = Date.now();
    for (const part of lbc()) client.publish(`wican/${ID}/autopid`, JSON.stringify(part));
    log("LBC-data publisert");
  }
  if (SLEEP_AFTER && !car.climate && !car.charging && Date.now() - awakeSince > SLEEP_AFTER * 1000) sleep();
}, 5000);

process.on("SIGINT", () => { client?.end(); process.exit(0); });
wake("start");
