import { ovmsAdapter } from "./ovms";
import type { VehicleAdapter } from "./types";
import { wicanAdapter } from "./wican";
import type { Env } from "../env";

/**
 * "demo": ingen bil og ingen broker. Kommandoer kvitteres og «utføres» med en gang,
 * så appen kan prøves med testdata (se scripts/seed.mjs).
 */
export function demoAdapter(): VehicleAdapter {
  const inner = wicanAdapter("demo");
  return { ...inner, name: "demo" };
}

export function getAdapter(env: Env): VehicleAdapter {
  switch (env.VEHICLE_ADAPTER) {
    case "wican":
      if (!env.WICAN_DEVICE_ID) throw new Error("WICAN_DEVICE_ID mangler");
      return wicanAdapter(env.WICAN_DEVICE_ID);
    case "ovms":
      if (!env.OVMS_USER || !env.OVMS_VEHICLE) throw new Error("OVMS_USER/OVMS_VEHICLE mangler");
      return ovmsAdapter(env.OVMS_USER, env.OVMS_VEHICLE);
    default:
      return demoAdapter();
  }
}
