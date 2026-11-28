// Verifiserer broker-oppførselen arkitekturen bygger på. Kjøres mot lokal EMQX eller EMQX Cloud.
//
//   node scripts/verify-emqx.mjs \
//     --api https://<deployment>:8443/api/v5 --app-id … --app-secret … \
//     --mqtt mqtts://<deployment>:8883 --user verifier --pass … \
//     [--wican-user wican --wican-pass …] [--hook-port 8787 --hook-secret …]
//
// Tester:
//  A  REST-publish fungerer (200/202)
//  B  retained via REST leveres til ny abonnent med retain-flagg
//  C  «dvale»: abonnent kobles brått fra, kommando publiseres, abonnent kobler til på nytt
//     (clean session, som WiCAN) → får den retained kommandoen med en gang
//  D  tom retained via REST sletter den lagrede meldingen
//  E  tilgangsregler: bruker uten lov kan ikke publisere på leaf/v1/cmd
//  F  webhook: regelen poster topic/payload/timestamp/username + hemmelig header,
//     og retained levering til ny abonnent utløser IKKE en ny webhook

import { createServer } from "node:http";
import mqtt from "mqtt";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const API = arg("api", "http://127.0.0.1:18083/api/v5").replace(/\/$/, "");
const APP_ID = arg("app-id", process.env.EMQX_APP_ID);
const APP_SECRET = arg("app-secret", process.env.EMQX_APP_SECRET);
const MQTT_URL = arg("mqtt", "mqtt://127.0.0.1:1883");
const USER = arg("user", "verifier");
const PASS = arg("pass", "verifier-dev-pass");
const WICAN_USER = arg("wican-user", "wican");
const WICAN_PASS = arg("wican-pass", "wican-dev-pass");
const HOOK_PORT = arg("hook-port");
const HOOK_SECRET = arg("hook-secret", "dev-hook-secret");

const T = `leaf/v1/test/${Date.now().toString(36)}`;
const results = [];
const pass = (id, msg) => { results.push({ id, ok: true, msg }); console.log(`✔ ${id} ${msg}`); };
const fail = (id, msg) => { results.push({ id, ok: false, msg }); console.log(`✘ ${id} ${msg}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function restPublish(topic, payload, retain) {
  const res = await fetch(`${API}/publish`, {
    method: "POST",
    headers: { authorization: `Basic ${Buffer.from(`${APP_ID}:${APP_SECRET}`).toString("base64")}`, "content-type": "application/json" },
    body: JSON.stringify({ topic, payload, qos: 1, retain }),
  });
  return { status: res.status, body: await res.text() };
}

function connect(opts = {}) {
  return new Promise((resolve, reject) => {
    const c = mqtt.connect(MQTT_URL, { username: USER, password: PASS, clean: true, reconnectPeriod: 0, connectTimeout: 10_000, protocolVersion: 5, ...opts });
    c.once("connect", () => resolve(c));
    c.once("error", reject);
  });
}

/** Abonner og samle meldinger i `ms` millisekunder. */
async function collect(client, topic, ms) {
  const got = [];
  const t0 = Date.now();
  const onMsg = (t, p, packet) => { if (t === topic) got.push({ payload: p.toString(), retain: packet.retain, after_ms: Date.now() - t0 }); };
  client.on("message", onMsg);
  await client.subscribeAsync(topic, { qos: 1 });
  await sleep(ms);
  client.off("message", onMsg);
  await client.unsubscribeAsync(topic);
  return got;
}

// ---------------------------------------------------------------- A
{
  const r = await restPublish(`${T}/a`, "hei", false);
  r.status === 200 || r.status === 202 ? pass("A", `REST-publish → ${r.status} ${r.body}`) : fail("A", `REST-publish → ${r.status} ${r.body}`);
}

// ---------------------------------------------------------------- B
{
  const topic = `${T}/b`;
  await restPublish(topic, '{"id":"b1"}', true);
  await sleep(300);
  const c = await connect();
  const got = await collect(c, topic, 1500);
  c.end();
  got.length === 1 && got[0].retain && got[0].payload === '{"id":"b1"}'
    ? pass("B", `retained levert til ny abonnent etter ${got[0].after_ms} ms, retain=true`)
    : fail("B", `fikk ${JSON.stringify(got)}`);
  await restPublish(topic, "", true);
}

// ---------------------------------------------------------------- C
{
  const topic = `${T}/c`;
  const sub = await connect({ clientId: `verify-sleeper-${Date.now()}` });
  await sub.subscribeAsync(topic, { qos: 1 });
  sub.stream.destroy(); // «dvale»: radio av, ingen DISCONNECT
  sub.end(true);
  await sleep(500);
  await restPublish(topic, '{"id":"c1","a":"start"}', true);
  await sleep(1000);
  const woke = await connect({ clientId: `verify-sleeper-${Date.now()}` });
  const got = await collect(woke, topic, 1500);
  woke.end();
  got.length >= 1 && got[0].retain
    ? pass("C", `etter «dvale» og ny tilkobling: kommando mottatt etter ${got[0].after_ms} ms (retain=true, ${got.length} stk)`)
    : fail("C", `fikk ${JSON.stringify(got)}`);
  await restPublish(topic, "", true);
}

// ---------------------------------------------------------------- D
{
  const topic = `${T}/d`;
  await restPublish(topic, '{"id":"d1"}', true);
  await sleep(300);
  const notCleared = await restPublish(topic, "", false); // tom, men uten retain: skal IKKE slette
  await sleep(300);
  const c1 = await connect();
  const still = await collect(c1, topic, 1200);
  c1.end();
  const cleared = await restPublish(topic, "", true);
  await sleep(300);
  const c2 = await connect();
  const after = await collect(c2, topic, 1500);
  c2.end();
  const ok = still.some((m) => m.payload === '{"id":"d1"}') && after.length === 0;
  ok
    ? pass("D", `tom melding med retain=true sletter (${cleared.status}); uten retain blir den liggende (${notCleared.status})`)
    : fail("D", `uten retain: ${JSON.stringify(still)}; etter sletting: ${JSON.stringify(after)}`);
}

// ---------------------------------------------------------------- E
{
  const watcher = await connect({ username: WICAN_USER, password: WICAN_PASS, clientId: `verify-watch-${Date.now()}` });
  const got = [];
  watcher.on("message", (t, p) => { if (t === "leaf/v1/cmd" && p.toString().includes("acl-test")) got.push(p.toString()); });
  await watcher.subscribeAsync("leaf/v1/cmd", { qos: 1 });
  const attacker = await connect({ clientId: `verify-attacker-${Date.now()}` }); // 'verifier' har ikke publiseringsrett der
  let reason = "ingen";
  try {
    const pk = await attacker.publishAsync("leaf/v1/cmd", '{"id":"acl-test","a":"start","exp":9999999999}', { qos: 1 });
    reason = pk?.reasonCode != null ? `0x${pk.reasonCode.toString(16)}` : "ingen reason code";
  } catch (e) { reason = `avvist: ${e.message}`; }
  // wican-brukeren skal heller ikke få abonnere på alt
  let subAll = "?";
  try {
    const g = await watcher.subscribeAsync("#", { qos: 0 });
    subAll = g.map((x) => `0x${x.qos.toString(16)}`).join(",");
  } catch (e) { subAll = `avvist: ${e.message}`; }
  await sleep(1000);
  attacker.end(); watcher.end();
  const subDenied = subAll.includes("0x80") || subAll.includes("0x87") || subAll.startsWith("avvist");
  got.length === 0 && subDenied
    ? pass("E", `uautorisert publisering kom ikke fram (PUBACK ${reason}); wican fikk ikke abonnere på # (${subAll})`)
    : fail("E", `meldinger kom fram: ${got.length}; PUBACK ${reason}; abonner # → ${subAll}`);
}

// ---------------------------------------------------------------- F
if (HOOK_PORT) {
  const hits = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      hits.push({ path: req.url, secret: req.headers["x-hook-secret"], body: JSON.parse(body || "{}") });
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(+HOOK_PORT, "127.0.0.1", r));
  const topic = "leaf/v1/test/hook";
  const pub = await connect({ clientId: `verify-hookpub-${Date.now()}` });
  await pub.publishAsync(topic, '{"x":1}', { qos: 1, retain: true });
  // EMQX sjekker connectoren hvert 15. s og holder meldinger i kø imens; vent opptil 35 s.
  const t0 = Date.now();
  while (!hits.some((x) => x.body.payload === '{"x":1}') && Date.now() - t0 < 35_000) await sleep(250);
  await sleep(500);
  const before = hits.length;
  const late = await connect({ clientId: `verify-late-${Date.now()}` });
  await collect(late, topic, 1500); // får retained, skal ikke gi ny webhook
  late.end();
  await pub.publishAsync(topic, "", { qos: 1, retain: true });
  pub.end();
  await sleep(1000);
  server.close();
  const h = hits.find((x) => x.body.payload === '{"x":1}');
  const fieldsOk = h && h.path === "/hook/emqx" && h.secret === HOOK_SECRET && h.body.topic === topic && h.body.payload === '{"x":1}' &&
    Number.isFinite(+h.body.timestamp) && h.body.username === USER;
  const noRetainedHook = hits.slice(before).every((x) => x.body.payload === "");
  fieldsOk && noRetainedHook
    ? pass("F", `webhook mottatt etter ${((Date.now() - t0) / 1000).toFixed(0)} s med felter ${Object.keys(h.body).join(", ")}; retained levering ga ingen ny webhook`)
    : fail("F", `treff: ${JSON.stringify(hits)}`);
}

const bad = results.filter((r) => !r.ok);
console.log(bad.length ? `\n${bad.length} test(er) feilet` : `\nAlle ${results.length} tester OK`);
process.exit(bad.length ? 1 : 0);
