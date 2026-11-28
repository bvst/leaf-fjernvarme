import { createECDH, createPublicKey, verify } from "node:crypto";
// @ts-expect-error: http_ece har ingen typer
import ece from "http_ece";
import { describe, expect, it } from "vitest";
import { encryptPayload, vapidJwt } from "../src/push";
import { b64url, fromB64url, utf8 } from "../src/util";

describe("Web Push", () => {
  it("krypterer slik at en mottaker (http_ece) kan dekryptere", async () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const authSecret = crypto.getRandomValues(new Uint8Array(16));
    const sub = { endpoint: "https://push.example/x", p256dh: b64url(ua.getPublicKey()), auth: b64url(authSecret) };

    const body = await encryptPayload(sub, utf8('{"title":"Hei"}'));
    const plain = ece.decrypt(Buffer.from(body), { version: "aes128gcm", privateKey: ua, authSecret: Buffer.from(authSecret) });
    expect(plain.toString()).toBe('{"title":"Hei"}');
  });

  it("lager en gyldig ES256 VAPID-JWT", async () => {
    const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    const pub = b64url(await crypto.subtle.exportKey("raw", kp.publicKey));
    const jwt = await vapidJwt("https://web.push.apple.com", { publicKey: pub, privateJwk: jwk, subject: "https://leaf.example" }, 1_800_000_000_000);
    const [h, c, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(c, "base64url").toString())).toEqual({ aud: "https://web.push.apple.com", exp: 1_800_000_000 + 43200, sub: "https://leaf.example" });
    const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
    const ok = verify("sha256", Buffer.from(`${h}.${c}`), { key: createPublicKey({ key: pubJwk as never, format: "jwk" }), dsaEncoding: "ieee-p1363" }, fromB64url(s));
    expect(ok).toBe(true);
  });
});
