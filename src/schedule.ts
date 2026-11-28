import { addDays, isoDate, localParts, localToUtc } from "./time";

export interface Schedule {
  id: number;
  days: number[];   // ISO-ukedager
  time: string;     // "HH:MM" lokal Oslo-tid
  enabled: boolean;
  lead_min: number; // hvor mange minutter før kommandoen sendes
}

export interface PlannedRun {
  scheduleId: number;
  localDate: string;   // YYYY-MM-DD (Oslo)
  targetAt: number;    // når bilen skal være varm (UTC ms)
  triggerAt: number;   // når kommandoen sendes
  expiresAt: number;   // senest bilen kan starte før kommandoen forkastes
}

/** Hvor lenge etter ønsket tid en planlagt start fortsatt er nyttig. */
export const GRACE_MS = 5 * 60_000;

export function parseTime(t: string): { h: number; mi: number } {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(t);
  if (!m) throw new Error(`Ugyldig tid: ${t}`);
  return { h: +m[1], mi: +m[2] };
}

/** Kjøringer for én plan på lokale datoer fra `fromDay` til `toDay` dager fra i dag (Oslo). */
export function runsAround(s: Schedule, now: number, fromDay: number, toDay: number): PlannedRun[] {
  if (!s.enabled) return [];
  const { h, mi } = parseTime(s.time);
  const today = localParts(now);
  const out: PlannedRun[] = [];
  for (let i = fromDay; i <= toDay; i++) {
    const day = addDays(today.y, today.m, today.d, i);
    if (!s.days.includes(day.wd)) continue;
    const targetAt = localToUtc(day.y, day.m, day.d, h, mi);
    out.push({
      scheduleId: s.id,
      localDate: isoDate(day.y, day.m, day.d),
      targetAt,
      triggerAt: targetAt - s.lead_min * 60_000,
      expiresAt: targetAt + GRACE_MS,
    });
  }
  return out;
}

/** Kjøringer som skal sendes nå: utløserpunktet er passert, men det er ikke for sent. */
export function dueRuns(schedules: Schedule[], now: number): PlannedRun[] {
  return schedules
    .flatMap((s) => runsAround(s, now, -1, 1))
    .filter((r) => r.triggerAt <= now && now < r.expiresAt);
}

/** Neste kommende kjøring (ønsket tid etter nå) innen 8 dager. */
export function nextRun(schedules: Schedule[], now: number): PlannedRun | null {
  const all = schedules
    .flatMap((s) => runsAround(s, now, 0, 8))
    .filter((r) => r.triggerAt > now)
    .sort((a, b) => a.targetAt - b.targetAt);
  return all[0] ?? null;
}
