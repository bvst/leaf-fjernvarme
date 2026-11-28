// Tid i Europe/Oslo, med sommertid. All lagring er UTC (ms); bare tidsplanen tenker lokalt.

export const TZ = "Europe/Oslo";

const fmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  weekday: "short",
});

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export interface LocalParts {
  y: number; m: number; d: number; h: number; mi: number; s: number;
  /** ISO-ukedag, 1 = mandag … 7 = søndag */
  wd: number;
}

export function localParts(ms: number): LocalParts {
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(ms))) p[part.type] = part.value;
  return {
    y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second,
    wd: WEEKDAYS[p.weekday],
  };
}

/** Oslo-tidens avstand fra UTC i ms ved et gitt tidspunkt (+1 t vinter, +2 t sommer). */
export function offsetAt(ms: number): number {
  const p = localParts(ms);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * Lokal Oslo-tid → UTC ms.
 * - Tvetydig tid (høst, 02:00–02:59 finnes to ganger): første forekomst (sommertid).
 * - Ikke-eksisterende tid (vår, 02:00–02:59 hoppes over): flyttes én time fram (03:xx).
 */
export function localToUtc(y: number, m: number, d: number, h: number, mi: number): number {
  const naive = Date.UTC(y, m - 1, d, h, mi);
  const before = offsetAt(naive - 12 * 3600_000);
  const after = offsetAt(naive + 12 * 3600_000);
  const matches = [...new Set([before, after])]
    .map((off) => naive - off)
    .filter((t) => {
      const p = localParts(t);
      return p.y === y && p.m === m && p.d === d && p.h === h && p.mi === mi;
    });
  if (matches.length) return Math.min(...matches);
  return naive - before; // i et hull: bruk offset fra før hullet
}

export function isoDate(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Legg til dager på en kalenderdato (uavhengig av tidssone). */
export function addDays(y: number, m: number, d: number, n: number): { y: number; m: number; d: number; wd: number } {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  const wd = ((t.getUTCDay() + 6) % 7) + 1;
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), wd };
}
