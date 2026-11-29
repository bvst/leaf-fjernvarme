import type { BmsPatch, Charging, Inbound, MqttPublish, VehicleAdapter, CommandOut, StatePatch } from "./types";

/**
 * WiCAN Pro.
 *
 * Inn:
 *  - wican/<id>/status   {"status":"online"|"offline"} (retained, LWT)
 *  - wican/<id>/autopid  JSON fra CAN-filtre på ch-bussen (pinne 12/13). Nøklene settes i
 *                        WiCAN (Automate > Parameters) og må matche KEYS under.
 *  - leaf/v1/ack         {"id":"c_…","r":"sent"|"no_ack"|"expired"|"dup"} fra klimaskriptet
 * Ut:
 *  - leaf/v1/cmd         {"id","a":"start"|"stop","exp":<unix s>} (retained)
 */

export const CMD_TOPIC = "leaf/v1/cmd";
export const ACK_TOPIC = "leaf/v1/ack";

/** Nøkkelnavn i autopid-JSON (navnet på parameteren i WiCAN). */
export const KEYS = {
  soc: "soc",                // 0x55B: [B0:B1]/640
  chgB5: "chg_b5",           // 0x390 rå B5: status = (B5 >> 1) & 0x3F, se decodeCharger
  chgB3: "chg_b3",           // 0x390 rå B3: AC-relé = B3 & 0x20
  chgB4: "chg_b4",           // 0x390 rå B4: CHAdeMO-relé = B4 & 0x40
  sohB4: "soh_b4",           // 0x5BC rå B4: SOH = (B4 >> 1) & 0x7F
  hvacB0: "hvac_b0",         // 0x54B: B0
  hvacB1: "hvac_b1",         // 0x54B: B1
  voltage: ["battery_voltage", "batt_voltage", "voltage"], // WiCANs egen 12 V-måling
} as const;

/** AZE0-ladestatus fra 0x390 (OVMS vehicle_nissanleaf.cpp). */
export function decodeCharger(code: number, acRelay: boolean, qcRelay: boolean): Charging {
  if (code === 0x04 || ((acRelay || qcRelay) && code !== 0x02)) return "charging";
  if (code === 0x02) return "finished";
  if (acRelay || qcRelay) return "plugged";
  return "none";
}

/**
 * Klima fra 0x54B (AZE0). OVMS: B0 = 0x10 betyr klima på når bilen er på;
 * B1 = 0x4B fjernvarme, 0x71 fjernkjøling. Må verifiseres i bilen.
 */
export function decodeHvac(b0: number, b1: number): "on" | "off" {
  if (b1 === 0x4b || b1 === 0x71) return "on";
  if (b0 === 0x10 && b1 !== 0x00) return "on";
  return "off";
}

const s8 = (b: number) => (b > 127 ? b - 256 : b);

/** LBC-parametre fra WiCAN-profilen (scripts/lbc-map.mjs) → kanoniske nøkler. */
export function decodeBms(o: Record<string, unknown>): BmsPatch {
  const out: BmsPatch = {};
  const sohB4 = num(o[KEYS.sohB4]);
  if (sohB4 !== undefined) {
    const soh = (sohB4 >> 1) & 0x7f;
    if (soh > 0 && soh <= 100) out.soh = soh;
  }
  const hx = num(o.lbc_hx);
  if (hx !== undefined && hx > 0 && hx < 200) out.hx = Math.round(hx * 100) / 100;
  const ah = num(o.lbc_ah);
  if (ah !== undefined && ah > 0 && ah < 200) out.ah = Math.round(ah * 100) / 100;
  const pv = num(o.lbc_packv);
  if (pv !== undefined && pv > 100 && pv < 500) out.packv = pv;
  for (let t = 1; t <= 4; t++) {
    const raw = num(o[`lbc_t${t}`]);
    if (raw !== undefined && raw !== 0xff) out[`t${t}`] = s8(raw);
  }
  for (let c = 1; c <= 96; c++) {
    const k = `c${String(c).padStart(2, "0")}`;
    const mv = num(o[k]);
    if (mv !== undefined && mv > 2000 && mv < 5000) out[k] = Math.round(mv); // ugyldige celler (0xFFFF) hoppes over
  }
  return out;
}

function num(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

export function wicanAdapter(deviceId: string): VehicleAdapter {
  const prefix = `wican/${deviceId}/`;
  return {
    name: "wican",

    ingest(topic, payload): Inbound | null {
      if (topic === ACK_TOPIC) {
        let a: { id?: unknown; r?: unknown };
        try { a = JSON.parse(payload); } catch { return null; }
        if (typeof a.id !== "string") return null;
        const r = String(a.r ?? "");
        // "dup" = skriptet har allerede utført denne id-en (retained levert på nytt). Ikke en feil.
        return { ack: { id: a.id, ok: r === "sent" || r === "dup", detail: r } };
      }
      if (!topic.startsWith(prefix)) return null;
      const sub = topic.slice(prefix.length);

      if (sub === "status") {
        try {
          const s = JSON.parse(payload).status;
          return { patch: { device: s === "online" } };
        } catch {
          return null;
        }
      }

      if (sub === "autopid") {
        let o: Record<string, unknown>;
        try { o = JSON.parse(payload); } catch { return null; }
        const patch: StatePatch = {};
        const soc = num(o[KEYS.soc]);
        if (soc !== undefined && soc >= 0 && soc <= 100) patch.soc = Math.round(soc * 10) / 10;
        const b5 = num(o[KEYS.chgB5]);
        if (b5 !== undefined) {
          patch.charging = decodeCharger((b5 >> 1) & 0x3f, ((num(o[KEYS.chgB3]) ?? 0) & 0x20) !== 0, ((num(o[KEYS.chgB4]) ?? 0) & 0x40) !== 0);
        }
        const b0 = num(o[KEYS.hvacB0]);
        const b1 = num(o[KEYS.hvacB1]);
        if (b0 !== undefined && b1 !== undefined) patch.climate = decodeHvac(b0, b1);
        for (const k of KEYS.voltage) {
          const v = num(o[k]);
          if (v !== undefined && v > 5 && v < 20) { patch.v12 = Math.round(v * 100) / 100; break; }
        }
        // Når WiCAN publiserer, er den online.
        patch.device = true;
        const bms = decodeBms(o);
        return Object.keys(bms).length ? { patch, bms } : { patch };
      }
      return null;
    },

    dispatch(cmd: CommandOut): MqttPublish[] {
      return [{
        topic: CMD_TOPIC,
        payload: JSON.stringify({ id: cmd.id, a: cmd.action, exp: Math.floor(cmd.exp / 1000) }),
        retain: true,
        qos: 1,
      }];
    },

    clear(): MqttPublish[] {
      // Tom retained melding sletter den lagrede kommandoen hos brokeren.
      return [{ topic: CMD_TOPIC, payload: "", retain: true, qos: 1 }];
    },
  };
}
