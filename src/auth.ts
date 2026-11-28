// Passkey-innlogging (WebAuthn) for én eier.
// Første passkey krever SETUP_CODE. Senere passkeys (ny telefon) krever at du er innlogget.

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { Env } from "./env";
import { b64url, fromB64url, safeEqual, sha256, utf8 } from "./util";

const COOKIE = "__Host-leaf";
const SESSION_MS = 30 * 24 * 3600_000;
const CHALLENGE_MS = 5 * 60_000;

function rp(req: Request) {
  const url = new URL(req.url);
  return { rpID: url.hostname, origin: url.origin };
}

function readCookie(req: Request): string | null {
  const m = /(?:^|;\s*)__Host-leaf=([^;]+)/.exec(req.headers.get("cookie") ?? "");
  return m ? m[1] : null;
}

export async function isLoggedIn(env: Env, req: Request): Promise<boolean> {
  const token = readCookie(req);
  if (!token) return false;
  const row = await env.DB.prepare("SELECT expires_at FROM sessions WHERE token_hash = ?").bind(await sha256(token)).first<{ expires_at: number }>();
  return !!row && row.expires_at > Date.now();
}

async function newSession(env: Env): Promise<string> {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await env.DB.prepare("INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), now, now + SESSION_MS).run();
  return `${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}`;
}

async function storeChallenge(env: Env, challenge: string, kind: string) {
  await env.DB.prepare("INSERT INTO auth_challenges (challenge, kind, expires_at) VALUES (?, ?, ?)")
    .bind(challenge, kind, Date.now() + CHALLENGE_MS).run();
}

/** Hent og forbruk utfordringen som klienten signerte (fra clientDataJSON). */
async function takeChallenge(env: Env, clientDataJSON: string, kind: string): Promise<string | null> {
  let challenge: string;
  try {
    challenge = JSON.parse(new TextDecoder().decode(fromB64url(clientDataJSON))).challenge;
  } catch {
    return null;
  }
  const row = await env.DB.prepare("DELETE FROM auth_challenges WHERE challenge = ? AND kind = ? AND expires_at > ? RETURNING challenge")
    .bind(challenge, kind, Date.now()).first<{ challenge: string }>();
  return row?.challenge ?? null;
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

export async function handleAuth(env: Env, req: Request, path: string): Promise<Response | null> {
  const { rpID, origin } = rp(req);
  const count = (await env.DB.prepare("SELECT COUNT(*) AS n FROM credentials").first<{ n: number }>())!.n;

  if (path === "/api/auth/me" && req.method === "GET") {
    return json({ loggedIn: await isLoggedIn(env, req), hasPasskey: count > 0 });
  }

  if (path === "/api/auth/register/options" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { code?: string };
    const allowed = count === 0
      ? !!env.SETUP_CODE && !!body.code && safeEqual(body.code, env.SETUP_CODE)
      : await isLoggedIn(env, req);
    if (!allowed) return json({ error: count === 0 ? "Feil oppsettkode" : "Logg inn først" }, 403);

    const { results } = await env.DB.prepare("SELECT id, transports FROM credentials").all<{ id: string; transports: string | null }>();
    const opts = await generateRegistrationOptions({
      rpName: "Leaf fjernvarme",
      rpID,
      userName: "eier",
      userDisplayName: "Eier",
      userID: utf8("leaf-owner"),
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: results.map((c) => ({ id: c.id, transports: c.transports ? (JSON.parse(c.transports) as AuthenticatorTransportFuture[]) : undefined })),
    });
    await storeChallenge(env, opts.challenge, "register");
    return json(opts);
  }

  if (path === "/api/auth/register/verify" && req.method === "POST") {
    const body = (await req.json()) as RegistrationResponseJSON & { name?: string };
    const challenge = await takeChallenge(env, body.response?.clientDataJSON ?? "", "register");
    if (!challenge) return json({ error: "Utløpt eller ukjent utfordring" }, 400);
    const v = await verifyRegistrationResponse({ response: body, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID });
    if (!v.verified || !v.registrationInfo) return json({ error: "Passkey ble ikke godkjent" }, 400);
    const { credential } = v.registrationInfo;
    await env.DB.prepare("INSERT INTO credentials (id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(credential.id, b64url(credential.publicKey), credential.counter, JSON.stringify(credential.transports ?? []), body.name ?? null, Date.now()).run();
    return json({ ok: true }, 200, { "set-cookie": await newSession(env) });
  }

  if (path === "/api/auth/login/options" && req.method === "POST") {
    const opts = await generateAuthenticationOptions({ rpID, userVerification: "required" });
    await storeChallenge(env, opts.challenge, "login");
    return json(opts);
  }

  if (path === "/api/auth/login/verify" && req.method === "POST") {
    const body = (await req.json()) as AuthenticationResponseJSON;
    const challenge = await takeChallenge(env, body.response?.clientDataJSON ?? "", "login");
    if (!challenge) return json({ error: "Utløpt eller ukjent utfordring" }, 400);
    const cred = await env.DB.prepare("SELECT * FROM credentials WHERE id = ?").bind(body.id).first<{ id: string; public_key: string; counter: number; transports: string | null }>();
    if (!cred) return json({ error: "Ukjent passkey" }, 400);
    const v = await verifyAuthenticationResponse({
      response: body,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: cred.id,
        publicKey: fromB64url(cred.public_key),
        counter: cred.counter,
        transports: cred.transports ? JSON.parse(cred.transports) : undefined,
      },
    });
    if (!v.verified) return json({ error: "Innlogging avvist" }, 400);
    await env.DB.prepare("UPDATE credentials SET counter = ? WHERE id = ?").bind(v.authenticationInfo.newCounter, cred.id).run();
    return json({ ok: true }, 200, { "set-cookie": await newSession(env) });
  }

  if (path === "/api/auth/logout" && req.method === "POST") {
    const token = readCookie(req);
    if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0` });
  }

  return null;
}
