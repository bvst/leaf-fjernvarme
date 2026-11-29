// Felles modell som appen ser. Alt bil-spesifikt ligger i adapterne.

export type Charging = "none" | "plugged" | "charging" | "finished";
export type Climate = "on" | "off";

export interface StatePatch {
  soc?: number;          // %
  charging?: Charging;
  v12?: number;          // volt
  climate?: Climate;
  device?: boolean;      // enheten (WiCAN/OVMS) er koblet til brokeren
}

export interface Ack {
  id: string;
  ok: boolean;
  detail?: string;
}

/**
 * Batteridata fra LBC (diagnose 0x79B → 0x7BB) og 0x5BC. Kan komme i biter.
 * Nøkler: soh, hx, ah (Ah), packv (V), t1..t4 (°C), c01..c96 (mV).
 */
export type BmsPatch = Record<string, number>;

export interface Inbound {
  patch?: StatePatch;
  ack?: Ack;
  bms?: BmsPatch;
}

export interface MqttPublish {
  topic: string;
  payload: string;
  retain: boolean;
  qos: 0 | 1;
}

export interface CommandOut {
  id: string;
  action: "start" | "stop";
  exp: number; // UTC ms
}

export interface VehicleAdapter {
  name: string;
  /** Én MQTT-melding (via EMQX-webhook) → endring i tilstand og/eller kvittering. */
  ingest(topic: string, payload: string): Inbound | null;
  /** Kommando → meldinger som skal publiseres. */
  dispatch(cmd: CommandOut): MqttPublish[];
  /** Fjern kommandoen fra brokeren når den er ferdig eller utløpt. */
  clear(cmd: CommandOut): MqttPublish[];
}
