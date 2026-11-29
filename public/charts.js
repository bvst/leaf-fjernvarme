// Små SVG-grafer uten avhengigheter: linjegraf med kryss-hår og tooltip, og cellediagram (avvik fra snitt).
// Én serie per graf (ulike skalaer får hver sin graf – aldri to y-akser).

const NS = "http://www.w3.org/2000/svg";
const TZ = "Europe/Oslo";
const el = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
};
const nf = (d) => new Intl.NumberFormat("nb-NO", { minimumFractionDigits: d, maximumFractionDigits: d });
const dateFmt = new Intl.DateTimeFormat("nb-NO", { timeZone: TZ, day: "numeric", month: "short", year: "numeric" });
const shortDate = new Intl.DateTimeFormat("nb-NO", { timeZone: TZ, month: "short", year: "2-digit" });

function tooltip(host) {
  let tip = host.querySelector(".viz-tip");
  if (!tip) {
    tip = document.createElement("div");
    tip.className = "viz-tip";
    tip.hidden = true;
    host.appendChild(tip);
  }
  return tip;
}

function placeTip(host, tip, x, y) {
  tip.hidden = false;
  const w = tip.offsetWidth;
  const hw = host.clientWidth;
  tip.style.left = `${Math.min(Math.max(x - w / 2, 0), hw - w)}px`;
  tip.style.top = `${Math.max(y - tip.offsetHeight - 10, 0)}px`;
}

function niceDomain(min, max, minSpan) {
  if (max - min < minSpan) { const mid = (min + max) / 2; min = mid - minSpan / 2; max = mid + minSpan / 2; }
  const pad = (max - min) * 0.12;
  return [min - pad, max + pad];
}

/**
 * Linjegraf for én serie over tid.
 * points: [{at, value}] sortert på tid. opts: {unit, decimals, minSpan, label}
 */
export function lineChart(host, points, opts) {
  host.classList.add("viz");
  host.querySelector("svg")?.remove();
  const pts = points.filter((p) => p.value != null);
  if (pts.length < 2) {
    host.innerHTML = `<p class="viz-empty">For få målinger ennå.</p>`;
    return;
  }
  const W = host.clientWidth || 340, H = 140;
  const m = { t: 12, r: 52, b: 22, l: 8 };
  const x0 = pts[0].at, x1 = pts[pts.length - 1].at;
  const [y0, y1] = niceDomain(Math.min(...pts.map((p) => p.value)), Math.max(...pts.map((p) => p.value)), opts.minSpan ?? 1);
  const X = (t) => m.l + ((t - x0) / Math.max(x1 - x0, 1)) * (W - m.l - m.r);
  const Y = (v) => m.t + (1 - (v - y0) / (y1 - y0)) * (H - m.t - m.b);
  const fmt = (v) => `${nf(opts.decimals ?? 1).format(v)}${opts.unit ? ` ${opts.unit}` : ""}`;

  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img", "aria-label": `${opts.label}: fra ${fmt(pts[0].value)} til ${fmt(pts[pts.length - 1].value)}` });
  // Rutenett: tre hårlinjer med verdier til høyre
  for (const f of [0, 0.5, 1]) {
    const v = y0 + (y1 - y0) * (1 - f);
    const y = Y(v);
    el("line", { x1: m.l, x2: W - m.r, y1: y, y2: y, class: "viz-grid" }, svg);
    el("text", { x: W - m.r + 6, y: y + 4, class: "viz-axis" }, svg).textContent = nf(opts.decimals ?? 1).format(v);
  }
  // Datoer under
  for (const [t, anchor] of [[x0, "start"], [x1, "end"]]) {
    el("text", { x: X(t), y: H - 4, class: "viz-axis", "text-anchor": anchor }, svg).textContent = shortDate.format(t);
  }
  el("path", { d: pts.map((p, i) => `${i ? "L" : "M"}${X(p.at).toFixed(1)},${Y(p.value).toFixed(1)}`).join(""), class: "viz-line" }, svg);
  const last = pts[pts.length - 1];
  el("circle", { cx: X(last.at), cy: Y(last.value), r: 4, class: "viz-dot" }, svg);

  // Hover: kryss-hår + punkt + tooltip
  const cross = el("line", { y1: m.t, y2: H - m.b, class: "viz-cross", visibility: "hidden" }, svg);
  const dot = el("circle", { r: 4.5, class: "viz-dot", visibility: "hidden" }, svg);
  const hit = el("rect", { x: 0, y: 0, width: W, height: H, fill: "transparent", class: "viz-hit" }, svg);
  const tip = tooltip(host);
  const show = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * W;
    let best = pts[0];
    for (const p of pts) if (Math.abs(X(p.at) - px) < Math.abs(X(best.at) - px)) best = p;
    const cx = X(best.at), cy = Y(best.value);
    cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); cross.setAttribute("visibility", "visible");
    dot.setAttribute("cx", cx); dot.setAttribute("cy", cy); dot.setAttribute("visibility", "visible");
    tip.innerHTML = `<span class="viz-tip-k">${dateFmt.format(best.at)}</span><strong>${fmt(best.value)}</strong>`;
    placeTip(host, tip, (cx / W) * r.width, (cy / H) * r.height);
  };
  const hide = () => { cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); tip.hidden = true; };
  hit.addEventListener("pointermove", show);
  hit.addEventListener("pointerdown", show);
  hit.addEventListener("pointerleave", hide);
  host.prepend(svg);
}

/**
 * Cellespenninger som avvik fra snittet (mV). Nulllinjen er snittet, så søylene starter på en ekte baseline.
 * cells: [mV × 96]
 */
export function cellChart(host, cells, avg) {
  host.classList.add("viz");
  host.querySelector("svg")?.remove();
  const W = host.clientWidth || 340, H = 150;
  const m = { t: 16, r: 48, b: 20, l: 4 };
  const dev = cells.map((v) => v - avg);
  const lim = Math.max(5, Math.ceil(Math.max(...dev.map(Math.abs)) / 5) * 5);
  const slot = (W - m.l - m.r) / cells.length;
  const bw = Math.max(1.5, slot - 1.2);
  const Y = (d) => m.t + (1 - (d + lim) / (2 * lim)) * (H - m.t - m.b);
  const minI = dev.indexOf(Math.min(...dev));
  const maxI = dev.indexOf(Math.max(...dev));

  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img",
    "aria-label": `96 celler. Laveste celle ${minI + 1}: ${cells[minI]} mV, høyeste celle ${maxI + 1}: ${cells[maxI]} mV, snitt ${Math.round(avg)} mV` });
  for (const v of [lim, 0, -lim]) {
    el("line", { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: v === 0 ? "viz-base" : "viz-grid" }, svg);
    el("text", { x: W - m.r + 6, y: Y(v) + 4, class: "viz-axis" }, svg).textContent = v === 0 ? "snitt" : `${v > 0 ? "+" : "−"}${Math.abs(v)} mV`;
  }
  const bars = dev.map((d, i) => {
    const x = m.l + i * slot + (slot - bw) / 2;
    const y = Math.min(Y(d), Y(0));
    const h = Math.max(Math.abs(Y(d) - Y(0)), 1);
    return el("rect", { x, y, width: bw, height: h, rx: Math.min(1, bw / 2), class: i === minI || i === maxI ? "viz-bar viz-bar-x" : "viz-bar" }, svg);
  });
  // Direkte etiketter bare på laveste og høyeste celle, ved siden av søyleenden (aldri oppå aksen).
  const labelXs = [];
  for (const [i, below] of [[minI, true], [maxI, false]]) {
    const cx = m.l + i * slot + slot / 2;
    const right = cx < (W - m.r) / 2;
    const y = below ? Math.min(Y(dev[i]), H - m.b - 2) : Math.max(Y(dev[i]) + 9, m.t + 9);
    el("text", { x: cx + (right ? 4 : -4), y, class: "viz-label", "text-anchor": right ? "start" : "end" }, svg).textContent = `#${i + 1}`;
    labelXs.push(cx);
  }
  for (const [i, a] of [[0, "start"], [47, "middle"], [95, "end"]]) {
    el("text", { x: m.l + i * slot + slot / 2, y: H - 2, class: "viz-axis", "text-anchor": a }, svg).textContent = String(i + 1);
  }

  const hit = el("rect", { x: 0, y: 0, width: W, height: H, fill: "transparent", class: "viz-hit" }, svg);
  const tip = tooltip(host);
  let active = null;
  const show = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * W;
    const i = Math.min(cells.length - 1, Math.max(0, Math.floor((px - m.l) / slot)));
    active?.classList.remove("viz-bar-on");
    active = bars[i]; active.classList.add("viz-bar-on");
    const d = Math.round(dev[i]);
    tip.innerHTML = `<span class="viz-tip-k">Celle ${i + 1}</span><strong>${nf(3).format(cells[i] / 1000)} V</strong> <span class="viz-tip-k">${d >= 0 ? "+" : "−"}${Math.abs(d)} mV</span>`;
    placeTip(host, tip, ((m.l + i * slot + slot / 2) / W) * r.width, (Math.min(Y(dev[i]), Y(0)) / H) * r.height);
  };
  hit.addEventListener("pointermove", show);
  hit.addEventListener("pointerdown", show);
  hit.addEventListener("pointerleave", () => { active?.classList.remove("viz-bar-on"); tip.hidden = true; });
  host.prepend(svg);
}
