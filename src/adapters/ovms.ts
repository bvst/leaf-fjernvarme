import type { Charging, Inbound, MqttPublish, VehicleAdapter } from "./types";

/**
 * OVMS v3 (reserve hvis WiCAN ikke vekker EV-CAN).
 *
 * OVMS «server v3» publiserer hver metrikk på eget topic, med "." byttet til "/":
 *   ovms/<bruker>/<bil>/metric/v/b/soc          "78.5"
 *   ovms/<bruker>/<bil>/metric/v/c/charging     "yes" | "no"
 *   ovms/<bruker>/<bil>/metric/v/c/state        "charging" | "topoff" | "done" | "stopped" | …
 *   ovms/<bruker>/<bil>/metric/v/c/pilot        "yes" | "no"   (kabel tilkoblet)
 *   ovms/<bruker>/<bil>/metric/v/b/12v/voltage  "12.6"
 *   ovms/<bruker>/<bil>/metric/v/e/hvac         "yes" | "no"
 *   ovms/<bruker>/<bil>/metric/s/v3/connected   "yes" | "no"
 * Kommandoer:
 *   ovms/<bruker>/<bil>/client/<klient>/command/<id>   "climatecontrol on"
 *   ovms/<bruker>/<bil>/client/<klient>/response/<id>  tekstsvar
 * Topicformatet må verifiseres mot OVMS-firmwaren når/hvis den tas i bruk.
 */

export const OVMS_CLIENT = "leafapp";

export function ovmsAdapter(user: string, vehicle: string): VehicleAdapter {
  const base = `ovms/${user}/${vehicle}/`;
  const metric = `${base}metric/`;
  const response = `${base}client/${OVMS_CLIENT}/response/`;
  let pilot = false; // husk kabelstatus mellom meldinger i samme Worker-instans (best effort)

  return {
    name: "ovms",

    ingest(topic, payload): Inbound | null {
      if (topic.startsWith(response)) {
        const id = topic.slice(response.length);
        const lower = payload.toLowerCase();
        const ok = !/(error|fail|not|unknown)/.test(lower);
        return { ack: { id, ok, detail: payload.slice(0, 200) } };
      }
      if (topic === `${base}metric/s/v3/connected` || topic === `${base}status`) {
        return { patch: { device: payload === "yes" || payload === "online" } };
      }
      if (!topic.startsWith(metric)) return null;
      const m = topic.slice(metric.length);
      const n = Number(payload);
      switch (m) {
        case "v/b/soc":
          return Number.isFinite(n) ? { patch: { soc: Math.round(n * 10) / 10, device: true } } : null;
        case "v/b/12v/voltage":
          return Number.isFinite(n) ? { patch: { v12: Math.round(n * 100) / 100, device: true } } : null;
        case "v/e/hvac":
          return { patch: { climate: payload === "yes" ? "on" : "off", device: true } };
        case "v/c/pilot":
          pilot = payload === "yes";
          return { patch: { device: true } };
        // Batterihelse (OVMS poller LBC selv: grupper 01, 02, 04)
        case "v/b/soh":
          return Number.isFinite(n) && n > 0 ? { bms: { soh: n } } : null;
        case "xnl/v/b/hx":
          return Number.isFinite(n) && n > 0 ? { bms: { hx: n } } : null;
        case "v/b/cac":
          return Number.isFinite(n) && n > 0 ? { bms: { ah: n } } : null;
        case "v/b/voltage":
          return Number.isFinite(n) && n > 100 ? { bms: { packv: n } } : null;
        case "v/b/c/voltage": {
          // kommaseparert, volt per celle
          const bms: Record<string, number> = {};
          payload.split(",").forEach((v, i) => {
            const mv = Math.round(Number(v) * 1000);
            if (i < 96 && mv > 2000 && mv < 5000) bms[`c${String(i + 1).padStart(2, "0")}`] = mv;
          });
          return Object.keys(bms).length ? { bms } : null;
        }
        case "v/b/c/temp": {
          const bms: Record<string, number> = {};
          payload.split(",").slice(0, 4).forEach((v, i) => {
            const t = Number(v);
            if (Number.isFinite(t) && t > -40 && t < 80) bms[`t${i + 1}`] = Math.round(t * 10) / 10;
          });
          return Object.keys(bms).length ? { bms } : null;
        }
        case "v/c/state": {
          let c: Charging = "none";
          if (payload === "charging" || payload === "topoff") c = "charging";
          else if (payload === "done") c = "finished";
          else if (pilot) c = "plugged";
          return { patch: { charging: c, device: true } };
        }
      }
      return null;
    },

    dispatch(cmd): MqttPublish[] {
      return [{
        topic: `${base}client/${OVMS_CLIENT}/command/${cmd.id}`,
        payload: cmd.action === "start" ? "climatecontrol on" : "climatecontrol off",
        retain: false, // OVMS er alltid tilkoblet; ingen retained kommandoer
        qos: 1,
      }];
    },

    clear(): MqttPublish[] {
      return [];
    },
  };
}
