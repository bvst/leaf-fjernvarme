// Setter opp en LOKAL EMQX 5 (åpen kildekode) likt det vi skal ha i EMQX Cloud Serverless:
// brukere, tilgangsregler (avvis alt annet), API-nøkkel og webhook-regel til Worker-en.
// Brukes til utvikling og til å verifisere oppførselen før vi stoler på skyen.
//
//   node scripts/local-emqx-setup.mjs [--dashboard http://127.0.0.1:18083] [--hook http://127.0.0.1:8787]
//
// Skriver API-nøkkelen til .dev.vars (EMQX_APP_ID / EMQX_APP_SECRET).

import { readFileSync, writeFileSync, existsSync } from "node:fs";

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const DASH = arg("dashboard", "http://127.0.0.1:18083");
const HOOK = arg("hook", "http://127.0.0.1:8787");
const ADMIN_PASS = arg("admin-pass", process.env.EMQX_ADMIN_PASS || "testpass123");
const HOOK_SECRET = arg("hook-secret", "dev-hook-secret");

const USERS = [
  { user_id: "wican", password: "wican-dev-pass" },
  { user_id: "ovms", password: "ovms-dev-pass" },
  { user_id: "verifier", password: "verifier-dev-pass" },
];

// Tilgangsregler: de samme legges inn i EMQX Cloud-konsollen (se docs/oppsett-emqx.md).
const RULES = [
  { username: "wican", rules: [
    { action: "publish", permission: "allow", topic: "wican/+/status" },
    { action: "publish", permission: "allow", topic: "wican/+/autopid" },
    { action: "publish", permission: "allow", topic: "leaf/v1/ack" },
    { action: "subscribe", permission: "allow", topic: "leaf/v1/cmd" },
  ] },
  { username: "ovms", rules: [
    { action: "all", permission: "allow", topic: "ovms/#" },
  ] },
  { username: "verifier", rules: [
    { action: "all", permission: "allow", topic: "leaf/v1/test/#" },
    { action: "subscribe", permission: "allow", topic: "leaf/v1/cmd" },
  ] },
];

let token;
async function call(method, path, body, okStatuses = [200, 201, 204]) {
  const res = await fetch(`${DASH}/api/v5${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!okStatuses.includes(res.status)) throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

token = (await call("POST", "/login", { username: "admin", password: ADMIN_PASS })).token;

// Autentisering: innebygd database, brukernavn/passord. Ingen anonym tilgang.
await call("POST", "/authentication", { mechanism: "password_based", backend: "built_in_database", user_id_type: "username", password_hash_algorithm: { name: "sha256", salt_position: "suffix" } }, [200, 201, 400, 409]);
for (const u of USERS) await call("POST", "/authentication/password_based:built_in_database/users", u, [200, 201, 409]);

// Autorisasjon: innebygd database, alt som ikke er tillatt avvises.
await call("POST", "/authorization/sources", { type: "built_in_database", enable: true }, [200, 204, 400, 409]);
await call("PUT", "/authorization/settings", { no_match: "deny", deny_action: "ignore", cache: { enable: false } });
for (const r of RULES) {
  await call("DELETE", `/authorization/sources/built_in_database/rules/users/${r.username}`, null, [200, 204, 404]);
  await call("POST", "/authorization/sources/built_in_database/rules/users", [r]);
}
// Slå av fil-kilden (standard i EMQX åpen kildekode tillater mye).
await call("PUT", "/authorization/sources/file", { type: "file", enable: false, rules: "{deny, all}." }, [200, 204, 404]);

// API-nøkkel for Worker-en (tilsvarer App ID/Secret i EMQX Cloud).
const keyName = `leaf-dev-${Date.now()}`;
const key = await call("POST", "/api_key", { name: keyName, enable: true, desc: "Leaf Worker (dev)" });

// Webhook: HTTP-connector → action → regel.
await call("DELETE", "/rules/leaf_to_worker", null, [200, 204, 404]);
await call("DELETE", "/actions/http:leafhook", null, [200, 204, 404]);
await call("DELETE", "/connectors/http:leafhook", null, [200, 204, 404]);
await call("POST", "/connectors", { type: "http", name: "leafhook", url: HOOK, headers: { "content-type": "application/json" }, enable: true });
await call("POST", "/actions", {
  type: "http", name: "leafhook", connector: "leafhook", enable: true,
  parameters: { method: "post", path: "/hook/emqx", headers: { "x-hook-secret": HOOK_SECRET, "content-type": "application/json" }, body: "${.}" },
});
const SQL = 'SELECT topic, payload, timestamp, username, clientid FROM "wican/+/status", "wican/+/autopid", "leaf/v1/ack", "ovms/#", "leaf/v1/test/hook"';
await call("POST", "/rules", { id: "leaf_to_worker", name: "leaf_to_worker", sql: SQL, actions: ["http:leafhook"], enable: true });

// Lagre for wrangler dev.
const vars = existsSync(".dev.vars") ? readFileSync(".dev.vars", "utf8") : "";
const set = (s, k, v) => (new RegExp(`^${k}=`, "m").test(s) ? s.replace(new RegExp(`^${k}=.*$`, "m"), `${k}=${v}`) : `${s}${s && !s.endsWith("\n") ? "\n" : ""}${k}=${v}\n`);
let out = vars;
out = set(out, "EMQX_APP_ID", key.api_key);
out = set(out, "EMQX_APP_SECRET", key.api_secret);
out = set(out, "HOOK_SECRET", HOOK_SECRET);
writeFileSync(".dev.vars", out);

console.log(JSON.stringify({ ok: true, api_key: key.api_key, rule_sql: SQL, users: USERS.map((u) => u.user_id) }, null, 2));
