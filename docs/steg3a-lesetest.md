# Steg 3a – lesetest av 0x55B på ch-bussen (pinne 12/13)

Målet er å bekrefte at WiCAN Pro hører EV-CAN og at batteri-% kan leses. **Ingenting sendes på bilens busser.**

## Forberedelser

1. Oppdater WiCAN til **6.0.0-beta.16 eller nyere** (System > Firmware).
   - Gjør det mens WiCAN er våken etter en kjøretur, eller fra strømtilkobling.
   - Hvis siden ber om oppdatering av OBD-brikken (V2.3.24): trekk ut WiCAN, vent 1 min, sett den inn igjen, og la den oppdatere.
2. Sjekk at **CAN over MQTT → Allow TX er av**.
3. Sett bilen på **lading** (da er EV-CAN våken), eller sett den i READY.
4. PC/Mac på samme Wi-Fi som WiCAN. Finn IP-adressen (f.eks. `192.168.1.50`).

## Test 1 – lytt etter 0x55B på ch (dette er hovedtesten)

```bash
WICAN=192.168.1.50
curl -s -X POST "http://$WICAN/api/autopid/test" \
  -H 'Content-Type: application/json' \
  -d '{"filter":{"frame_id":1371,"monitor_ms":2000,"bus":"ch","bus_kbps":500}}'
```

(1371 = 0x55B.) Forventet: `"ok":true` og en `payload` på 8 byte, f.eks. `"C4 40 ..."`.

Regn ut batteri-%: `((B0 << 2) | (B1 >> 6)) / 10`.
Eksempel: `C4 40` → `0xC4·4 + 0x40/64 = 784 + 1 = 785` → **78,5 %**. Sammenlign med dashbordet.

Hvis svaret er «no frame with this CAN ID» kan det ha tre årsaker:
- Bilen sover. Prøv mens den lader, eller i READY.
- `bus` blir ikke tatt imot i `filter` på din versjon. Se `transcript` i svaret.
- Pinne 12/13 er ikke EV-CAN på din bil. Det ville vært overraskende.

## Test 2 – kontroll: samme ramme på pinne 6/14

```bash
curl -s -X POST "http://$WICAN/api/autopid/test" \
  -H 'Content-Type: application/json' \
  -d '{"filter":{"frame_id":1371,"monitor_ms":2000}}'
```

Forventet: ingen ramme (0x55B finnes bare på EV-CAN). Hvis den **finnes** her, er EV-CAN også
tilgjengelig på 6/14, og vi kan forenkle mye.

## Test 3 – flere EV-CAN-rammer vi trenger senere

Samme kommando som test 1 med disse `frame_id`-ene:

| frame_id | hex | Hva |
|---|---|---|
| 475 | 0x1DB | dashbord-SOC i `B4 & 0x7F` |
| 912 | 0x390 | ladestatus `(B5 >> 1) & 0x3F` (04 = lader, 02 = ferdig) |
| 1355 | 0x54B | klima (B1: 47/49 varme, 78/76 kjøling; B0 = 10 klima på) |

## Test 4 – (valgfri) diagnose mot batteristyringen på 6/14

På ZE1 leser WiCAN-profilen SOC med `ATSH79B` / `21 01` på standard OBD-pinner. Det er usikkert om AZE0
ruter dette til 6/14. Prøv i *Automate > Test* med init `ATSP6;ATSH79B;ATFCSH79B;ATFCSD300000;ATFCSM1;ATCRA7BB;`
og kommandoen `2101`. Lim inn `raw` hvis du får svar.

## Test 5 – sett opp filteret permanent

*Automate > Parameters > Custom > Add CAN filter*:

- CAN ID: 0x55B (1371)
- Bus: CH CAN, 500 kbit/s
- Parameter `soc`, uttrykk: `[B0:B1]/640`. Gir % med feil < 0,1, fordi de 6 laveste bitene hører til andre signaler.

Slå på MQTT (vår EMQX settes opp i steg 3.2). Da skal `soc` komme på `wican/<id>/autopid`.

## Lim inn i chatten

- Firmwareversjon og OBD-brikkeversjon.
- Hele JSON-svaret fra test 1 og 2 (og 3/4 hvis du kjørte dem).
- Hva dashbordet viste av batteri-% samtidig, og om bilen ladet eller sto i READY.
