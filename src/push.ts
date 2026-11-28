// Web Push (RFC 8030) med VAPID (RFC 8292) og aes128gcm-kryptering (RFC 8291/8188),
// skrevet mot WebCrypto så det kjører i Cloudflare Workers uten avhengigheter.
// iPhone: virker for PWA lagt til på hjem-skjermen (iOS 16.4+).

import { b64url, concat, fromB64url, utf8 } from "./util";

export interface PushSubscription {
  endpoint: string;
  p256dh: string; // base64url, 65 byte
  auth: string;   // base64url, 16 byte
}

export interface Vapid {
  publicKey: string;  // base64url, 65 byte
  privateJwk: JsonWebKey;
  subject: string;    // https-URL eller mailto:
}

async function hmac(key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

/** Krypterer én melding til et abonnement. Returnerer hele kroppen (header + chiffertekst). */
export async function encryptPayload(
  sub: PushSubscription,
  plaintext: Uint8Array<ArrayBuffer>,
  opts: { salt?: Uint8Array<ArrayBuffer>; keyPair?: CryptoKeyPair } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublic = fromB64url(sub.p256dh);
  const authSecret = fromB64url(sub.auth);
  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(16));

  const as = opts.keyPair ?? ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair);
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", as.publicKey)) as ArrayBuffer);
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, as.privateKey, 256));

  // RFC 8291 §3.4
  const prkKey = await hmac(authSecret, ecdhSecret);
  const keyInfo = concat(utf8("WebPush: info\0"), uaPublic, asPublic, new Uint8Array([1]));
  const ikm = await hmac(prkKey, keyInfo);
  // RFC 8188 §2.2
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(utf8("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(utf8("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);

  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const record = concat(plaintext, new Uint8Array([2])); // 0x02 = siste post, ingen utfylling
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, record));

  const rs = 4096;
  const header = concat(salt, new Uint8Array([rs >>> 24, (rs >>> 16) & 255, (rs >>> 8) & 255, rs & 255]), new Uint8Array([asPublic.length]), asPublic);
  return concat(header, cipher);
}

/** VAPID-JWT (ES256) for push-tjenestens origin. */
export async function vapidJwt(audience: string, vapid: Vapid, now = Date.now()): Promise<string> {
  const header = b64url(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(utf8(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + 12 * 3600, sub: vapid.subject })));
  const key = await crypto.subtle.importKey("jwk", vapid.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(`${header}.${claims}`));
  return `${header}.${claims}.${b64url(sig)}`;
}

export interface PushMessage {
  title: string;
  body: string;
  tag?: string;
  url?: string;
}

/** Sender et varsel. Returnerer HTTP-status; 404/410 betyr at abonnementet er dødt. */
export async function sendPush(sub: PushSubscription, msg: PushMessage, vapid: Vapid): Promise<number> {
  const body = await encryptPayload(sub, utf8(JSON.stringify(msg)));
  const jwt = await vapidJwt(new URL(sub.endpoint).origin, vapid);
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: "86400",
      urgency: "high",
      ...(msg.tag ? { topic: msg.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) } : {}),
    },
    body,
  });
  return res.status;
}
