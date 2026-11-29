# Batterihelse (LeafSpy-inspirert)

Appen har en side «Batterihelse» med:
- SOH
- Hx
- kapasitet (Ah)
- 96 cellespenninger (min/maks/snitt og avvik per celle)
- pakkespenning
- temperatur
- historikk for SOH, Hx, Ah og celleavvik over 3 mnd / 1 år / alt, også som tabell

## Datakilde

| Verdi | Kilde | Bytes (OVMS `reply_data`) | Omregning |
|---|---|---|---|
| Hx | LBC `21 01` (0x79B → 0x7BB) | 26–27 | /100 % |
| Kapasitet | LBC `21 01` | 33–35 | /10000 Ah (ny AZE0 24 kWh ≈ 66 Ah) |
| Celler 1–96 | LBC `21 02` | 0–191, 2 bytes per celle | mV |
| Pakkespenning | LBC `21 02` | 192–193 | /100 V |
| Temperatur 1–4 | LBC `21 04` | 2, 5, 8, 11 | °C (signert byte, 0xFF = ubrukt sensor) |
| SOH | kringkastet `0x5BC` | B4 | `(B4 >> 1) & 0x7F` % |

Kilden er OVMS `vehicle_nissanleaf.cpp` (`PollReply_Battery`, `PollReply_BMS_Volt`, `PollReply_BMS_Temp`, `0x5BC`).
OVMS maskerer SOH med `0xF7`. Jeg bruker `0x7F` (7 bit), siden `0xF7` ser ut som en skrivefeil.

LBC sitter på EV-CAN, så forespørslene går på WiCANs `ch`-buss (OBD-pinne 12/13) via OBD-brikken.

## WiCAN-profilen

`node scripts/make-wican-profile.mjs` lager `wican/leaf-aze0.json` med:
- 3 forespørsler og 103 parametre
- 4 CAN-filtre (batteri-%, lading, klima, SOH)

WiCANs uttrykk teller med ISO-TP-rammebytes (`10 LL`, `21`, `22` …). Indeksene er derfor regnet om
(`scripts/lbc-map.mjs`) og kontrollert mot WiCANs egen ZE1-profil: Hx = B36 og SOC = B39/B41/B42 for ZE1.
En enhetstest rammer inn syntetiske AZE0-svar og sjekker at alle verdiene kommer riktig ut.

WiCAN har ikke min/maks i uttrykk og publiserer ikke rå svar. Derfor er hver celle sin egen parameter
(`c01`–`c96`), og backend regner min, maks, snitt og avvik.

## Bare når bilen er våken

- **WiCAN:** sett *pause voltage* til **13,0 V** i Automate-innstillingene. LBC polles da bare når DC/DC-omformeren
  er på, altså når bilen kjører, lader eller har klima på. Når bilen sover, svarer ikke LBC.
  Det er også best ikke å spørre moduler på en sovende bil: WiCAN beskriver en Nissan Ariya som lagret feilkoder av det.
- **Periode:** 300 s for LBC-gruppene.
- **Backend:** lager høyst ett øyeblikksbilde i timen. Det krever at alle 96 celler er målt innenfor 10 min.
  Verdiene kan komme i flere MQTT-meldinger. Historikken viser siste bilde per døgn.

Verifisert med simulert WiCAN mot lokal EMQX: ingen LBC-data uten lading. Under lading ble 7 publiseringer
(i to deler hver) til 1 øyeblikksbilde med alle 96 celler.

## OVMS

OVMS poller LBC selv. OVMS-adapteret leser `v/b/soh`, `xnl/v/b/hx`, `v/b/cac`, `v/b/voltage`,
`v/b/c/voltage` og `v/b/c/temp`, så siden virker likt med OVMS.

## Må verifiseres på bilen

1. At `21 02` (29 rammer) kommer helt fram via `ch`-bussen.
   Test i WiCAN *Automate > Test* med bus `ch`, init fra profilen og kommando `2102`. `raw` skal ha 29 linjer fra `7BB`.
2. Svarlengden for `21 01` på din bil. OVMS forventer 51 bytes etter `61 01` for ZE1, og noe annet for AZE0.
   Sammenlign Hx og Ah med LeafSpy hvis du har det.
3. Om WiCAN godtar 97 parametre på én forespørsel, og om de publiseres i én eller flere MQTT-meldinger.
   Backend takler begge deler.
4. Feltnavnene `bus` og `filters` i profilen mot WiCAN-grensesnittet (beta.16).
