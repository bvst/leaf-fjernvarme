# Steg 3b – retained kommando etter dvale (punkt 2)

Spørsmålet er om en WiCAN-regel (`mqtt.rx` på `leaf/v1/cmd`) utløses av den retained kommandoen når WiCAN
kobler til igjen etter dvale.

## Det som er verifisert nå (uten WiCAN)

Mot lokal EMQX 5.8 (`scripts/verify-emqx.mjs`, alle 6 OK):

| Test | Resultat |
|---|---|
| B | Retained melding via REST leveres til ny abonnent med en gang, med `retain=true` |
| C | Abonnenten kobles brått fra (som WiCAN når radioen slås av), og kommandoen publiseres mens den sover. Ved ny tilkobling (clean session) leveres kommandoen innen få ms |
| D | Tom melding med `retain=true` sletter. Uten `retain` blir den lagrede liggende |
| E | Tilgangsreglene stopper publisering på `leaf/v1/cmd` fra feil bruker, og `wican` får ikke abonnere på `#` |
| F | Webhook får `topic, payload, timestamp, username, clientid` og hemmelig header. Retained levering til ny abonnent gir **ingen** ny webhook |

Hele flyten er også kjørt med en simulert WiCAN som sover og tar nap (`scripts/e2e-flows.mjs`):
- Tidsplan utløst mens WiCAN sov.
- Kommandoen kom fram ved neste nap, med `retained=true`.
- WiCAN kvitterte, klima ble bekreftet, og backend slettet den retained kommandoen.

De samme testene skal kjøres mot EMQX Cloud før WiCAN kommer (se `docs/oppsett.md`, steg 7).

## Det som gjenstår: selve WiCAN-regelen

Det er ikke dokumentert om WiCANs `mqtt.rx`-trigger reagerer på meldinger med retain-flagg, eller om
WiCAN abonnerer på regelens topic før eller etter at MQTT-forbindelsen er oppe etter en nap.
Det må testes på enheten. Derfor har backend en reserve:

> Hvis enheten har vært tilkoblet i 45 s og kommandoen fortsatt ikke er kvittert, sender cron
> kommandoen på nytt som vanlig (ikke-retained) melding. Det er testet med `simulator.mjs --ignore-retained`.

Konsekvens: **WiCAN-skriptet må ignorere id-er det allerede har utført** (svar `"r":"dup"`), ellers kan
klimakommandoen sendes to ganger. Det er ufarlig for «start», men unødvendig.

## Testprosedyre når WiCAN er på plass (ingen CAN-sending)

1. Firmware ≥ 6.0.0-beta.16, MQTT mot EMQX Cloud med brukeren `wican`.
2. Lag en regel: trigger `mqtt.rx`, topic `leaf/v1/cmd`, handling `mqtt.publish` til `leaf/v1/ack`
   med payload som inneholder `evt_payload` (eller en fast tekst hvis mal ikke støttes).
   **Ingen CAN-handling ennå.**
3. Sett nap-intervall til 5 min og la bilen sove (ikke på lading).
4. Når `wican/<id>/status` er `offline`, publiser en testkommando som retained:
   `{"id":"t1","a":"noop","exp":<nå+600>}` til `leaf/v1/cmd` (fra EMQX-konsollen eller `verify`-brukeren).
5. Vent på neste nap. Forventet: én melding på `leaf/v1/ack` innen ca. 5 min.
   - Kommer den, utløses regelen av retained meldinger. **Primærveien virker.**
   - Kommer den ikke, men WiCAN viser `online`: retained utløser ikke regelen, og vi
     lener oss på reserven (svartid ≤ nap-intervall + 45 s + 1 min cron).
   - Mål også hvor lenge nap-en varer (`online` → `offline`) og om den rekker Wi-Fi + MQTT + regel.
6. Gjenta tre ganger.

## Utkast til klimaskript på WiCAN (ikke i bruk før sendetesten i steg 3.5)

Logikk:

```
ved mqtt.rx på leaf/v1/cmd:
  cmd = json(evt_payload);  hvis tom → stopp
  hvis cmd.id i utført_liste → publiser ack {id, r:"dup"}; stopp
  hvis cmd.exp < nå (NTP) → publiser ack {id, r:"expired"}; stopp
  legg cmd.id i utført_liste
  can_send(bus "ch"): 0x679 [00], 0x5C0 [00×8]          # vekk VCM
  4 × can_send(bus "ch", 8 rammer, gap 100 ms): 0x56E [4E] (start) eller [56] (stopp)  # 25 totalt
  hvis start: vent 1 s, can_send 0x56E [46]
  publiser ack {id, r: "sent" | "no_ack"}               # no_ack hvis ingen kvitterte på bussen
```

Syntaksen for Berry-skript og `can_send()` sjekkes mot WiCAN-dokumentasjonen når enheten er på plass.
