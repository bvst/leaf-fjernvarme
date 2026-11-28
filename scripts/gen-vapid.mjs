// Lager VAPID-nøkkelpar for Web Push.
//   node scripts/gen-vapid.mjs            → skriver verdiene
//   node scripts/gen-vapid.mjs --dev-vars → legger dem i .dev.vars
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
const pub = Buffer.from(await crypto.subtle.exportKey("raw", kp.publicKey)).toString("base64url");
const priv = JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d });

if (process.argv.includes("--dev-vars")) {
  let s = existsSync(".dev.vars") ? readFileSync(".dev.vars", "utf8") : "";
  s = s.replace(/^VAPID_(PUBLIC_KEY|PRIVATE_JWK)=.*\n?/gm, "");
  s += `${s && !s.endsWith("\n") ? "\n" : ""}VAPID_PUBLIC_KEY=${pub}\nVAPID_PRIVATE_JWK=${priv}\n`;
  writeFileSync(".dev.vars", s);
  console.log("VAPID-nøkler lagt i .dev.vars");
} else {
  console.log(`VAPID_PUBLIC_KEY=${pub}`);
  console.log(`VAPID_PRIVATE_JWK=${priv}`);
}
