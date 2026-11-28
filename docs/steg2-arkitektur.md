# Steg 2 – arkitektur

Krav fra deg:
- Opptil 5 min svartid er OK når bilen sover.
- Tidsplanen sendes 10 min før.
- WiCAN skal være våken mens bilen lader.
- WiCAN-firmware beta.16 eller nyere.
- Appen må kunne bytte til OVMS hvis WiCAN ikke klarer å vekke EV-CAN.

## Oversikt

```
 iPhone (PWA)                    Cloudflare (gratis)                    EMQX Serverless (gratis)        Bilen
┌───────────┐  HTTPS + passkey  ┌────────────────────────────┐  REST: publish   ┌──────────────┐  MQTT/TLS  ┌──────────────┐
│ Knapp,    │ ────────────────▶ │ Worker                     │ ───────────────▶ │ Broker       │ ─────────▶ │ WiCAN Pro    │
│ status,   │ ◀──────────────── │  /api/state  /api/climate  │                  │  ACL per     │ ◀───────── │ (eller OVMS) │
│ tidsplan  │                   │  /api/schedule             │ ◀─────────────── │  bruker      │            └──────────────┘
└───────────┘                   │  Cron hvert minutt         │  webhook (HTTPS) │  regel → HTTP│
                                │  D1: tilstand, plan, logg  │                  └──────────────┘
                                │  Adapter: wican | ovms     │
                                └────────────────────────────┘
```

Prinsipper:
1. **Appen snakker aldri MQTT.** Bare Worker-en har broker-nøkler, og telefonen har bare en innloggingsøkt.
2. **Ingen fast forbindelse i backend.** Inn kommer data som webhook fra brokeren. Ut går kommandoer som REST-publish.
   Alt er tilstandsløse HTTP-kall, så det passer gratisnivåene.
3. **Én kanonisk datamodell. Alt bil-spesifikt ligger i et adapter.** WiCAN og OVMS er to adaptere bak samme grensesnitt.
4. **Ingen rå CAN over nettet.** WiCANs `can/tx`-bro og «Allow TX» forblir **av**. Bilen utfører bare
   to faste kommandoer (start/stopp) som ligger i en regel på WiCAN. Selv om broker-nøklene lekker,
   kan en angriper ikke sende vilkårlige CAN-rammer.

## Valg av tjenester

| Del | Valg | Hvorfor | Alternativ |
|---|---|---|---|
| Broker | **EMQX Serverless** (gratis: 1 M sesjonsminutter, 1 GB, 1 M regelhandlinger/mnd) | TLS, brukere med ACL, regelmotor som videresender til HTTP, REST-API for publish | HiveMQ Cloud Free (retained slettes etter 3 døgn, og den har ikke webhook), egen Mosquitto |
| Backend + PWA | **Cloudflare Workers** + statiske filer, **D1** (SQLite), **Cron Trigger** | Gratis, HTTPS på `*.workers.dev`, cron ned til hvert minutt | Supabase, en Raspberry Pi hjemme |
| Innlogging | **Passkey (WebAuthn, Face ID)**, én bruker. Første registrering krever en engangskode fra en Worker-hemmelighet | Ikke noe passord å lekke, og fungerer i PWA på iOS | Cloudflare Access (e-post-kode). Det fungerer dårligere i en PWA som er lagt på hjem-skjermen |

Sett forbruksgrensen i EMQX til 0. Da stopper tjenesten i stedet for å fakturere hvis kvoten
brukes opp. Regnestykket: WiCAN publiserer hvert 30. sek mens bilen er våken. Det gir under
100 000 regelhandlinger i måneden.

To ting er ubekreftet:
- Om REST-publish fungerer på Serverless (EMQX oppgir «REST API» på planen). Reserveløsning:
  Worker-en kobler til over MQTT-over-WebSocket i noen sekunder og publiserer.
- Hvilken nøyaktig syntaks webhook-regelen bruker.

Begge sjekkes i steg 3 før vi bygger mot dem.

## Kanonisk modell (det appen ser)

```jsonc
// GET /api/state
{
  "soc":        { "value": 78.4, "at": "2026-11-28T06:58:12Z" },
  "charging":   { "value": "charging", "at": "..." },   // none | plugged | charging | finished
  "v12":        { "value": 13.9, "at": "..." },
  "climate":    { "value": "on", "at": "..." },          // on | off | unknown
  "device":     { "online": true, "at": "..." },          // WiCAN/OVMS koblet til broker
  "pending":    { "id": "c_81f2", "action": "start", "exp": "...", "status": "sent" } // eller null
}
```

Hver verdi har sitt eget tidspunkt. Batteri-% kommer bare når bilen er våken, mens 12 V kommer
hver gang WiCAN er våken, så «sist oppdatert» er forskjellig per verdi. Tidspunktet settes av
brokeren når meldingen kommer inn, ikke av enheten.

Kommandoens livsløp: `queued → sent → acked → confirmed` (klima faktisk på/av, sett i `0x54B`).
Andre utfall er `expired` og `failed`.

## Adapter-grensesnitt (i Worker-en)

```ts
interface VehicleAdapter {
  // inn: én MQTT-melding fra webhook → delvise oppdateringer av kanonisk tilstand
  ingest(topic: string, payload: string, receivedAt: Date): StatePatch | AckEvent | null;
  // ut: kanonisk kommando → MQTT-meldinger som skal publiseres
  dispatch(cmd: { id: string; action: "start" | "stop"; exp: Date }): MqttPublish[];
  // når kommandoen er ferdig / utløpt
  clear(cmd): MqttPublish[];
}
```

Valget av adapter er en innstilling (`VEHICLE_ADAPTER=wican|ovms`). App, tidsplan og innlogging er like for begge.

### WiCAN-adapteret

| Retning | Topic | Innhold |
|---|---|---|
| Bil → | `wican/<id>/status` | `{"status":"online"/"offline"}` (retained, LWT) |
| Bil → | `wican/<id>/autopid` | CAN-filtre på `ch`: `soc` (0x55B), `chg` (0x390), `hvac` (0x54B), batterispenning |
| → Bil | `leaf/v1/cmd` (**retained**) | `{"id":"c_81f2","a":"start","exp":1795400000}` |
| Bil → | `leaf/v1/ack` | `{"id":"c_81f2","r":"sent"/"no_ack"/"expired"}` |

På WiCAN:
- Regel `mqtt.rx` på `leaf/v1/cmd` kjører skriptet `climate`.
- Skriptet sjekker at `exp` er i fremtiden (klokke via NTP) og at `id` ikke allerede er utført.
- Deretter sender det vekkerammene og 25 × `0x56E` på `ch` i 4 omganger à ≤ 8 rammer med `gap_ms: 100`.
  Etter en start sendes `0x56E [46]`.
- Til slutt publiserer skriptet en ack.
- Worker-en sletter den retained kommandoen (tom retained melding) når den får ack eller når kommandoen utløper.
  Da blir den ikke utført på nytt ved neste nap.

Hvorfor retained: WiCAN som sover får kommandoen ved neste nap (≤ 5 min) uten at backend må prøve på nytt.

### OVMS-adapteret (reserve)

OVMS v3 har innebygd MQTT («server v3») og innebygd Leaf-støtte:

| Retning | Topic | Innhold |
|---|---|---|
| Bil → | `ovms/<bruker>/<bil>/metric/v/b/soc` | batteri-% (og `v/c/charging`, `v/c/state`, `v/b/12v/voltage`, `v/e/hvac`) |
| Bil → | `ovms/<bruker>/<bil>/metric/s/v3/connected` m.fl. | online |
| → Bil | `ovms/<bruker>/<bil>/client/<klient>/command/<id>` | `climatecontrol on` / `climatecontrol off` |
| Bil → | `ovms/<bruker>/<bil>/client/<klient>/response/<id>` | svar |

OVMS sender selv riktige rammer på EV-CAN med sin egen CAN-kontroller og sover ikke slik WiCAN gjør.
Den passer i OBD-porten med Leaf-kabelen 1779000, så du trenger ikke lodde. Med `xnl modelyear 2014` og `canwrite yes`
går klima rett på EV-CAN. Bytte = sett inn OVMS, sett `VEHICLE_ADAPTER=ovms` og legg til OVMS-brukeren i EMQX.

## Tidsplan

- Lagres i D1: `{ dager: [1..5], tid: "07:15", tz: "Europe/Oslo", aktiv: true }` og eventuelle engangsunntak.
- Cron hvert minutt: når `nå ≥ tid − 10 min` og planen ikke er utført i dag, lager den en startkommando med `exp = tid + 5 min`.
  En kommando som ikke er utført innen `exp` blir merket `expired`. Da får du heller ikke varme 40 min for sent.
- Tidssonen beregnes i Worker-en (Intl API), så sommertid går av seg selv.
- Bilen stopper selv fjernklima etter sin egen tidsgrense (ca. 15 min for AZE0, må verifiseres). Appen trenger derfor ingen automatisk stopp.
  Stopp-knappen virker likevel, og når klimaet går er WiCAN våken, så stopp skjer på sekunder.

## Dvale (slik vi setter WiCAN)

| Innstilling | Verdi | Effekt |
|---|---|---|
| sleep_v / delay | 13,1 V / 5 min (standard) | Under lading og klima er DC/DC på (> 13,1 V), så WiCAN er **våken mens den lader** |
| nap-intervall | 5 min | Kommandoer når fram innen ≤ 5 min når bilen sover |
| autopid-intervall | 30 s | Sparer kvote og strøm |
| kritisk gulv | 11,9 V (fast) | Beskytter 12 V-batteriet |

Det som må måles i steg 3: hvor lenge en nap varer, og om den rekker Wi-Fi + MQTT + `mqtt.rx`.
Vi må også måle strømtrekket i søvn, under nap og våken.

## Sikkerhet

- TLS overalt. EMQX tar bare imot 8883/8084 (WSS).
- EMQX-brukere med ACL:
  - `wican`: kan publisere på `wican/<id>/#` og `leaf/v1/ack`, og abonnere på `leaf/v1/cmd`.
  - `ovms` (senere): bare sitt eget `ovms/...`-tre.
  - Backend bruker en REST-nøkkel.
- Webhook fra EMQX til Worker: hemmelig header og konstant-tids-sammenligning.
- Passkey-økt: `HttpOnly; Secure; SameSite=Strict`-cookie, 30 dager. Alle endepunkter som endrer noe, krever økt.
- Grense: maks 1 klimakommando per 30 s. Alle kommandoer logges med tidspunkt og hvem som sendte dem.
- WiCAN: passord på web-UI, `can/tx`-bro av, BLE av hvis du ikke bruker den.

## Steg 3 – rekkefølge

1. **Lesetest på bilen** (ingen kode): `docs/steg3a-lesetest.md`.
2. EMQX: opprett broker, brukere, ACL. Koble WiCAN til og se `status`/`autopid` komme inn.
3. Worker: webhook → D1 → `GET /api/state`, og en enkel PWA som bare viser verdier. Passkey-innlogging.
4. Bekreft at REST-publish og retained fungerer, ved å sende en ufarlig testmelding (ikke CAN).
5. Først nå: sendetest av klima, med manuell `POST /api/can/send` fra PC på hjemmenettet mens bilen lader.
   Deretter mens bilen sover. **Her avgjøres WiCAN eller OVMS.**
6. WiCAN-regel + skript, kommando-livsløp, knappen i appen.
7. Tidsplan.

Kilder:
- EMQX-priser: https://docs.emqx.com/en/cloud/latest/price/pricing.html
- EMQX-kvoter: https://docs.emqx.com/en/cloud/latest/create/restriction.html
- HiveMQ FAQ: https://community.hivemq.com/t/frequently-asked-questions-hivemq-cloud/514

## Tillegg (godkjent 28.11.2026)

1. **Tidsplan i Europe/Oslo med sommertid.** Planen lagres som lokal tid («07:15», ukedager) og regnes om
   til UTC for hver dato (`src/time.ts`, `src/schedule.ts`). Testet:
   - dagene rundt overgangene (25.10.2026 og 28.3.2027)
   - tid som ikke finnes (02:30 vår → 03:30)
   - tvetydig tid (02:30 høst → første forekomst)
   - plan rett etter midnatt (sendes kvelden før)
2. **Retained etter dvale.** Broker-siden er verifisert lokalt. WiCAN-siden testes når enheten kommer,
   og backend har en reserve: den sender på nytt etter 45 s tilkoblet uten kvittering. Se `docs/steg3b-retained-og-wican.md`.
3. **Om klimaet faktisk gikk, og hvor lenge.** Hver endring i 0x54B åpner/lukker en klimaøkt (`climate_sessions`).
   En kommando er først «bekreftet» når bilen rapporterer ønsket tilstand. Kvittering fra WiCAN alene
   gir status `acked`, og uten bekreftelse innen 4 min blir den `failed`. Appen viser øktene med start, slutt,
   varighet og kilde (tidsplan / appen / bilen).
4. **Push-varsel ved feilet planlagt oppvarming.** Web Push med VAPID, kryptert i Worker-en
   (`src/push.ts`, testet mot `http_ece`). Varsel sendes én gang når en planlagt kommando
   - utløper uten svar,
   - avvises av WiCAN (`no_ack`), eller
   - kvitteres uten at klimaet starter.

   På iPhone krever det at appen er lagt til på Hjem-skjerm.

Endringer etter verifisering mot lokal EMQX:
- EMQX tillater alt som standard (svarteliste). Tilgangsreglene må avsluttes med **Deny `#` for alle**.
- Webhook-handlingen må ha body `${.}`. Tom body ga `{}`.
- EMQX holder webhook-meldinger i kø (inntil 45 s) hvis Worker-en ikke svarer, og sjekker forbindelsen hvert 15. s.
