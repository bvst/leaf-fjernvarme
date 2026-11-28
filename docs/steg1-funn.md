# Steg 1 – funn (før vi bygger)

Bil: Nissan Leaf 2014 AZE0, 24 kWh, EU. Maskinvare: MeatPi WiCAN Pro.
Kilder: OVMS3 `vehicle/OVMS.V3/components/vehicle_nissanleaf` (master, nov. 2026),
wican-fw `dev-v6` (6.0.0-beta.15/16) og docs.meatpi.com/wican-pro.

## 1. Klima-kommandoer (OVMS)

OVMS velger buss ut fra modellår (`SendCommand()` i `vehicle_nissanleaf.cpp`):

| Modellår | Buss | ID | Lengde |
|---|---|---|---|
| < 2016 (vår bil) | **EV-CAN** (OVMS CAN1) | `0x56E` | **1 byte** |
| ≥ 2016 | CAR-CAN (OVMS CAN2) | `0x56E` | 4 byte |

Databyte (for 2014 sendes bare første byte):

| Kommando | Byte 0 | (2016+: byte 1–3) |
|---|---|---|
| Start klima | `0x4E` | `08 12 00` |
| Stopp klima | `0x56` | `00 01 00` |
| «Auto disable» / hvile | `0x46` | `08 32 00` |
| Start lading | `0x66` | `08 12 00` |

Sekvens for 2013–2015 (`CommandWakeupAZE0()` + `RemoteCommandTimer()`):

1. Vekkerammer på EV-CAN: `0x679` `[00]` og `0x5C0` `[00 00 00 00 00 00 00 00]`.
2. Kommandoen `0x56E` sendes 25 ganger, hver 100 ms (1 + `REMOTE_COMMAND_REPEAT_COUNT` 24).
3. Ca. 1 s etter siste: `0x56E` `[46]` én gang (bare etter «start»).

Nissan-TCU-en må være frakoblet, ellers overstyrer den `0x56E`.

Status for klima leses fra `0x54B` (byte 1: `0x47`/`0x49` varme, `0x78`/`0x76` kjøling,
`0x4B` fjernvarme, `0x71` fjernkjøling; byte 0 = `0x10` klima på) og `0x54C`/`0x54A` (vifte, settpunkt).
Alle disse er EV-CAN.

## 2. Når WiCAN Pro EV-CAN?

- Leaf ZE0/AZE0 OBD-port: pinne 6/14 = CAR-CAN, pinne 12/13 = EV-CAN (ingen gateway før ZE1).
- WiCAN Pro har tre CAN-busser på OBD-kontakten (pinout-siden):
  - Egen CAN-kontroller i ESP32: **bare pinne 6/14**. Dette er det MQTT-topicen
    `wican/<id>/can/tx` og `can/rx` bruker. **Den når altså CAR-CAN, ikke EV-CAN.**
  - OBD-brikken (STN/ELM-kompatibel) kan i tillegg bruke «CH CAN» = **pinne 12/13, 500 kbit/s**.
- Fra firmware **6.0.0-beta.15** finnes `can.send` med `"bus": "ch"`:
  `POST /api/can/send`, regelhandlingen «Send a CAN frame» og `can_send()` i skript.
  Inntil 8 rammer per forespørsel med `gap_ms` mellom; ca. 0,25–0,6 s per send via brikken.
  Svaret sier per ramme om noen kvitterte (`sent` / `no_ack`).
- Fra **6.0.0-beta.16** kan CAN-filtre (Automate > Parameters) lytte på `ch`, så
  kringkastede EV-CAN-rammer kan leses og publiseres på MQTT.
- Regler kan utløses av `mqtt.rx` (melding på et topic). Da kan kjeden bli:
  MQTT-melding → regel → skript/`can_send` på `ch`.

**Konklusjon:** Ja, men bare via OBD-brikken i ny beta-firmware, ikke via rå `can/tx`.
MeatPi skriver selv at `can.send` er testet på benk og ikke i bil. Doksidene henger etter
release notes (regelhandlingen står ikke der ennå). Dette må verifiseres i bilen først.

Uavklarte risikoer:
- Om en ramme som sendes til en sovende EV-CAN (ingen kvittering) likevel vekker VCM.
  OVMS bruker ESP32-kontrolleren, som sender om igjen til noen kvitterer; brikken melder `no_ack`.
- 25 × 100 ms må deles i 4 sendinger à ≤ 8 rammer, med ca. 0,5 s pause mellom. Trolig ok, men uprøvd.
- Ikke bruk 6.0.0-beta.1–9 (kan ødelegge OBD-brikken ved oppvåkning).

## 3. Batteri-%, lading, 12 V

Kringkastet på EV-CAN (bare når bilen er våken: kjører, lader, klima på):

| Ramme | Innhold |
|---|---|
| `0x55B` | SOC 10 bit: `(d0<<2 \| d1>>6) / 10` % (fra batteristyringen) |
| `0x1DB` | Dashbord-SOC: `d4 & 0x7F` % (AZE0), batteristrøm/-spenning |
| `0x5BC` | GIDs (energi igjen), grunnlag for «new car»-SOC |
| `0x390` | AZE0-lader: effekt, AC-/CHAdeMO-relé, status `(d5>>1)&0x3F` (`0x04` lader, `0x02` ferdig) |
| `0x5C0` | Batteritemperatur |

Diagnose: BMS `0x79B` → `0x7BB`, `21 01` (gruppe 1) osv., også EV-CAN (OVMS poller på buss 1).
Ikke nødvendig når kringkasting virker.

CAR-CAN (6/14) har bl.a. `0x5B9` (ladestreker), `0x5A9` (rekkevidde) og `0x60D` (lås/dører).

12 V: WiCAN måler selv batterispenningen på pinne 16 (vises i `/api/sleep` og autopid). Det trengs ingen CAN.

Viktig: når bilen sover er EV-CAN stille. Appen må vise siste kjente verdi med tidspunkt.

## 4. Dvale

WiCAN Pro: sover når spenningen er under `sleep_v` (standard 13,1 V) i `sleep_delay` (standard 5 min).
Den våkner når spenningen er over `wake_v` (13,2 V), og dessuten med periodiske «naps» (5 min–24 t, standard 30 min).
I søvn er radioene av, så den kan ikke nås over MQTT. Den har et hardt gulv: under 11,9 V i 5 min sover den uansett.

Forslag (hybrid):
1. **Kommando som «ønsket tilstand», retained på MQTT** (f.eks. `leaf/cmd/climate` = `{"on":true,"id":…,"exp":…}`).
   Når WiCAN er våken eller tar en nap, får den den med en gang via `mqtt.rx` og utfører den, så lenge den ikke er utløpt.
2. **Nap-intervall 5 min** (korteste mulige) som utgangspunkt. Svartid blir da opptil 5 min, ikke 1 min.
3. **Hold våken når bilen gir strøm**: når den lader eller klima er på, er DC/DC aktiv (> 13,1 V), så WiCAN er våken og svarer på sekunder.
4. **Tidsplan sendes i forkant**: planlagt 07:15 publiseres ca. 07:05, så en nap rekker å fange den.
5. Hvis ~1 min er et krav når bilen sover: senk `sleep_v` slik at WiCAN holder seg våken med Wi-Fi.
   Det koster anslagsvis 1–2,5 Ah/døgn (må måles). Det er for mye over flere dager uten lading, så det bør
   kombineres med en regel om å sove ved lav spenning (f.eks. < 12,3 V).

Neste: mål faktisk strømtrekk våken/nap, og hvor lenge en nap varer, før vi velger.
