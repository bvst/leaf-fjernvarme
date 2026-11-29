# leaf-fjernvarme

Egen fjernvarme for Nissan Leaf 2014 (AZE0) etter at Nissans app ble lagt ned.
WiCAN Pro i OBD-porten → MQTT (EMQX Cloud) → Cloudflare Worker → PWA på iPhone.
OVMS kan brukes i stedet for WiCAN uten å endre appen.

- `docs/steg1-funn.md` – CAN-rammer, busser, batteri-%, dvale
- `docs/steg2-arkitektur.md` – arkitektur og tillegg
- `docs/steg3a-lesetest.md` – første test i bilen (bare lesing)
- `docs/steg3b-retained-og-wican.md` – retained etter dvale, WiCAN-test
- `docs/batterihelse.md` – SOH, Hx, celler og temperatur fra LBC via WiCAN
- `docs/oppsett.md` – Cloudflare, EMQX og lokal utvikling
- `wican/leaf-aze0.json` – WiCAN-profil (generert av `scripts/make-wican-profile.mjs`)

```
src/            Worker: API, passkey, webhook, tidsplan, push, adaptere (wican/ovms/demo)
public/         PWA (ingen byggesteg)
migrations/     D1-skjema
scripts/        oppsett, simulator, testdata, verifisering, e2e
test/           enhetstester (vitest)
```
