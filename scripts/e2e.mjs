// Ende-til-ende-test i Chromium mot `wrangler dev` + lokal EMQX + scripts/simulator.mjs.
// Bruker en virtuell passkey (WebAuthn) via Chrome DevTools-protokollen.
//
//   node scripts/e2e.mjs [--base http://localhost:8787] [--shots <mappe>]

import { chromium } from "playwright-core";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("base", "http://localhost:8787");
const SHOTS = arg("shots");
const CODE = arg("code", "dev-setup-code");

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/opt/pw-browsers/chromium" });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1, locale: "nb-NO", timezoneId: "Europe/Oslo", colorScheme: "dark" });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send("WebAuthn.enable");
await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
});

const step = (s) => console.log(`• ${s}`);
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };

await page.goto(BASE);
await page.getByPlaceholder("Oppsettkode").fill("feil-kode");
await page.getByRole("button", { name: "Lag passkey" }).click();
await page.getByText("Feil oppsettkode").waitFor();
step("feil oppsettkode avvises");

await page.getByPlaceholder("Oppsettkode").fill(CODE);
await shot("1-oppsett");
await page.getByRole("button", { name: "Lag passkey" }).click();
await page.getByRole("heading", { name: "Leaf" }).waitFor();
step("passkey registrert, innlogget");

await page.getByText("tilkoblet", { exact: true }).waitFor({ timeout: 45_000 });
step("simulert WiCAN er tilkoblet (status via webhook)");
await page.waitForFunction(() => document.querySelector(".card .value")?.textContent?.includes("%"), null, { timeout: 30_000 });
step("batteri-% vises");
await shot("2-hoved");

await page.getByRole("button", { name: /Start/ }).click();
await page.getByText(/Starter …|Stopp/).first().waitFor();
step("start sendt");
await page.getByRole("button", { name: /Stopp/ }).waitFor({ timeout: 30_000 });
step("klima bekreftet PÅ av bilen (0x54B), knappen viser Stopp");
await page.getByText("går nå").waitFor();
await shot("3-varmer");

await page.waitForTimeout(31_000); // rate limit 30 s
await page.getByRole("button", { name: /Stopp/ }).click();
await page.getByRole("button", { name: /Start/ }).waitFor({ timeout: 30_000 });
step("stopp bekreftet, klimaøkt avsluttet");

await page.getByRole("button", { name: "Logg ut" }).click();
await page.getByRole("button", { name: "Logg inn med passkey" }).click();
await page.getByRole("heading", { name: "Leaf" }).waitFor();
step("logget ut og inn igjen med passkey");

const unauth = await (await fetch(`${BASE}/api/state`)).status;
if (unauth !== 401) throw new Error(`/api/state uten innlogging ga ${unauth}`);
step("API avviser kall uten innlogging (401)");

await browser.close();
console.log("E2E OK");
