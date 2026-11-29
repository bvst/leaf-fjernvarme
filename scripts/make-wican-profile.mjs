// Lager WiCAN-profilen for Leaf AZE0 (wican/leaf-aze0.json) fra scripts/lbc-map.mjs.
//   node scripts/make-wican-profile.mjs
//
// Formatet følger wican-fw/vehicle_profiles (car_model, init, pids[].parameters[]),
// med "bus" per rad og CAN-filtre slik /api/autopid/config beskriver dem (beta.16+).
// Feltnavn for buss/filtre må bekreftes i WiCAN-grensesnittet når enheten er på plass.
import { mkdirSync, writeFileSync } from "node:fs";
import { filters, lbcRows } from "./lbc-map.mjs";

const profile = {
  car_model: "Nissan: Leaf AZE0 2013-2017 (24 kWh) – leaf-fjernvarme",
  // Bilens egen OBD-protokoll (pinne 6/14) tas ikke i bruk; alt går på ch (12/13).
  init: "",
  pids: lbcRows(),
  filters: filters(),
  _notes: {
    awake_only: "Sett Automate > Settings: pause voltage = 13.0 V, så polles LBC bare når DC/DC er på (bilen kjører, lader eller har klima på).",
    period: "Grupper 2101/2102/2104: 300 s. CAN-filtre: 30 s.",
    source: "Byteposisjoner fra OVMS vehicle_nissanleaf.cpp (PollReply_Battery/BMS_Volt/BMS_Temp, 0x5BC), omregnet til WiCAN-indekser med rammebytes.",
  },
};

mkdirSync("wican", { recursive: true });
writeFileSync("wican/leaf-aze0.json", JSON.stringify(profile, null, 2) + "\n");
console.log(`wican/leaf-aze0.json: ${profile.pids.reduce((n, p) => n + p.parameters.length, 0)} parametre i ${profile.pids.length} forespørsler, ${profile.filters.length} CAN-filtre`);
