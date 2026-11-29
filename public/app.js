// Leaf fjernvarme – PWA. Ingen byggesteg, ingen avhengigheter.
import { cellChart, lineChart } from "/charts.js";

const $app = document.getElementById("app");
const TZ = "Europe/Oslo";
const OPEN = ["queued", "sent", "acked"];
const DAY_LABELS = ["M", "T", "O", "T", "F", "L", "S"];
const DAY_NAMES = ["mandag", "tirsdag", "onsdag", "torsdag", "fredag", "lørdag", "søndag"];

let view = null;
let battery = null;
let page = location.hash === "#batteri" ? "battery" : "main";
let range = "365";
let showTable = false;
let lastSig = "";
let busy = false;
let pollTimer = null;

// ------------------------------------------------------------ hjelpere

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const clock = (ms) => new Intl.DateTimeFormat("nb-NO", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).format(ms);
const dayLabel = (ms) => {
  const f = (d) => new Intl.DateTimeFormat("sv-SE", { timeZone: TZ }).format(d); // YYYY-MM-DD
  const today = f(Date.now());
  const yesterday = f(Date.now() - 86400_000);
  const tomorrow = f(Date.now() + 86400_000);
  const d = f(ms);
  if (d === today) return "i dag";
  if (d === yesterday) return "i går";
  if (d === tomorrow) return "i morgen";
  return new Intl.DateTimeFormat("nb-NO", { timeZone: TZ, weekday: "long", day: "numeric", month: "short" }).format(ms);
};
function ago(ms) {
  if (!ms) return "aldri";
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 45) return "akkurat nå";
  const m = Math.round(s / 60);
  if (m < 60) return `for ${m} min siden`;
  const h = Math.round(m / 60);
  if (h < 24) return `for ${h} t siden`;
  return `${dayLabel(ms)} kl. ${clock(ms)}`;
}
const fmtNum = (n, d = 0) => new Intl.NumberFormat("nb-NO", { minimumFractionDigits: d, maximumFractionDigits: d }).format(n);

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { showLogin(); throw new Error("Ikke innlogget"); }
  if (!res.ok) throw new Error(data.error || `Feil ${res.status}`);
  return data;
}

// ------------------------------------------------------------ WebAuthn (passkey)

const b64uToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)).buffer;
const bufToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function credToJSON(cred) {
  if (typeof cred.toJSON === "function") return cred.toJSON();
  const r = cred.response;
  const response = { clientDataJSON: bufToB64u(r.clientDataJSON) };
  if (r.attestationObject) {
    response.attestationObject = bufToB64u(r.attestationObject);
    response.transports = r.getTransports ? r.getTransports() : [];
  } else {
    response.authenticatorData = bufToB64u(r.authenticatorData);
    response.signature = bufToB64u(r.signature);
    if (r.userHandle) response.userHandle = bufToB64u(r.userHandle);
  }
  return { id: cred.id, rawId: bufToB64u(cred.rawId), type: cred.type, response, clientExtensionResults: cred.getClientExtensionResults(), authenticatorAttachment: cred.authenticatorAttachment };
}

async function register(code) {
  const opts = await api("/api/auth/register/options", { method: "POST", body: JSON.stringify({ code }) });
  const cred = await navigator.credentials.create({
    publicKey: {
      ...opts,
      challenge: b64uToBuf(opts.challenge),
      user: { ...opts.user, id: b64uToBuf(opts.user.id) },
      excludeCredentials: (opts.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })),
    },
  });
  await api("/api/auth/register/verify", { method: "POST", body: JSON.stringify({ ...credToJSON(cred), name: navigator.platform || "enhet" }) });
}

async function login() {
  const opts = await api("/api/auth/login/options", { method: "POST" });
  const cred = await navigator.credentials.get({
    publicKey: { ...opts, challenge: b64uToBuf(opts.challenge), allowCredentials: (opts.allowCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })) },
  });
  await api("/api/auth/login/verify", { method: "POST", body: JSON.stringify(credToJSON(cred)) });
}

async function showLogin() {
  stopPolling();
  const me = await fetch("/api/auth/me").then((r) => r.json()).catch(() => ({}));
  $app.innerHTML = `
    <section class="login">
      <h1>Leaf fjernvarme</h1>
      ${me.hasPasskey
        ? `<p>Logg inn med Face ID.</p>
           <button class="btn primary" id="login">Logg inn med passkey</button>`
        : `<p>Første gang: skriv inn oppsettkoden og lag en passkey på denne telefonen.</p>
           <input id="code" type="password" autocomplete="one-time-code" placeholder="Oppsettkode" aria-label="Oppsettkode"><br>
           <button class="btn primary" id="register">Lag passkey</button>`}
      <p class="err" id="err"></p>
    </section>`;
  const err = document.getElementById("err");
  document.getElementById("login")?.addEventListener("click", async () => {
    try { await login(); start(); } catch (e) { err.textContent = e.message === "Ikke innlogget" ? "" : `Innlogging feilet: ${e.message}`; }
  });
  document.getElementById("register")?.addEventListener("click", async () => {
    try { await register(document.getElementById("code").value.trim()); start(); } catch (e) { err.textContent = e.message; }
  });
}

// ------------------------------------------------------------ hovedvisning

function heroHtml(v) {
  const climate = v.state.climate?.value;
  const cmd = v.command;
  const open = cmd && OPEN.includes(cmd.status);
  const running = v.sessions.find((s) => s.running);
  const deviceOn = v.state.device?.value === true;

  if (open) {
    const what = cmd.action === "start" ? "Starter" : "Stopper";
    const sub = cmd.status === "acked"
      ? "Bilen fikk beskjed. Venter på at klimaet " + (cmd.action === "start" ? "starter" : "stopper") + " …"
      : deviceOn ? "Sender til bilen …" : `Bilen sover. Kommandoen når fram innen ca. 5 min (senest ${clock(cmd.exp)}).`;
    return `<button class="big wait" disabled>${what} …<small>${cmd.source === "schedule" ? "fra tidsplan" : "venter"}</small></button>
            <p class="sub">${esc(sub)}</p>`;
  }
  if (climate === "on") {
    const min = running ? running.duration_min : 0;
    return `<button class="big stop" data-action="stop">Stopp<small>Varmer · ${min} min</small></button>
            <p class="sub">Startet ${running ? clock(running.started_at) : ""}. Bilen stopper selv etter sin tidsgrense.</p>`;
  }
  return `<button class="big" data-action="start">Start<small>varme</small></button>
          <p class="sub">${deviceOn ? "Bilen er tilkoblet." : "Bilen sover. Start kan ta opptil 5 min."}</p>`;
}

function failureBanner(v) {
  const c = v.command;
  if (!c || !["failed", "expired"].includes(c.status) || Date.now() - c.status_at > 3 * 3600_000) return "";
  const what = c.source === "schedule" ? "Planlagt oppvarming" : c.action === "start" ? "Start" : "Stopp";
  return `<p class="banner bad" role="alert"><strong>${what} feilet</strong> ${clock(c.status_at)}: ${esc(c.detail || "ukjent feil")}.</p>`;
}

function chargingText(c) {
  return { charging: "Lader", finished: "Ferdig ladet", plugged: "Kabel i", none: "Ikke tilkoblet" }[c] ?? "Ukjent";
}

function cards(v) {
  const s = v.state;
  const soc = s.soc?.value;
  const v12 = s.v12?.value;
  const v12Class = v12 == null ? "" : v12 < 12.2 ? "style=\"color:var(--bad)\"" : "";
  return `
  <div class="grid">
    <div class="card">
      <div class="label">Batteri</div>
      <div class="value">${soc == null ? "–" : `${fmtNum(soc)} %`}</div>
      <div class="bar"><i style="width:${Math.max(0, Math.min(100, soc ?? 0))}%"></i></div>
      <div class="when">${esc(ago(s.soc?.at))}</div>
    </div>
    <div class="card">
      <div class="label">Lading</div>
      <div class="value small">${esc(chargingText(s.charging?.value))}</div>
      <div class="when">${esc(ago(s.charging?.at))}</div>
    </div>
    <div class="card">
      <div class="label">12 V-batteri</div>
      <div class="value" ${v12Class}>${v12 == null ? "–" : `${fmtNum(v12, 1)} V`}</div>
      <div class="when">${esc(ago(s.v12?.at))}</div>
    </div>
    <div class="card">
      <div class="label">Klima</div>
      <div class="value small">${s.climate?.value === "on" ? "På" : s.climate?.value === "off" ? "Av" : "Ukjent"}</div>
      <div class="when">${esc(ago(s.climate?.at))}</div>
    </div>
  </div>`;
}

function sessionsHtml(v) {
  if (!v.sessions.length) return `<div class="list"><p class="empty">Ingen klimaøkter registrert ennå.</p></div>`;
  const src = { app: "fra appen", schedule: "tidsplan", car: "fra bilen" };
  return `<div class="list">${v.sessions.map((s) => `
    <div class="row">
      <div class="main">
        <div class="title">${clock(s.started_at)}–${s.running ? "nå" : clock(s.ended_at)} · ${s.duration_min} min</div>
        <div class="meta">${esc(dayLabel(s.started_at))} · ${esc(src[s.source] ?? s.source)}</div>
      </div>
      ${s.running ? `<span class="pill live">går nå</span>` : ""}
    </div>`).join("")}</div>`;
}

function scheduleHtml(v) {
  const rows = v.schedules.map((s) => `
    <div class="sched" data-id="${s.id}">
      <div class="sched-top">
        <input type="time" value="${esc(s.time)}" data-field="time" aria-label="Klokkeslett">
        <label class="switch" aria-label="Aktiv"><input type="checkbox" data-field="enabled" ${s.enabled ? "checked" : ""}><span></span></label>
      </div>
      <div class="days" role="group" aria-label="Dager">
        ${DAY_LABELS.map((l, i) => `<button type="button" data-day="${i + 1}" aria-pressed="${s.days.includes(i + 1)}" aria-label="${DAY_NAMES[i]}">${l}</button>`).join("")}
      </div>
      <div class="sched-foot">
        <span>Sendes ${s.lead_min} min før</span>
        <button class="btn link danger" data-del="${s.id}">Slett</button>
      </div>
    </div>`).join("");
  const next = v.next
    ? `Neste: ${esc(dayLabel(v.next.targetAt))} kl. ${clock(v.next.targetAt)} (sendes ${clock(v.next.triggerAt)})`
    : "Ingen kommende oppvarming.";
  const runs = (v.runs || []).map((r) => {
    const pill = r.status === "ok" ? `<span class="pill ok">OK</span>` : r.status === "failed" ? `<span class="pill bad">Feilet</span>` : `<span class="pill">Venter</span>`;
    return `<div class="row"><div class="main"><div class="title">${esc(dayLabel(r.target_at))} kl. ${clock(r.target_at)}</div>${r.status === "failed" && r.detail ? `<div class="meta">${esc(r.detail)}</div>` : ""}</div>${pill}</div>`;
  }).join("");
  return `
    <div class="list">${rows || `<p class="empty">Ingen tidsplan.</p>`}</div>
    <p class="note">${next}. Tider er norsk tid (sommertid håndteres automatisk).</p>
    <div class="actions"><button class="btn" id="add-sched">+ Legg til tidspunkt</button></div>
    ${runs ? `<h2>Siste planlagte</h2><div class="list">${runs}</div>` : ""}`;
}

function pushHtml() {
  const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  if (!supported) {
    return `<p class="note">${standalone ? "Varsler støttes ikke på denne enheten." : "For varsler på iPhone: trykk Del → «Legg til på Hjem-skjerm», og åpne appen derfra."}</p>`;
  }
  const perm = Notification.permission;
  return `<div class="actions">
      ${perm === "granted" ? `<button class="btn" id="push-test">Send testvarsel</button>` : `<button class="btn" id="push-on">Slå på varsler</button>`}
    </div>
    <p class="note">${perm === "denied" ? "Varsler er blokkert i innstillingene." : "Du får varsel hvis planlagt oppvarming feiler."}</p>`;
}

function headerHtml(v) {
  const dev = v.state.device;
  const devText = dev?.value ? "tilkoblet" : dev ? `sover · sett ${ago(dev.at)}` : "aldri sett";
  return `
    <header>
      <h1>Leaf</h1>
      <span class="device"><span class="dot ${dev?.value ? "on" : ""}"></span>${esc(devText)}</span>
    </header>
    <nav class="tabs" aria-label="Sider">
      <a href="#" ${page === "main" ? 'aria-current="page"' : ""}>Varme</a>
      <a href="#batteri" ${page === "battery" ? 'aria-current="page"' : ""}>Batterihelse</a>
    </nav>
    ${v.adapter === "demo" ? `<p class="banner">Demomodus: testdata, ingen bil tilkoblet.</p>` : ""}`;
}

function render() {
  const v = view;
  if (!v) return;
  if (page === "battery") return renderBattery();
  $app.innerHTML = `
    ${headerHtml(v)}
    ${failureBanner(v)}
    <section class="hero">${heroHtml(v)}</section>
    ${cards(v)}
    <h2>Klimaøkter</h2>
    ${sessionsHtml(v)}
    <h2>Tidsplan</h2>
    ${scheduleHtml(v)}
    <h2>Varsler</h2>
    ${pushHtml()}
    <footer><button class="btn link" id="logout">Logg ut</button></footer>`;
}

// ------------------------------------------------------------ batterihelse

const nf = (n, d) => (n == null ? "–" : fmtNum(n, d));
const dateShort = (ms) => new Intl.DateTimeFormat("nb-NO", { timeZone: TZ, day: "numeric", month: "short", year: "2-digit" }).format(ms);

function renderBattery() {
  const b = battery;
  if (!b) { $app.innerHTML = `${headerHtml(view)}<p class="loading" style="margin-top:20vh">Laster …</p>`; return; }
  const L = b.latest;
  const measured = b.lastMeasured
    ? `Sist målt ${ago(b.lastMeasured)}. Måles bare når bilen er våken (lader, kjører eller har klima på), høyst én gang i timen.`
    : "Ingen målinger ennå. Bilen må være våken (lading, kjøring eller klima) for at WiCAN skal lese batteriet.";
  if (!L) {
    $app.innerHTML = `${headerHtml(view)}<h2>Batterihelse</h2><div class="panel"><p class="viz-empty">${esc(measured)}</p></div>`;
    return;
  }
  const H = b.history;
  $app.innerHTML = `
    ${headerHtml(view)}
    <p class="note" style="margin-top:14px">${esc(measured)}</p>
    <div class="grid">
      <div class="card"><div class="label">SOH</div><div class="value">${nf(L.soh, 0)} %</div><div class="sub">bilens egen beregning</div></div>
      <div class="card"><div class="label">Hx</div><div class="value">${nf(L.hx, 1)} %</div><div class="sub">som i LeafSpy</div></div>
      <div class="card"><div class="label">Kapasitet</div><div class="value">${nf(L.ah, 1)} Ah</div><div class="sub">${L.ah_pct != null ? `${nf(L.ah_pct, 0)} % av ny (${b.newCarAh} Ah)` : ""}</div></div>
      <div class="card"><div class="label">Celleavvik</div><div class="value">${L.spread} mV</div><div class="sub">maks − min</div></div>
    </div>

    <h2>Celler</h2>
    <div class="panel">
      <div class="panel-head"><span class="title">96 celler, avvik fra snitt</span><span class="meta">${dateShort(L.at)} kl. ${clock(L.at)}</span></div>
      <div id="cells"></div>
      <div class="stats">
        <span>Laveste (#${L.min_cell})<strong>${nf(L.cell_min / 1000, 3)} V</strong></span>
        <span>Snitt<strong>${nf(L.cell_avg / 1000, 3)} V</strong></span>
        <span>Høyeste (#${L.max_cell})<strong>${nf(L.cell_max / 1000, 3)} V</strong></span>
        <span>Pakke<strong>${nf(L.pack_v, 1)} V</strong></span>
        <span>Batteri<strong>${nf(L.soc, 0)} %</strong></span>
        <span>Ved måling<strong>${clock(L.at)}</strong></span>
      </div>
    </div>

    <h2>Temperatur</h2>
    <div class="panel temps">${L.temps.length ? L.temps.map((t, i) => `<span>Sensor ${i + 1}: <strong>${nf(t, 0)} °C</strong></span>`).join("") : `<span class="viz-empty">Ingen temperaturer</span>`}</div>

    <h2>Utvikling</h2>
    <div class="seg" role="group" aria-label="Periode">
      ${[["90", "3 mnd"], ["365", "1 år"], ["all", "Alt"]].map(([v, l]) => `<button data-range="${v}" aria-pressed="${range === v}">${l}</button>`).join("")}
    </div>
    <div class="multiples">
      ${[["soh", "SOH", "%"], ["hx", "Hx", "%"], ["ah", "Kapasitet", "Ah"], ["spread", "Celleavvik", "mV"]].map(([k, l, u]) => `
        <div class="panel"><div class="panel-head"><span class="title">${l}</span><span class="meta">${u}</span></div><div data-chart="${k}"></div></div>`).join("")}
    </div>
    <div class="actions"><button class="btn link" id="toggle-table">${showTable ? "Skjul tabell" : "Vis som tabell"}</button></div>
    ${showTable ? `<div class="panel table-wrap"><table class="data">
      <thead><tr><th>Dato</th><th>SOH %</th><th>Hx %</th><th>Ah</th><th>Avvik mV</th><th>°C</th></tr></thead>
      <tbody>${[...H].reverse().map((r) => `<tr><td>${dateShort(r.at)}</td><td>${nf(r.soh, 0)}</td><td>${nf(r.hx, 1)}</td><td>${nf(r.ah, 1)}</td><td>${r.spread}</td><td>${nf(r.temp, 0)}</td></tr>`).join("")}</tbody>
    </table></div>` : ""}
    <footer><button class="btn link" id="logout">Logg ut</button></footer>`;

  cellChart(document.getElementById("cells"), L.cells, L.cell_avg);
  const opts = { soh: { decimals: 0, unit: "%", minSpan: 2, label: "SOH" }, hx: { decimals: 1, unit: "%", minSpan: 2, label: "Hx" }, ah: { decimals: 1, unit: "Ah", minSpan: 1, label: "Kapasitet" }, spread: { decimals: 0, unit: "mV", minSpan: 10, label: "Celleavvik" } };
  for (const host of document.querySelectorAll("[data-chart]")) {
    const k = host.dataset.chart;
    lineChart(host, H.map((r) => ({ at: r.at, value: r[k] })), opts[k]);
  }
}

// ------------------------------------------------------------ handlinger

async function refresh() {
  try {
    const [v, b] = await Promise.all([api("/api/state"), page === "battery" ? api(`/api/battery?days=${range}`) : null]);
    // Ikke tegn på nytt (og mist hover) når ingenting har endret seg.
    const sig = JSON.stringify([v.state, v.command, v.sessions, v.runs, v.schedules, b && b.lastMeasured, page]);
    view = v;
    if (b) battery = b;
    if (sig !== lastSig) { lastSig = sig; render(); }
  } catch (e) {
    if (e.message !== "Ikke innlogget") console.warn(e);
  }
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (document.hidden) return;
  const open = view?.command && OPEN.includes(view.command.status);
  pollTimer = setTimeout(refresh, open ? 4000 : 20000);
}
function stopPolling() { clearTimeout(pollTimer); }

async function climate(action) {
  if (busy) return;
  busy = true;
  try {
    await api("/api/climate", { method: "POST", body: JSON.stringify({ action }) });
  } catch (e) {
    alert(e.message);
  } finally {
    busy = false;
    refresh();
  }
}

function schedFromEl(el) {
  return {
    time: el.querySelector('[data-field="time"]').value,
    enabled: el.querySelector('[data-field="enabled"]').checked,
    days: [...el.querySelectorAll("[data-day]")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => +b.dataset.day),
  };
}
async function saveSched(el) {
  try {
    await api(`/api/schedules/${el.dataset.id}`, { method: "PUT", body: JSON.stringify(schedFromEl(el)) });
  } catch (e) { alert(e.message); }
  refresh();
}

async function enablePush() {
  const { key } = await api("/api/push/key");
  if (!key) return alert("Varsler er ikke satt opp på serveren (VAPID-nøkkel mangler).");
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return render();
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBuf(key) });
  await api("/api/push/subscribe", { method: "POST", body: JSON.stringify(sub.toJSON()) });
  render();
}

$app.addEventListener("click", async (ev) => {
  const t = ev.target.closest("button");
  if (!t) return;
  if (t.dataset.action) return climate(t.dataset.action);
  if (t.dataset.range) { range = t.dataset.range; battery = null; lastSig = ""; render(); return refresh(); }
  if (t.id === "toggle-table") { showTable = !showTable; return render(); }
  if (t.dataset.day) {
    t.setAttribute("aria-pressed", t.getAttribute("aria-pressed") === "true" ? "false" : "true");
    return saveSched(t.closest(".sched"));
  }
  if (t.dataset.del) {
    if (!confirm("Slette dette tidspunktet?")) return;
    await api(`/api/schedules/${t.dataset.del}`, { method: "DELETE" }).catch((e) => alert(e.message));
    return refresh();
  }
  if (t.id === "add-sched") {
    await api("/api/schedules", { method: "POST", body: JSON.stringify({ days: [1, 2, 3, 4, 5], time: "07:15", enabled: true }) }).catch((e) => alert(e.message));
    return refresh();
  }
  if (t.id === "push-on") return enablePush().catch((e) => alert(`Kunne ikke slå på varsler: ${e.message}`));
  if (t.id === "push-test") {
    const r = await api("/api/push/test", { method: "POST" }).catch((e) => alert(e.message));
    if (r && !r.sent) alert("Ingen varsler sendt. Er varsler slått på for denne enheten?");
    return;
  }
  if (t.id === "logout") {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    return showLogin();
  }
});

$app.addEventListener("change", (ev) => {
  const el = ev.target.closest(".sched");
  if (el && ev.target.dataset.field) saveSched(el);
});

window.addEventListener("hashchange", () => {
  page = location.hash === "#batteri" ? "battery" : "main";
  lastSig = "";
  render();
  refresh();
});
let resizeTimer;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => page === "battery" && render(), 150); });

document.addEventListener("visibilitychange", () => (document.hidden ? stopPolling() : refresh()));

async function start() {
  const me = await fetch("/api/auth/me").then((r) => r.json()).catch(() => ({ loggedIn: false }));
  if (!me.loggedIn) return showLogin();
  refresh();
}

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
start();
