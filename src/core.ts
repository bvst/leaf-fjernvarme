import { getAdapter } from "./adapters";
import type { Ack, Climate, CommandOut, Inbound, StatePatch } from "./adapters/types";
import { publish } from "./emqx";
import type { Env } from "./env";
import { sendPush, type PushMessage, type Vapid } from "./push";
import { dueRuns, nextRun, type Schedule } from "./schedule";
import { TZ } from "./time";
import { randomId } from "./util";

/** Hvor lenge en manuell kommando venter på bilen (dekker 5 min nap + margin). */
export const MANUAL_EXP_MS = 10 * 60_000;
/** Hvor lenge vi venter på at klima faktisk endrer seg etter kvittering. */
export const CONFIRM_MS = 4 * 60_000;
/** Minste avstand mellom to kommandoer fra appen. */
export const RATE_LIMIT_MS = 30_000;

export type CommandStatus = "queued" | "sent" | "acked" | "confirmed" | "failed" | "expired" | "superseded";
const OPEN: CommandStatus[] = ["queued", "sent", "acked"];

export interface CommandRow {
  id: string;
  action: "start" | "stop";
  source: "app" | "schedule";
  created_at: number;
  exp: number;
  status: CommandStatus;
  status_at: number;
  detail: string | null;
}

const clock = (ms: number) =>
  new Intl.DateTimeFormat("nb-NO", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).format(ms);

export async function logEvent(env: Env, kind: string, detail: unknown, at = Date.now()) {
  await env.DB.prepare("INSERT INTO events (at, kind, detail) VALUES (?, ?, ?)")
    .bind(at, kind, typeof detail === "string" ? detail : JSON.stringify(detail)).run();
}

// ---------------------------------------------------------------- tilstand

export interface Stamped<T> { value: T; at: number }
export interface VehicleState {
  soc?: Stamped<number>;
  charging?: Stamped<string>;
  v12?: Stamped<number>;
  climate?: Stamped<Climate>;
  device?: Stamped<boolean>;
}

export async function readState(env: Env): Promise<VehicleState> {
  const { results } = await env.DB.prepare("SELECT key, value, at FROM state").all<{ key: string; value: string; at: number }>();
  const s: Record<string, Stamped<unknown>> = {};
  for (const r of results) s[r.key] = { value: JSON.parse(r.value), at: r.at };
  return s as VehicleState;
}

/** Bruk en endring. Eldre meldinger enn det vi har, ignoreres per felt. */
export async function applyPatch(env: Env, patch: StatePatch, at: number): Promise<void> {
  const before = await readState(env);
  const stmts: D1PreparedStatement[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const old = before[key as keyof VehicleState];
    if (old && old.at > at) continue;
    stmts.push(
      env.DB.prepare("INSERT INTO state (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at")
        .bind(key, JSON.stringify(value), at),
    );
  }
  if (stmts.length) await env.DB.batch(stmts);

  if (patch.climate && (!before.climate || before.climate.at <= at)) {
    await climateReported(env, before.climate?.value, patch.climate, at);
  }
}

/**
 * Bilen rapporterte klima (0x54B). Ved endring åpnes/lukkes en klimaøkt.
 * En åpen kommando bekreftes når bilen er i ønsket tilstand, også om den allerede var der.
 */
async function climateReported(env: Env, from: Climate | undefined, to: Climate, at: number) {
  const cmd = await env.DB.prepare(
    `SELECT * FROM commands WHERE action = ? AND status IN ('sent','acked')
       AND created_at <= ? AND created_at > ? ORDER BY created_at DESC LIMIT 1`,
  ).bind(to === "on" ? "start" : "stop", at, at - 20 * 60_000).first<CommandRow>();

  if (from !== to) {
    await env.DB.prepare("UPDATE climate_sessions SET ended_at = ? WHERE ended_at IS NULL").bind(at).run();
    if (to === "on") {
      await env.DB.prepare("INSERT INTO climate_sessions (started_at, source, command_id) VALUES (?, ?, ?)")
        .bind(at, cmd ? cmd.source : "car", cmd?.id ?? null).run();
    }
  }
  // Bare bekreft etter kvittering, eller ved en reell endring (ellers kan en gammel «på» bekrefte for tidlig).
  if (cmd && (cmd.status === "acked" || from !== to)) await setStatus(env, cmd, "confirmed", null, at);
}

// ---------------------------------------------------------------- kommandoer

async function setStatus(env: Env, cmd: CommandRow, status: CommandStatus, detail: string | null, at = Date.now()) {
  await env.DB.prepare("UPDATE commands SET status = ?, status_at = ?, detail = COALESCE(?, detail) WHERE id = ?")
    .bind(status, at, detail, cmd.id).run();
  cmd.status = status;
  cmd.status_at = at;
  if (!OPEN.includes(status)) {
    // Ferdig: fjern retained kommando hos brokeren (kun hvis det er den som ligger der).
    const adapter = getAdapter(env);
    if (adapter.name !== "demo") {
      const newer = await env.DB.prepare("SELECT id FROM commands WHERE status IN ('queued','sent','acked') AND created_at > ? LIMIT 1")
        .bind(cmd.created_at).first();
      if (!newer) await publish(env, adapter.clear(toOut(cmd))).catch((e) => logEvent(env, "error", `clear: ${e}`));
    }
  }
}

const toOut = (c: CommandRow): CommandOut => ({ id: c.id, action: c.action, exp: c.exp });

export async function createCommand(
  env: Env, action: "start" | "stop", source: "app" | "schedule", exp: number, now = Date.now(),
): Promise<CommandRow> {
  // En ny kommando erstatter alle åpne.
  const open = await env.DB.prepare("SELECT * FROM commands WHERE status IN ('queued','sent','acked')").all<CommandRow>();
  for (const c of open.results) {
    await env.DB.prepare("UPDATE commands SET status = 'superseded', status_at = ? WHERE id = ?").bind(now, c.id).run();
  }
  const cmd: CommandRow = { id: randomId("c_"), action, source, created_at: now, exp, status: "queued", status_at: now, detail: null };
  await env.DB.prepare("INSERT INTO commands (id, action, source, created_at, exp, status, status_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(cmd.id, cmd.action, cmd.source, cmd.created_at, cmd.exp, cmd.status, cmd.status_at).run();
  await logEvent(env, "command", { id: cmd.id, action, source }, now);
  await dispatch(env, cmd, now);
  return cmd;
}

async function dispatch(env: Env, cmd: CommandRow, now: number) {
  const adapter = getAdapter(env);
  if (adapter.name === "demo") {
    // Simulert bil: kvitterer og endrer klima umiddelbart.
    await env.DB.prepare("UPDATE commands SET status = 'sent', status_at = ? WHERE id = ?").bind(now, cmd.id).run();
    cmd.status = "sent";
    await applyInbound(env, { ack: { id: cmd.id, ok: true, detail: "demo" } }, now);
    await applyPatch(env, { climate: cmd.action === "start" ? "on" : "off", device: true }, now + 1);
    return;
  }
  try {
    await publish(env, adapter.dispatch(toOut(cmd)));
    if (cmd.status === "queued") await setStatus(env, cmd, "sent", null, now);
  } catch (e) {
    await env.DB.prepare("UPDATE commands SET detail = ? WHERE id = ?").bind(String(e).slice(0, 300), cmd.id).run();
    await logEvent(env, "error", `publish ${cmd.id}: ${e}`, now);
  }
}

/** Etter så lang tid som tilkoblet uten kvittering sendes kommandoen på nytt (ikke-retained reserve). */
export const RESEND_AFTER_MS = 45_000;

export async function applyAck(env: Env, ack: Ack, at: number) {
  const cmd = await env.DB.prepare("SELECT * FROM commands WHERE id = ?").bind(ack.id).first<CommandRow>();
  if (!cmd || !OPEN.includes(cmd.status)) return;
  if (!ack.ok) {
    await setStatus(env, cmd, "failed", `Bilen avviste/fikk ikke kommandoen (${ack.detail ?? "ukjent"})`, at);
    return;
  }
  const state = await readState(env);
  const want: Climate = cmd.action === "start" ? "on" : "off";
  if (state.climate?.value === want && state.climate.at >= cmd.created_at - 60_000) {
    await setStatus(env, cmd, "confirmed", null, at);
  } else {
    await setStatus(env, cmd, "acked", null, at);
  }
}

export async function applyInbound(env: Env, inbound: Inbound, at: number) {
  if (inbound.patch) await applyPatch(env, inbound.patch, at);
  if (inbound.ack) await applyAck(env, inbound.ack, at);
}

// ---------------------------------------------------------------- tidsplan og opprydding (cron)

export async function loadSchedules(env: Env): Promise<Schedule[]> {
  const { results } = await env.DB.prepare("SELECT * FROM schedules ORDER BY time").all<{ id: number; days: string; time: string; enabled: number; lead_min: number }>();
  return results.map((r) => ({
    id: r.id, time: r.time, enabled: !!r.enabled, lead_min: r.lead_min,
    days: r.days.split(",").filter(Boolean).map(Number),
  }));
}

export async function tick(env: Env, now = Date.now()) {
  // 1. Planlagte starter som skal sendes nå.
  for (const run of dueRuns(await loadSchedules(env), now)) {
    const ins = await env.DB.prepare(
      "INSERT OR IGNORE INTO schedule_runs (schedule_id, local_date, target_at, status) VALUES (?, ?, ?, 'pending')",
    ).bind(run.scheduleId, run.localDate, run.targetAt).run();
    if (!ins.meta.changes) continue; // allerede sendt for denne datoen
    const cmd = await createCommand(env, "start", "schedule", run.expiresAt, now);
    await env.DB.prepare("UPDATE schedule_runs SET command_id = ? WHERE schedule_id = ? AND local_date = ?")
      .bind(cmd.id, run.scheduleId, run.localDate).run();
  }

  // 2. Utløp, manglende bekreftelse og reserve-sending.
  const state = await readState(env);
  const { results: open } = await env.DB.prepare("SELECT * FROM commands WHERE status IN ('queued','sent','acked')").all<CommandRow>();
  for (const c of open) {
    if (c.status === "acked" && now - c.status_at > CONFIRM_MS) {
      const what = c.action === "start" ? "startet" : "stoppet";
      await setStatus(env, c, "failed", `Bilen tok imot kommandoen, men klimaet ${what} ikke`, now);
    } else if (c.status !== "acked" && now > c.exp) {
      await setStatus(env, c, "expired", `Bilen svarte ikke før ${clock(c.exp)}`, now);
    } else if (c.status === "queued") {
      await dispatch(env, c, now); // forrige publisering feilet; prøv igjen
    } else if (c.status === "sent" && state.device?.value === true &&
               now - Math.max(c.status_at, state.device.at) > RESEND_AFTER_MS) {
      // Enheten har vært tilkoblet en stund uten å kvittere: kanskje utløste ikke den retained
      // meldingen WiCAN-regelen. Send på nytt (WiCAN-skriptet ignorerer id-er det har utført).
      await dispatch(env, c, now);
      await env.DB.prepare("UPDATE commands SET status_at = ?, detail = 'sendt på nytt' WHERE id = ?").bind(now, c.id).run();
    }
  }

  // 3. Resultat for planlagte kjøringer, og varsel ved feil.
  const { results: runs } = await env.DB.prepare(
    `SELECT r.id, r.target_at, c.status AS cstatus, c.detail AS cdetail
       FROM schedule_runs r JOIN commands c ON c.id = r.command_id
      WHERE r.status = 'pending'`,
  ).all<{ id: number; target_at: number; cstatus: CommandStatus; cdetail: string | null }>();
  for (const r of runs) {
    if (r.cstatus === "confirmed" || r.cstatus === "superseded") {
      await env.DB.prepare("UPDATE schedule_runs SET status = 'ok' WHERE id = ?").bind(r.id).run();
    } else if (r.cstatus === "failed" || r.cstatus === "expired") {
      await env.DB.prepare("UPDATE schedule_runs SET status = 'failed', notified = 1 WHERE id = ?").bind(r.id).run();
      await notifyAll(env, {
        title: "Oppvarming feilet",
        body: `Planlagt ${clock(r.target_at)}: ${r.cdetail ?? "ukjent feil"}.`,
        tag: `run-${r.id}`,
        url: "/",
      });
    }
  }

  // 4. Rydd utløpte innloggingsutfordringer og økter.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM auth_challenges WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
  ]);
}

// ---------------------------------------------------------------- varsler

function vapidFromEnv(env: Env): Vapid | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) return null;
  return { publicKey: env.VAPID_PUBLIC_KEY, privateJwk: JSON.parse(env.VAPID_PRIVATE_JWK), subject: env.VAPID_SUBJECT };
}

export async function notifyAll(env: Env, msg: PushMessage): Promise<{ sent: number; failed: number }> {
  const vapid = vapidFromEnv(env);
  await logEvent(env, "notify", msg);
  if (!vapid) return { sent: 0, failed: 0 };
  const { results } = await env.DB.prepare("SELECT endpoint, p256dh, auth FROM push_subs").all<{ endpoint: string; p256dh: string; auth: string }>();
  let sent = 0, failed = 0;
  for (const sub of results) {
    try {
      const status = await sendPush(sub, msg, vapid);
      if (status === 404 || status === 410) {
        await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(sub.endpoint).run();
        failed++;
      } else if (status >= 200 && status < 300) sent++;
      else { failed++; await logEvent(env, "error", `push ${status}`); }
    } catch (e) {
      failed++;
      await logEvent(env, "error", `push: ${e}`);
    }
  }
  return { sent, failed };
}

// ---------------------------------------------------------------- visning for appen

export async function view(env: Env, now = Date.now()) {
  const state = await readState(env);
  const pending = await env.DB.prepare("SELECT * FROM commands ORDER BY created_at DESC LIMIT 1").first<CommandRow>();
  const { results: sessions } = await env.DB.prepare(
    "SELECT id, started_at, ended_at, source FROM climate_sessions ORDER BY started_at DESC LIMIT 10",
  ).all<{ id: number; started_at: number; ended_at: number | null; source: string }>();
  const schedules = await loadSchedules(env);
  const next = nextRun(schedules, now);
  const { results: runs } = await env.DB.prepare(
    `SELECT r.local_date, r.target_at, r.status, c.detail FROM schedule_runs r
       LEFT JOIN commands c ON c.id = r.command_id ORDER BY r.target_at DESC LIMIT 5`,
  ).all();
  return {
    now,
    adapter: getAdapter(env).name,
    state,
    command: pending,
    sessions: sessions.map((s) => ({
      ...s,
      duration_min: Math.round(((s.ended_at ?? now) - s.started_at) / 60_000),
      running: s.ended_at === null,
    })),
    schedules,
    next,
    runs,
  };
}
