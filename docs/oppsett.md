# Oppsett: Cloudflare og EMQX Cloud

Rekkefølge: Cloudflare først (gir URL-en EMQX skal sende webhook til), så EMQX, så kobles de sammen.
Appen virker i **demomodus** (testdata, ingen broker) med en gang etter steg 1.

## 1. Cloudflare (gratis)

1. Lag konto på dash.cloudflare.com.
2. Velg én innloggingsmåte for verktøyet:
   - Lokalt: `npx wrangler login`. Det åpner nettleseren.
   - Eller lag et API-token: *My Profile → API Tokens → Create Token → «Edit Cloudflare Workers»*,
     og legg til *Account / D1 / Edit*. Sett `CLOUDFLARE_API_TOKEN` og `CLOUDFLARE_ACCOUNT_ID`.
3. Kjør:
   ```bash
   npm install
   bash scripts/setup-cloudflare.sh
   ```
   Skriptet gjør dette:
   - Oppretter D1-databasen og migrerer den.
   - Lager oppsettkode, webhook-hemmelighet og VAPID-nøkler (for push), og lagrer dem som Worker-hemmeligheter.
   - Ruller ut appen.

   Skriv ned oppsettkoden og webhook-hemmeligheten som skrives ut til slutt.
4. Åpne `https://leaf-fjernvarme.<konto>.workers.dev` i Safari på iPhone:
   - Skriv inn oppsettkoden og trykk **Lag passkey** (Face ID).
   - Velg Del → **Legg til på Hjem-skjerm**. Åpne appen derfra og trykk **Slå på varsler**.
5. (Valgfritt) Testdata: `node scripts/seed.mjs --remote`.

## 2. EMQX Cloud Serverless (gratis)

1. Lag konto på cloud-intl.emqx.com og opprett en **Serverless**-deployment.
   Velg region nær deg, f.eks. Frankfurt. **La forbruksgrensen stå på 0**, så stopper den i stedet for å fakturere.
2. *Access Control → Authentication*: legg til brukerne under, med lange tilfeldige passord:
   - `wican` – til WiCAN Pro
   - `ovms` – bare hvis vi bytter til OVMS
   - `verifier` – til verifiseringsskriptet. Kan slettes etterpå.
3. *Access Control → Authorization*. **Viktig: EMQX tillater alt som ikke er avvist (standard).**
   Legg inn reglene under, og avslutt med en avvisningsregel for alle:

   | Fane | Bruker | Topic | Handling | Tillat/Avvis |
   |---|---|---|---|---|
   | Username | wican | `wican/+/status` | Publish | Allow |
   | Username | wican | `wican/+/autopid` | Publish | Allow |
   | Username | wican | `leaf/v1/ack` | Publish | Allow |
   | Username | wican | `leaf/v1/cmd` | Subscribe | Allow |
   | Username | ovms | `ovms/#` | Publish & Subscribe | Allow |
   | Username | verifier | `leaf/v1/test/#` | Publish & Subscribe | Allow |
   | Username | verifier | `leaf/v1/cmd` | Subscribe | Allow |
   | All Users | – | `#` | Publish & Subscribe | **Deny** |

4. *API Key*: lag en App ID og App Secret. Noter også API-adressen (base-URL) som står der.
5. *Data Integration*:
   - Lag en **HTTP Server**-connector:
     - URL: `https://leaf-fjernvarme.<konto>.workers.dev`
     - Header: `content-type: application/json`
   - Lag en regel med denne SQL-en:
     ```sql
     SELECT topic, payload, timestamp, username, clientid
     FROM "wican/+/status", "wican/+/autopid", "leaf/v1/ack", "ovms/#", "leaf/v1/test/hook"
     ```
   - Gi regelen en handling med denne connectoren:
     - Metode `POST`
     - Path `/hook/emqx`
     - Header `x-hook-secret: <webhook-hemmeligheten fra steg 1>`
     - **Body: `${.}`**. Tom body ga `{}` i den lokale testen.
6. Koble Worker-en til EMQX:
   ```bash
   echo '<App ID>'     | npx wrangler secret put EMQX_APP_ID
   echo '<App Secret>' | npx wrangler secret put EMQX_APP_SECRET
   ```
   Sett `EMQX_API_URL` i `wrangler.toml` til base-URL-en fra steg 4 (den som slutter før `/publish`).
   Rull ut med `npx wrangler deploy`.
7. Verifiser skyen med samme skript som er kjørt mot lokal EMQX:
   ```bash
   node scripts/verify-emqx.mjs --api <base-URL> --app-id <App ID> --app-secret <App Secret> \
     --mqtt mqtts://<deployment-adresse>:8883 --user verifier --pass <passord> \
     --wican-user wican --wican-pass <passord>
   ```
   Test F (webhook) går mot Worker-en i skyen og kjøres ikke av skriptet. Sjekk den slik:
   ```bash
   npx mqtt pub -h <deployment-adresse> -p 8883 --protocol mqtts -u verifier -P <passord> -t leaf/v1/test/hook -m hei
   ```
   Den skal gi en «hook»-linje i `npx wrangler tail`.
8. Prøv hele kjeden uten bil ved å la simulatoren spille WiCAN:
   ```bash
   node scripts/simulator.mjs --url mqtts://<deployment-adresse>:8883 --user wican --pass <passord> --id demo \
     --sleep-after 30 --nap-every 300 --nap-for 20
   ```
   Sett `VEHICLE_ADAPTER = "wican"` og `WICAN_DEVICE_ID = "demo"` i `wrangler.toml` og rull ut.

## Lokal utvikling

```bash
# EMQX 5.8 (åpen kildekode) lokalt, så samme oppsett som i skyen:
bin/emqx start                                # fra utpakket EMQX
node scripts/local-emqx-setup.mjs             # brukere, ACL, API-nøkkel, webhook → .dev.vars
node scripts/gen-vapid.mjs --dev-vars
npm run db:migrate:local
npm run dev                                   # http://localhost:8787
node scripts/simulator.mjs --id demo          # simulert WiCAN
npm test                                      # enhetstester
node scripts/verify-emqx.mjs --hook-port 8790 # broker-tester (stopp wrangler dev eller bruk annen port)
node scripts/e2e.mjs                          # nettleser-test med virtuell passkey (ny database)
node scripts/e2e-flows.mjs --resend           # tidsplan, dvale/nap, reserve-sending, push ved feil
```

`.dev.vars` trenger `VEHICLE_ADAPTER=wican`, `WICAN_DEVICE_ID=demo`,
`EMQX_API_URL=http://127.0.0.1:18083/api/v5` og `SETUP_CODE=…`.
