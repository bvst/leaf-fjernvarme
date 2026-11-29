// Batterihelse: samler LBC-verdier og lager øyeblikksbilder for historikk.

import type { BmsPatch } from "./adapters/types";
import { readState } from "./core";
import type { Env } from "./env";

/** Høyst ett øyeblikksbilde så ofte. */
export const SNAPSHOT_EVERY_MS = 55 * 60_000;
/** Alle 96 celler må være målt innenfor dette vinduet for å regnes som ett sett. */
export const CELL_WINDOW_MS = 10 * 60_000;
export const NEW_CAR_AH = 66; // 24 kWh AZE0 (OVMS GEN_1_NEW_CAR_AH)

const CELL_KEYS = Array.from({ length: 96 }, (_, i) => `c${String(i + 1).padStart(2, "0")}`);

export interface CellStats {
  min: number; max: number; avg: number; minCell: number; maxCell: number;
}

export function cellStats(cells: number[]): CellStats {
  let min = Infinity, max = -Infinity, sum = 0, minCell = 0, maxCell = 0;
  cells.forEach((v, i) => {
    sum += v;
    if (v < min) { min = v; minCell = i + 1; }
    if (v > max) { max = v; maxCell = i + 1; }
  });
  return { min, max, avg: Math.round((sum / cells.length) * 10) / 10, minCell, maxCell };
}

export async function applyBms(env: Env, bms: BmsPatch, at: number): Promise<void> {
  const stmts = Object.entries(bms).map(([k, v]) =>
    env.DB.prepare("INSERT INTO bms_live (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at WHERE excluded.at >= bms_live.at")
      .bind(k, v, at),
  );
  if (stmts.length) await env.DB.batch(stmts);
  if (Object.keys(bms).some((k) => k.startsWith("c"))) await maybeSnapshot(env, at);
}

export async function maybeSnapshot(env: Env, now: number): Promise<boolean> {
  const last = await env.DB.prepare("SELECT at FROM battery_snapshots ORDER BY at DESC LIMIT 1").first<{ at: number }>();
  if (last && now - last.at < SNAPSHOT_EVERY_MS) return false;

  const { results } = await env.DB.prepare("SELECT key, value, at FROM bms_live").all<{ key: string; value: number; at: number }>();
  const live = new Map(results.map((r) => [r.key, r]));
  const cells = CELL_KEYS.map((k) => live.get(k));
  if (cells.some((c) => !c)) return false;
  const newest = Math.max(...cells.map((c) => c!.at));
  if (cells.some((c) => newest - c!.at > CELL_WINDOW_MS)) return false;
  if (last && newest <= last.at) return false; // ingen nye målinger siden forrige bilde

  const mv = cells.map((c) => Math.round(c!.value));
  const st = cellStats(mv);
  const fresh = (k: string) => {
    const r = live.get(k);
    return r && newest - r.at < 24 * 3600_000 ? r.value : null; // SOH/Hx/Ah endrer seg sakte
  };
  const temps = [1, 2, 3, 4].map((t) => fresh(`t${t}`)).filter((t): t is number => t !== null);
  const state = await readState(env);

  await env.DB.prepare(
    `INSERT INTO battery_snapshots (at, soc, soh, hx, ah, pack_v, cell_min, cell_max, cell_avg, min_cell, max_cell, temps, cells)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    newest, state.soc?.value ?? null, fresh("soh"), fresh("hx"), fresh("ah"), fresh("packv"),
    st.min, st.max, st.avg, st.minCell, st.maxCell, JSON.stringify(temps), JSON.stringify(mv),
  ).run();
  return true;
}

interface SnapshotRow {
  at: number; soc: number | null; soh: number | null; hx: number | null; ah: number | null; pack_v: number | null;
  cell_min: number; cell_max: number; cell_avg: number; min_cell: number; max_cell: number; temps: string; cells: string;
}

/** Siste fulle måling + historikk (siste måling per døgn i valgt periode). */
export async function batteryView(env: Env, days: number | null, now = Date.now()) {
  const latest = await env.DB.prepare("SELECT * FROM battery_snapshots ORDER BY at DESC LIMIT 1").first<SnapshotRow>();
  const from = days ? now - days * 86400_000 : 0;
  const { results } = await env.DB.prepare(
    `SELECT at, soc, soh, hx, ah, cell_min, cell_max, cell_avg, temps FROM battery_snapshots
      WHERE id IN (SELECT MAX(id) FROM battery_snapshots WHERE at >= ? GROUP BY date(at / 1000, 'unixepoch'))
      ORDER BY at`,
  ).bind(from).all<Omit<SnapshotRow, "cells" | "pack_v" | "min_cell" | "max_cell">>();
  const lastSeen = await env.DB.prepare("SELECT MAX(at) AS at FROM bms_live WHERE key LIKE 'c%'").first<{ at: number | null }>();

  return {
    newCarAh: NEW_CAR_AH,
    lastMeasured: lastSeen?.at ?? null,
    latest: latest && {
      ...latest,
      temps: JSON.parse(latest.temps) as number[],
      cells: JSON.parse(latest.cells) as number[],
      spread: latest.cell_max - latest.cell_min,
      ah_pct: latest.ah ? Math.round((latest.ah / NEW_CAR_AH) * 1000) / 10 : null,
    },
    history: results.map((r) => ({
      at: r.at, soc: r.soc, soh: r.soh, hx: r.hx, ah: r.ah,
      spread: r.cell_max - r.cell_min, avg: r.cell_avg,
      temp: (() => { const t = JSON.parse(r.temps) as number[]; return t.length ? Math.round((t.reduce((a, b) => a + b, 0) / t.length) * 10) / 10 : null; })(),
    })),
  };
}
