import { describe, expect, it } from "vitest";
import { ovmsAdapter } from "../src/adapters/ovms";
import { decodeCharger, decodeHvac, wicanAdapter } from "../src/adapters/wican";

describe("WiCAN-adapter", () => {
  const a = wicanAdapter("abc123");

  it("leser status online/offline", () => {
    expect(a.ingest("wican/abc123/status", '{"status":"online"}')).toEqual({ patch: { device: true } });
    expect(a.ingest("wican/abc123/status", '{"status":"offline"}')).toEqual({ patch: { device: false } });
  });

  it("leser autopid fra CAN-filtrene", () => {
    const r = a.ingest("wican/abc123/autopid", JSON.stringify({ soc: 78.5016, chg_b5: 0x08, chg_b3: 0x20, chg_b4: 0, hvac_b0: 0, hvac_b1: 0x4b, battery_voltage: 13.91 }));
    expect(r?.patch).toEqual({ soc: 78.5, charging: "charging", climate: "on", v12: 13.91, device: true });
  });

  it("ignorerer andre enheter og ugyldig JSON", () => {
    expect(a.ingest("wican/other/status", '{"status":"online"}')).toBeNull();
    expect(a.ingest("wican/abc123/autopid", "ikke json")).toBeNull();
  });

  it("tolker kvittering", () => {
    expect(a.ingest("leaf/v1/ack", '{"id":"c_1","r":"sent"}')?.ack).toEqual({ id: "c_1", ok: true, detail: "sent" });
    expect(a.ingest("leaf/v1/ack", '{"id":"c_1","r":"no_ack"}')?.ack?.ok).toBe(false);
  });

  it("kommando er retained og sletting er tom retained", () => {
    const [m] = a.dispatch({ id: "c_1", action: "start", exp: 1_800_000_000_000 });
    expect(m).toEqual({ topic: "leaf/v1/cmd", payload: '{"id":"c_1","a":"start","exp":1800000000}', retain: true, qos: 1 });
    expect(a.clear({ id: "c_1", action: "start", exp: 0 })).toEqual([{ topic: "leaf/v1/cmd", payload: "", retain: true, qos: 1 }]);
  });

  it("dekoder lader og klima", () => {
    expect(decodeCharger(0x04, true, false)).toBe("charging");
    expect(decodeCharger(0x02, false, false)).toBe("finished");
    expect(decodeCharger(0x01, false, false)).toBe("none");
    expect(decodeHvac(0x10, 0x49)).toBe("on");
    expect(decodeHvac(0x00, 0x00)).toBe("off");
  });
});

describe("OVMS-adapter", () => {
  const a = ovmsAdapter("bruker", "LEAF");
  it("leser metrikker", () => {
    expect(a.ingest("ovms/bruker/LEAF/metric/v/b/soc", "64.2")?.patch?.soc).toBe(64.2);
    expect(a.ingest("ovms/bruker/LEAF/metric/v/e/hvac", "yes")?.patch?.climate).toBe("on");
    expect(a.ingest("ovms/bruker/LEAF/metric/v/b/12v/voltage", "12.61")?.patch?.v12).toBe(12.61);
    expect(a.ingest("ovms/bruker/LEAF/metric/v/c/state", "charging")?.patch?.charging).toBe("charging");
  });
  it("sender klimakommando og leser svar", () => {
    const [m] = a.dispatch({ id: "c_9", action: "start", exp: 0 });
    expect(m.topic).toBe("ovms/bruker/LEAF/client/leafapp/command/c_9");
    expect(m.payload).toBe("climatecontrol on");
    expect(a.ingest("ovms/bruker/LEAF/client/leafapp/response/c_9", "Climate control on")?.ack).toEqual({ id: "c_9", ok: true, detail: "Climate control on" });
  });
});
