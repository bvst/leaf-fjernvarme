import { getAdapter } from "./adapters";
import { handleAuth, isLoggedIn } from "./auth";
import { applyBms, batteryView } from "./battery";
import { applyInbound, createCommand, logEvent, MANUAL_EXP_MS, notifyAll, RATE_LIMIT_MS, tick, view } from "./core";
import type { Env } from "./env";
import { parseTime } from "./schedule";
import { safeEqual } from "./util";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Webhook fra EMQX-regelen. Body: {topic, payload, timestamp, username, clientid}. */
async function hook(env: Env, req: Request): Promise<Response> {
  const secret = req.headers.get("x-hook-secret") ?? "";
  if (!env.HOOK_SECRET || !safeEqual(secret, env.HOOK_SECRET)) return json({ error: "forbidden" }, 403);
  const raw = (await req.json()) as unknown;
  const msgs = (Array.isArray(raw) ? raw : [raw]) as { topic?: string; payload?: unknown; timestamp?: number | string }[];
  const adapter = getAdapter(env);
  let handled = 0;
  for (const m of msgs) {
    if (typeof m.topic !== "string") continue;
    const payload = typeof m.payload === "string" ? m.payload : JSON.stringify(m.payload ?? "");
    const at = Number(m.timestamp) || Date.now();
    const inbound = adapter.ingest(m.topic, payload);
    if (inbound) {
      await applyInbound(env, inbound, at);
      if (inbound.bms) await applyBms(env, inbound.bms, at);
      handled++;
    }
  }
  return json({ ok: true, handled });
}

function validSchedule(b: { days?: unknown; time?: unknown; enabled?: unknown }) {
  if (!Array.isArray(b.days) || !b.days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) throw new Error("days må være ukedager 1–7");
  if (typeof b.time !== "string") throw new Error("time mangler");
  parseTime(b.time);
  return { days: [...new Set(b.days as number[])].sort().join(","), time: b.time, enabled: b.enabled === false ? 0 : 1 };
}

async function api(env: Env, req: Request, path: string): Promise<Response> {
  if (!(await isLoggedIn(env, req))) return json({ error: "Ikke innlogget" }, 401);

  // Enkel CSRF-beskyttelse i tillegg til SameSite=Strict: endringer må komme fra egen origin.
  if (req.method !== "GET") {
    const origin = req.headers.get("origin");
    if (origin && origin !== new URL(req.url).origin) return json({ error: "Feil origin" }, 403);
  }

  if (path === "/api/state" && req.method === "GET") return json(await view(env));

  if (path === "/api/battery" && req.method === "GET") {
    const d = new URL(req.url).searchParams.get("days");
    const days = d === "all" ? null : Math.min(Math.max(Number(d) || 365, 1), 3650);
    return json(await batteryView(env, days));
  }

  if (path === "/api/climate" && req.method === "POST") {
    const { action } = (await req.json()) as { action?: string };
    if (action !== "start" && action !== "stop") return json({ error: "action må være start eller stopp" }, 400);
    const last = await env.DB.prepare("SELECT created_at FROM commands WHERE source = 'app' ORDER BY created_at DESC LIMIT 1").first<{ created_at: number }>();
    const now = Date.now();
    if (last && now - last.created_at < RATE_LIMIT_MS) return json({ error: "Vent litt før neste kommando" }, 429);
    const cmd = await createCommand(env, action, "app", now + MANUAL_EXP_MS, now);
    return json({ command: cmd });
  }

  if (path === "/api/schedules" && req.method === "POST") {
    try {
      const s = validSchedule(await req.json());
      await env.DB.prepare("INSERT INTO schedules (days, time, enabled, lead_min) VALUES (?, ?, ?, 10)").bind(s.days, s.time, s.enabled).run();
      return json({ ok: true });
    } catch (e) { return json({ error: String((e as Error).message) }, 400); }
  }
  const sm = /^\/api\/schedules\/(\d+)$/.exec(path);
  if (sm && req.method === "PUT") {
    try {
      const s = validSchedule(await req.json());
      await env.DB.prepare("UPDATE schedules SET days = ?, time = ?, enabled = ? WHERE id = ?").bind(s.days, s.time, s.enabled, +sm[1]).run();
      return json({ ok: true });
    } catch (e) { return json({ error: String((e as Error).message) }, 400); }
  }
  if (sm && req.method === "DELETE") {
    await env.DB.prepare("DELETE FROM schedules WHERE id = ?").bind(+sm[1]).run();
    return json({ ok: true });
  }

  if (path === "/api/push/key" && req.method === "GET") return json({ key: env.VAPID_PUBLIC_KEY ?? null });
  if (path === "/api/push/subscribe" && req.method === "POST") {
    const sub = (await req.json()) as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
    if (!sub.endpoint?.startsWith("https://") || !sub.keys?.p256dh || !sub.keys?.auth) return json({ error: "Ugyldig abonnement" }, 400);
    await env.DB.prepare("INSERT OR REPLACE INTO push_subs (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?)")
      .bind(sub.endpoint, sub.keys.p256dh, sub.keys.auth, Date.now()).run();
    return json({ ok: true });
  }
  if (path === "/api/push/test" && req.method === "POST") {
    return json(await notifyAll(env, { title: "Testvarsel", body: "Varsler virker for Leaf fjernvarme.", tag: "test", url: "/" }));
  }

  if (path === "/api/events" && req.method === "GET") {
    const { results } = await env.DB.prepare("SELECT at, kind, detail FROM events ORDER BY at DESC LIMIT 50").all();
    return json(results);
  }

  return json({ error: "Ukjent endepunkt" }, 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const path = new URL(req.url).pathname;
    try {
      if (path === "/hook/emqx" && req.method === "POST") return await hook(env, req);
      if (path.startsWith("/api/auth/")) return (await handleAuth(env, req, path)) ?? json({ error: "Ukjent" }, 404);
      if (path.startsWith("/api/")) return await api(env, req, path);
      return env.ASSETS.fetch(req);
    } catch (e) {
      await logEvent(env, "error", `${path}: ${(e as Error).stack ?? e}`).catch(() => {});
      return json({ error: "Intern feil" }, 500);
    }
  },

  async scheduled(_ctrl: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(tick(env).catch((e) => logEvent(env, "error", `tick: ${(e as Error).stack ?? e}`)));
  },
} satisfies ExportedHandler<Env>;
