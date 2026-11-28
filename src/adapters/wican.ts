import type { Charging, Inbound, MqttPublish, VehicleAdapter, CommandOut, StatePatch } from "./types";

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
  chg: "chg",                // 0x390: (B5 >> 1) & 0x3F, se decodeCharger
  acRelay: "ac_relay",       // 0x390: B3 & 0x20
  qcRelay: "qc_relay",       // 0x390: B4 & 0x40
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
        const chg = num(o[KEYS.chg]);
        if (chg !== undefined) {
          patch.charging = decodeCharger(chg, !!num(o[KEYS.acRelay]), !!num(o[KEYS.qcRelay]));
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
        return { patch };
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
