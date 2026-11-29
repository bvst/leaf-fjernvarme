import { describe, expect, it } from "vitest";
// @ts-expect-error: .mjs uten typer
import { bIndex, filters, lbcRows } from "../scripts/lbc-map.mjs";
import { decodeBms } from "../src/adapters/wican";
import { cellStats } from "../src/battery";

/** ISO-TP-rammer slik OBD-brikken skriver dem (uten CAN-id): 10 LL 61 GG d…, 21 d…, 22 d… */
function framed(group: number, data: number[]): number[] {
  const msg = [0x61, group, ...data];
  const out = [0x10, msg.length, ...msg.slice(0, 6)];
  let sn = 1;
  for (let i = 6; i < msg.length; i += 7) {
    const chunk = msg.slice(i, i + 7);
    while (chunk.length < 7) chunk.push(0xff);
    out.push(0x20 | (sn++ & 0x0f), ...chunk);
  }
  return out;
}

/** Minimal tolk for WiCAN-uttrykkene vi genererer (Bn, [Ba:Bb], + * / og parenteser). */
function evaluate(expr: string, B: number[]): number {
  const js = expr
    .replace(/\[B(\d+):B(\d+)\]/g, (_, a, b) => String(B[+a] * 256 + B[+b]))
    .replace(/B(\d+)/g, (_, n) => String(B[+n]));
  if (!/^[\d+*/(). -]+$/.test(js)) throw new Error(`uventet uttrykk: ${expr}`);
  return Function(`return (${js})`)();
}

function run(rows: ReturnType<typeof lbcRows>, responses: Record<string, number[]>) {
  const o: Record<string, number> = {};
  for (const row of rows) for (const p of row.parameters) o[p.name] = evaluate(p.expression, responses[row.pid]);
  return o;
}

describe("LBC-indeksering (WiCAN B-indekser med ISO-TP-rammebytes)", () => {
  it("stemmer med WiCANs ZE1-profil (hx B36, SOC B39/B41/B42)", () => {
    expect(bIndex(28)).toBe(36);
    expect([bIndex(31), bIndex(32), bIndex(33)]).toEqual([39, 41, 42]);
  });

  it("dekoder Hx, Ah, 96 celler, pakkespenning og temperaturer fra syntetiske AZE0-svar", () => {
    const g1 = Array(51).fill(0);
    g1[26] = 0x1d; g1[27] = 0x4c;                 // Hx 7500 → 75.00 %
    g1[33] = 0x07; g1[34] = 0xa1; g1[35] = 0x20;  // 500000 → 50.0000 Ah
    const cells = Array.from({ length: 96 }, (_, i) => 3950 + ((i * 7) % 23) - (i === 41 ? 30 : 0));
    const g2: number[] = [];
    for (const mv of cells) g2.push(mv >> 8, mv & 0xff);
    g2.push(0x94, 0xfc, 0x95, 0x10);              // 0x94FC = 38140 → 381.40 V
    const g4 = [0x02, 0x51, 0x0c, 0x02, 0x4d, 0x0d, 0xff, 0xff, 0xff, 0x02, 0x4d, 0xfe, 0x0c, 0x00];

    const o = run(lbcRows(), { "2101": framed(1, g1), "2102": framed(2, g2), "2104": framed(4, g4) });
    const bms = decodeBms(o);

    expect(bms.hx).toBe(75);
    expect(bms.ah).toBe(50);
    expect(bms.packv).toBeCloseTo(381.4);
    for (let i = 0; i < 96; i++) expect(bms[`c${String(i + 1).padStart(2, "0")}`]).toBe(cells[i]);
    expect([bms.t1, bms.t2, bms.t4]).toEqual([12, 13, -2]); // 0xFE = -2 °C
    expect(bms.t3).toBeUndefined();                          // 0xFF = ubrukt sensor
    const st = cellStats(cells);
    expect(st.minCell).toBe(42);
  });

  it("SOH fra 0x5BC: (B4 >> 1) & 0x7F", () => {
    expect(decodeBms({ soh_b4: 0xa0 }).soh).toBe(80);
    expect(filters().find((f: { frame_id: number }) => f.frame_id === 0x5bc)).toBeTruthy();
  });

  it("alle 96 celler og ingen dupliserte navn", () => {
    const names = lbcRows().flatMap((r: { parameters: { name: string }[] }) => r.parameters.map((p) => p.name));
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n: string) => /^c\d\d$/.test(n))).toHaveLength(96);
  });
});
