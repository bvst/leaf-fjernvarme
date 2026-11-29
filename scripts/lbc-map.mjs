// Leaf AZE0 (24 kWh) LBC-diagnose → WiCAN-parametre.
//
// WiCANs uttrykk indekserer svaret «slik OBD-brikken skriver det» med headere på:
// alle bytes etter CAN-id-en, ISO-TP-rammebytes inkludert (WiCAN HTTP_API, notat 2026-10-24).
//   Første ramme:  10 LL 61 GG d0 d1 d2 d3      → B0..B7
//   Neste rammer:  21 d4 … d10, 22 d11 … d17 …  → B8.., B16.., …
// `d` er OVMS sin reply_data-indeks (data etter «61 GG»).
// Kontroll mot WiCANs ZE1-profil: OVMS ZE1 hx d=28 → B36, SOC d=31 → B39, d=32 → B41.

export function bIndex(d) {
  const i = d + 2; // 61 GG foran dataene
  if (i < 6) return i + 2;
  const k = Math.floor((i - 6) / 7);
  return 8 + 8 * k + 1 + ((i - 6) % 7);
}

const u16 = (d) => `B${bIndex(d)}*256+B${bIndex(d + 1)}`;
const u24 = (d) => `B${bIndex(d)}*65536+B${bIndex(d + 1)}*256+B${bIndex(d + 2)}`;
const pad = (n) => String(n).padStart(2, "0");

const INIT = "ATSH79B;ATFCSH79B;ATFCSD300000;ATFCSM1;ATCRA7BB;";

/** Rader for WiCAN (autopid, buss ch = OBD-pinne 12/13, EV-CAN). */
export function lbcRows() {
  return [
    {
      // Gruppe 01: Hx og Ah (OVMS PollReply_Battery, AZE0-grenen)
      pid: "2101", pid_init: INIT, bus: "ch",
      parameters: [
        { name: "lbc_hx", expression: `(${u16(26)})/100`, unit: "%" },
        { name: "lbc_ah", expression: `(${u24(33)})/10000`, unit: "Ah" },
      ],
    },
    {
      // Gruppe 02: 96 cellespenninger i mV (d 0..191), pakkespenning d 192..193 /100
      pid: "2102", pid_init: INIT, bus: "ch",
      parameters: [
        ...Array.from({ length: 96 }, (_, c) => ({ name: `c${pad(c + 1)}`, expression: u16(c * 2), unit: "mV" })),
        { name: "lbc_packv", expression: `(${u16(192)})/100`, unit: "V" },
      ],
    },
    {
      // Gruppe 04: temperatur i °C per sensor (d 2, 5, 8, 11). Rå byte; backend gjør om til signert.
      pid: "2104", pid_init: INIT, bus: "ch",
      parameters: [2, 5, 8, 11].map((d, n) => ({ name: `lbc_t${n + 1}`, expression: `B${bIndex(d)}`, unit: "°C" })),
    },
  ];
}

/** Kringkastede EV-CAN-rammer (CAN-filtre på ch). */
export function filters() {
  return [
    { frame_id: 0x55b, bus: "ch", parameters: [{ name: "soc", expression: "[B0:B1]/640", unit: "%" }] },
    { frame_id: 0x390, bus: "ch", parameters: [
      // Rå bytes; backend maskerer: status (B5 >> 1) & 0x3F, AC-relé B3 & 0x20, CHAdeMO-relé B4 & 0x40
      { name: "chg_b5", expression: "B5", unit: "" },
      { name: "chg_b3", expression: "B3", unit: "" },
      { name: "chg_b4", expression: "B4", unit: "" },
    ] },
    { frame_id: 0x54b, bus: "ch", parameters: [
      { name: "hvac_b0", expression: "B0", unit: "" },
      { name: "hvac_b1", expression: "B1", unit: "" },
    ] },
    // SOH: (B4 >> 1) & 0x7F, regnes om i backend (WiCAN-uttrykk har ikke bit-skift)
    { frame_id: 0x5bc, bus: "ch", parameters: [{ name: "soh_b4", expression: "B4", unit: "" }] },
  ];
}
