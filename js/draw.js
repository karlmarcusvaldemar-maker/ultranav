// Ritverktyg: snabbmätning av avstånd, samt linjer, ytor (polygoner) och punkter som sparas
import { map, registerOverlay } from './map.js';
import { settings, distOut, distUnit, fmtDist } from './settings.js';
import { icon, ic } from './icons.js';
import * as lib from './library.js';
import { addFieldAt } from './fields.js';
import { distNM, bearing, norm360, fmtDeg, fmtLatLon, esc, store, toast, download, $, interp, modal } from './util.js';
import { isBeta } from './beta.js';

const R_M = 6371008.8;
// Ritningarna lagras i biblioteket (synkas med kontot); här hålls en arbetslista i minnet
export const drawings = [];
// färgen kan komma från en delad ritning: bara hex-färger släpps in i stilen
const safeColor = (c) => (typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : undefined);
const fromLib = (i) => ({ id: i.id, name: i.name, type: i.data.type, coords: i.data.coords, color: safeColor(i.data.color), share: i.share });
function reloadDrawings() { drawings.splice(0, drawings.length, ...lib.list('drawing').map(fromLib)); }
const saveOne = (f) => lib.put('drawing', { id: f.id, name: f.name, data: { type: f.type, coords: f.coords, color: f.color } });
const listeners = new Set();
export const onDrawings = (fn) => listeners.add(fn);
const emit = () => listeners.forEach((f) => f(drawings));

/** Åtgärder från app.js (rutt, direkt till, egen position) */
export const drawActions = { addWaypoint() {}, directTo() {}, setRoute() {}, ownPos: () => null, onModeChange() {},
  routeUndo() {}, routeSummary: () => '', toggleProfile() {}, profileOn: () => false };

const COLORS = { line: '#0a84ff', polygon: '#ff9f0a', point: '#30d158', measure: '#ff375f' };
const savedLayer = L.layerGroup();
const liveLayer = L.layerGroup();
let mode = null;        // null | 'measure' | 'line' | 'polygon' | 'point' | 'field'
let pts = [];           // [{lat, lon}] för pågående ritning
let savedOn = false;

// ---------- geometri ----------
export function lengthNM(c) { let d = 0; for (let i = 1; i < c.length; i++) d += distNM(c[i - 1], c[i]); return d; }
/** Area i m² på sfär (Chamberlain & Duquette) */
export function areaM2(c) {
  if (c.length < 3) return 0;
  let s = 0;
  for (let i = 0; i < c.length; i++) {
    const a = c[i], b = c[(i + 1) % c.length];
    s += (b.lon - a.lon) * Math.PI / 180 * (2 + Math.sin(a.lat * Math.PI / 180) + Math.sin(b.lat * Math.PI / 180));
  }
  return Math.abs(s * R_M * R_M / 2);
}
/** Längd i vald enhet, med den andra inom parentes (mätverktyget visar båda) */
const fmtLen = (nm) => {
  const n = `${nm < 10 ? nm.toFixed(2) : nm.toFixed(1)} NM`, km = nm * 1.852, k = `${km.toFixed(km < 10 ? 2 : 1)} km`;
  return settings.distUnit === 'km' ? `${k} (${n})` : `${n} (${k})`;
};
const segLen = (nm) => { const v = distOut(nm); return `${v < 10 ? v.toFixed(2) : v.toFixed(1)} ${distUnit()}`; };
function fmtArea(m2) {
  const km2 = m2 / 1e6;
  return km2 >= 1 ? `${km2.toFixed(km2 < 10 ? 2 : 1)} km² (${(km2 / 3.4299).toFixed(2)} NM²)` : `${Math.round(m2 / 1e4 * 10) / 10} ha (${Math.round(m2).toLocaleString('sv-SE')} m²)`;
}
const magBrg = (a, b) => fmtDeg(norm360(bearing(a, b) - settings.variation));
const ll = (p) => [p.lat, p.lon];

export function describe(f) {
  if (f.type === 'point') return fmtLatLon(f.coords[0].lat, f.coords[0].lon);
  if (f.type === 'polygon') return `Yta ${fmtArea(areaM2(f.coords))} · omkrets ${fmtLen(lengthNM([...f.coords, f.coords[0]]))}`;
  return `Längd ${fmtLen(lengthNM(f.coords))}`;
}

// ---------- init ----------
export function initDraw() {
  reloadDrawings();
  lib.onLibrary((kind, source) => { if (kind === 'drawing' && source !== 'local') { reloadDrawings(); if (savedOn) drawSaved(); emit(); } });
  liveLayer.addTo(map);
  registerOverlay('drawings', 'Mina ritningar', '', (v) => { savedOn = v; if (v) { savedLayer.addTo(map); drawSaved(); } else map.removeLayer(savedLayer); });
  buildToolbar();
  initFreehand();
}

// Ritverktyget är ett verktygsfält som kan vara öppet utan valt verktyg.
// Läget 'route' låter kartklick gå till ruttplaneringen (app.js) i stället för till ritningen.
let barOpen = false;
export const drawActive = () => mode !== null && mode !== 'route';
export const drawBarOpen = () => barOpen;
export function openDrawBar(m = null) { barOpen = true; setMode(m); }
export function closeDrawBar() {
  if (pts.length > 1 && mode !== 'measure' && mode !== 'route' && !confirm('Stänga utan att spara?')) return;
  pts = []; barOpen = false; setMode(null, true);
}
export function setMode(m, force = false) {
  if (!force && m && m === mode) return; // samma verktyg igen: behåll punkterna
  if (!force && mode && pts.length && mode !== 'measure' && mode !== m && !confirm('Avbryta pågående ritning?')) return;
  mode = m; pts = [];
  if (m && m !== 'route') map.doubleClickZoom.disable(); else map.doubleClickZoom.enable();
  // Yta ritas på fri hand: kartan flyttas inte med ett finger (nyp med två för att zooma/flytta)
  if (m === 'polygon') map.dragging.disable(); else map.dragging.enable();
  $('#drawBar').classList.toggle('hidden', !barOpen);
  syncBar();
  drawLive();
  drawActions.onModeChange(m);
}
export function syncBar() {
  const bar = $('#drawBar');
  if (!bar) return;
  bar.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  const edit = mode !== null;
  for (const id of ['#dOwn', '#dUndo', '#dDone']) $(id)?.classList.toggle('hidden', !edit);
  $('#dSep2')?.classList.toggle('hidden', !edit);
}

/** Tryck på kartan när ritverktyget är aktivt */
export function drawTap(latlng) {
  const p = { lat: latlng.lat, lon: latlng.lng ?? latlng.lon };
  if (mode === 'point') { savePoint(p); return; }
  if (mode === 'field') { addFieldAt(p, () => setMode(null, true)); return; }
  if (mode === 'polygon') return; // ytor ritas på fri hand (initFreehand)
  pts.push(p); drawLive();
}

// ---------- frihandsritning av ytor ----------
// Ett finger (eller musen) ritar ytans kant; när man släpper stängs ytan och förenklas till färre hörn.
// Två fingrar avbryter strecket (så att man kan nypa för att zooma). Rita igen för att börja om.
function initFreehand() {
  const el = map.getContainer();
  let stroke = null, saved = null;
  const blocked = (t) => t.closest?.('.leaflet-control, #drawBar, .leaflet-popup');
  const toLL = (q) => { const l = map.containerPointToLatLng(q); return { lat: l.lat, lon: l.lng }; };
  const start = (p) => { saved = pts; stroke = [p]; };
  const move = (p) => {
    if (p.distanceTo(stroke[stroke.length - 1]) < 4) return;
    stroke.push(p); pts = stroke.map(toLL); drawLive(true);
  };
  const finish = () => {
    const s = stroke; stroke = null;
    if (s.length < 6) { pts = saved || []; drawLive(); return; } // för kort: inget streck
    const line = simplify(s, 3);
    // Beta (admin): ett öppet streck tvärs över en sparad yta kan dela den i två
    if (isBeta() && savedOn && line[0].distanceTo(line[line.length - 1]) > 40) {
      for (const f of drawings) {
        if (f.type !== 'polygon') continue;
        const parts = splitRing(f.coords.map((c) => map.latLngToContainerPoint(ll(c))), line);
        if (!parts) continue;
        pts = line.map(toLL); drawLive(true);
        askSplit(f, parts.map((r) => r.map(toLL)), () => { pts = saved || []; drawLive(); }, () => { pts = line.map(toLL); drawLive(); });
        return;
      }
    }
    pts = line.map(toLL); drawLive();
  };
  const cancel = () => { if (stroke) { stroke = null; pts = saved || []; drawLive(); } };
  // fingrar (iPad/telefon): touch-händelser
  el.addEventListener('touchstart', (e) => {
    if (mode !== 'polygon' || blocked(e.target)) return;
    if (e.touches.length > 1) { cancel(); return; } // två fingrar: nyp för att zooma
    start(map.mouseEventToContainerPoint(e.touches[0])); e.preventDefault(); e.stopPropagation();
  }, { capture: true, passive: false });
  el.addEventListener('touchmove', (e) => {
    if (!stroke || mode !== 'polygon') return;
    if (e.touches.length > 1) { cancel(); return; }
    move(map.mouseEventToContainerPoint(e.touches[0])); e.preventDefault(); e.stopPropagation();
  }, { capture: true, passive: false });
  el.addEventListener('touchend', (e) => { if (stroke && !e.touches.length) { finish(); e.preventDefault(); e.stopPropagation(); } }, { capture: true, passive: false });
  el.addEventListener('touchcancel', cancel, true);
  // mus och penna: pekarhändelser (fingrar hanteras ovan)
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch' || mode !== 'polygon' || blocked(e.target)) return;
    start(map.mouseEventToContainerPoint(e));
    try { el.setPointerCapture(e.pointerId); } catch { /* ignoreras */ }
    e.preventDefault(); e.stopPropagation();
  }, true);
  el.addEventListener('pointermove', (e) => { if (stroke && e.pointerType !== 'touch' && mode === 'polygon') { move(map.mouseEventToContainerPoint(e)); e.preventDefault(); e.stopPropagation(); } }, true);
  el.addEventListener('pointerup', (e) => { if (stroke && e.pointerType !== 'touch') { finish(); e.preventDefault(); e.stopPropagation(); } }, true);
  el.addEventListener('pointercancel', (e) => { if (e.pointerType !== 'touch') cancel(); }, true);
}
/** Fråga om ytan ska delas längs strecket. done: efter delning, keep: rita i stället en ny yta av strecket. */
function askSplit(f, parts, done, keep) {
  const areas = parts.map((r) => fmtArea(areaM2(r)));
  modal(`<h3>Dela ytan?</h3><p>Strecket går tvärs över <b>${esc(f.name)}</b>. Vill du dela den i två ytor (${areas.join(' och ')})?</p>
    <div class="btnrow"><button class="btn primary" id="splitYes">Dela ytan</button><button class="btn" id="splitNo">Nej, rita en ny yta</button></div>`);
  $('#splitYes').onclick = () => {
    $('#modal').classList.add('hidden');
    const i = drawings.findIndex((x) => x.id === f.id);
    if (i >= 0) { lib.remove('drawing', f.id); drawings.splice(i, 1); }
    parts.forEach((coords, k) => {
      const n = { id: lib.newId(), type: 'polygon', name: `${f.name} (${k + 1})`, coords, color: f.color };
      drawings.push(n); saveOne(n);
    });
    drawSaved(); emit(); done();
    toast(`${f.name} är delad i två ytor`);
  };
  $('#splitNo').onclick = () => { $('#modal').classList.add('hidden'); keep(); };
}

/** Dela en ring (punkter i skärmkoordinater) längs en linje som skär kanten minst två gånger.
 *  Den första biten av linjen som går in i och ut ur ytan blir snittet. Returnerar två ringar eller null. */
function splitRing(ring, line) {
  const n = ring.length;
  if (n < 3) return null;
  const hits = []; // { li (linjens segment), t (läge på segmentet), e (kantens index), u (läge på kanten), p }
  for (let li = 0; li < line.length - 1; li++) {
    const a = line[li], b = line[li + 1], segHits = [];
    for (let e = 0; e < n; e++) {
      const c = ring[e], d = ring[(e + 1) % n];
      const r = { x: b.x - a.x, y: b.y - a.y }, s = { x: d.x - c.x, y: d.y - c.y };
      const den = r.x * s.y - r.y * s.x;
      if (Math.abs(den) < 1e-9) continue;
      const t = ((c.x - a.x) * s.y - (c.y - a.y) * s.x) / den, u = ((c.x - a.x) * r.y - (c.y - a.y) * r.x) / den;
      if (t >= 0 && t <= 1 && u >= 0 && u < 1) segHits.push({ li, t, e, u, p: L.point(a.x + r.x * t, a.y + r.y * t) });
    }
    segHits.sort((x, y) => x.t - y.t);
    hits.push(...segHits);
    if (hits.length >= 2) break;
  }
  if (hits.length < 2) return null;
  const [h1, h2] = hits;
  const inner = line.slice(h1.li + 1, h2.li + 1); // linjens punkter mellan de två skärningarna
  const cut = [h1.p, ...inner, h2.p];
  const walk = (from, fromU, to, toU) => { // ringens hörn framåt från kant 'from' till kant 'to'
    const out = [];
    if (from === to && fromU < toU) return out; // samma kant och redan framme
    let k = (from + 1) % n;
    out.push(ring[k]);
    while (k !== to) { k = (k + 1) % n; out.push(ring[k]); }
    return out;
  };
  const A = [...cut, ...walk(h2.e, h2.u, h1.e, h1.u)];
  const B = [...[...cut].reverse(), ...walk(h1.e, h1.u, h2.e, h2.u)];
  return A.length >= 3 && B.length >= 3 ? [A, B] : null;
}

/** Ramer–Douglas–Peucker: färre punkter med samma form (tol i pixlar) */
function simplify(p, tol) {
  if (p.length < 3) return p;
  const keep = new Array(p.length).fill(false); keep[0] = keep[p.length - 1] = true;
  const stack = [[0, p.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop(); let idx = -1, md = tol;
    for (let i = a + 1; i < b; i++) {
      const A = p[a], B = p[b], P = p[i], dx = B.x - A.x, dy = B.y - A.y, len = Math.hypot(dx, dy);
      // sluten form (start ≈ slut): avstånd till punkten i stället för till linjen
      const d = len < 1 ? Math.hypot(P.x - A.x, P.y - A.y) : Math.abs(dy * P.x - dx * P.y + B.x * A.y - B.y * A.x) / len;
      if (d > md) { md = d; idx = i; }
    }
    if (idx > 0) { keep[idx] = true; stack.push([a, idx], [idx, b]); }
  }
  return p.filter((_, i) => keep[i]);
}

// ---------- verktygsfält ----------
function buildToolbar() {
  const bar = document.createElement('div');
  bar.id = 'drawBar'; bar.className = 'hidden';
  bar.innerHTML = `<div class="dbtns">
      <button data-mode="measure">${icon('measure')}<small>Mät</small></button><button data-mode="line">${icon('polyline')}<small>Linje</small></button>
      <button data-mode="polygon">${icon('polygon')}<small>Yta</small></button><button data-mode="point">${icon('pin')}<small>Punkt</small></button>
      <button data-mode="field">${icon('runway')}<small>Fält</small></button>
      <span class="sep" id="dSep2"></span>
      <button id="dOwn" title="Börja från min position">${icon('crosshair')}<small>Min pos</small></button>
      <button id="dUndo">${icon('undo')}<small>Ångra</small></button><button id="dDone" class="primary">${icon('check')}<small>Spara</small></button>
      <button id="dClose">${icon('close')}<small>Stäng</small></button></div>
    <div id="drawReadout"></div>`;
  $('#mapwrap').appendChild(bar);
  bar.querySelectorAll('[data-mode]').forEach((b) => b.onclick = () => setMode(b.dataset.mode));
  $('#dUndo').onclick = () => { if (mode === 'route') { drawActions.routeUndo(); readout(); return; } if (mode === 'polygon') pts = []; else pts.pop(); drawLive(); };
  $('#dOwn').onclick = () => {
    const o = drawActions.ownPos();
    if (!o) { toast('Ingen GPS-position — starta GPS först'); return; }
    if (mode === 'route') { drawActions.addWaypoint({ lat: o.lat, lon: o.lon, name: 'Min pos' }); readout(); return; }
    if (mode === 'point') { savePoint({ lat: o.lat, lon: o.lon }); return; }
    if (mode === 'field') { addFieldAt({ lat: o.lat, lon: o.lon }, () => setMode(null, true)); return; }
    pts.unshift({ lat: o.lat, lon: o.lon }); drawLive();
  };
  $('#dDone').onclick = finish;
  $('#dClose').onclick = closeDrawBar;
  L.DomEvent.disableClickPropagation(bar);
}

// ---------- pågående ritning ----------
const vIcon = (i) => L.divIcon({ className: '', iconSize: [22, 22], iconAnchor: [11, 11], html: `<div class="dvert">${i + 1}</div>` });
function drawLive(drawing = false) {
  liveLayer.clearLayers();
  const col = COLORS[mode] || '#ff375f';
  if (pts.length > 1) {
    const path = mode === 'polygon' ? [...pts, pts[0]] : pts;
    if (mode === 'polygon' && drawing) L.polyline(pts.map(ll), { pane: 'route', color: col, weight: 3, interactive: false }).addTo(liveLayer); // pågående streck
    else if (mode === 'polygon' && pts.length > 2) L.polygon(pts.map(ll), { pane: 'route', color: col, weight: 3, fillOpacity: 0.15, interactive: false }).addTo(liveLayer);
    else L.polyline(path.map(ll), { pane: 'route', color: col, weight: 4, dashArray: mode === 'measure' ? '8 6' : null, interactive: false }).addTo(liveLayer);
    // sträcketiketter
    for (let i = 1; i < path.length && mode !== 'polygon'; i++) { // frihandsytor: inga sträcketiketter
      const a = path[i - 1], b = path[i];
      const px = map.latLngToContainerPoint(ll(a)).distanceTo(map.latLngToContainerPoint(ll(b)));
      if (px < 90) continue;
      const m = interp(a, b, 0.5), d = distNM(a, b);
      L.tooltip({ permanent: true, direction: 'center', className: 'draw-seg', interactive: false })
        .setLatLng(ll(m)).setContent(`${segLen(d)} · ${magBrg(a, b)}°M`).addTo(liveLayer);
    }
  }
  if (mode !== 'polygon') pts.forEach((p, i) => { // frihandsytor har inga numrerade hörn
    const mk = L.marker(ll(p), { icon: vIcon(i), draggable: true, pane: 'routeIcons', bubblingMouseEvents: false }).addTo(liveLayer);
    mk.on('drag', () => { const q = mk.getLatLng(); p.lat = q.lat; p.lon = q.lng; readout(); });
    mk.on('dragend', drawLive);
    mk.on('click', () => { if (mode === 'polygon' && i === 0 && pts.length > 2) finish(); });
  });
  readout();
}

export function readout() {
  const el = $('#drawReadout');
  if (!el) return;
  if (!mode) { el.innerHTML = '<span class="muted">Välj ett verktyg ovan.</span>'; return; }
  if (mode === 'route') { el.innerHTML = drawActions.routeSummary() || '<span class="muted">Tryck på kartan för att lägga till brytpunkter. Tryck nära ett fält för att fästa vid det.</span>'; return; }
  const hint = { measure: 'Tryck på kartan för att mäta. Dra punkterna för att justera.', line: 'Tryck för att lägga till punkter i linjen.',
    polygon: 'Rita ytans kant med fingret. Släpp så stängs ytan. Rita igen för att börja om, och tryck Spara när du är nöjd.', point: 'Tryck på kartan för att placera en punkt.',
    field: 'Tryck på kartan där fältet ligger. Fältet delas med alla Ultranav-piloter.' }[mode] || '';
  if (pts.length < 2) { el.innerHTML = `<span class="muted">${hint}</span>`; return; }
  const total = lengthNM(pts);
  const last = distNM(pts[pts.length - 2], pts[pts.length - 1]);
  let h = mode === 'polygon'
    ? `<b>Yta ${pts.length > 2 ? fmtArea(areaM2(pts)) : '—'}</b> · omkrets ${fmtLen(lengthNM([...pts, pts[0]]))}`
    : `<b>${fmtLen(total)}</b> · senaste ${segLen(last)} ${magBrg(pts[pts.length - 2], pts[pts.length - 1])}°M`;
  if (mode !== 'polygon' && settings.tas) h += ` · ${fmtTime(total / settings.tas)} vid TAS`;
  el.innerHTML = h;
}
const fmtTime = (h) => { const m = Math.round(h * 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };

function finish() {
  if (mode === 'route') { toast('Rutten är sparad'); setMode(null); return; }
  if (mode === 'point' || mode === 'field') { setMode(null); return; }
  const min = mode === 'polygon' ? 3 : 2;
  if (pts.length < min) { toast(mode === 'polygon' ? 'Rita ytans kant med fingret först' : 'Lägg till minst två punkter'); return; }
  const type = mode === 'measure' ? 'line' : mode;
  const n = drawings.filter((f) => f.type === type).length + 1;
  const name = prompt('Namn:', `${type === 'polygon' ? 'Yta' : 'Linje'} ${n}`);
  if (name === null) return;
  addDrawing({ type, name: name || `${type} ${n}`, coords: pts.map((p) => ({ lat: p.lat, lon: p.lon })) });
  setMode(null, true);
}
function savePoint(p) {
  const n = drawings.filter((f) => f.type === 'point').length + 1;
  const name = prompt('Namn på punkten:', `P${n}`);
  if (name === null) return;
  addDrawing({ type: 'point', name: name || `P${n}`, coords: [p] });
}
function addDrawing(f) {
  f.id = lib.newId();
  drawings.push(f); saveOne(f);
  if (!savedOn) { savedOn = true; savedLayer.addTo(map); }
  drawSaved(); emit();
  toast(`Sparat: ${f.name}`);
}

// ---------- sparade ritningar ----------
export function drawSaved() {
  savedLayer.clearLayers();
  for (const f of drawings) {
    const col = f.color || COLORS[f.type];
    let lyr;
    if (f.type === 'point') {
      lyr = L.marker(ll(f.coords[0]), { pane: 'routeIcons', bubblingMouseEvents: false,
        icon: L.divIcon({ className: '', iconSize: [26, 26], iconAnchor: [13, 26], html: `<div class="dpin" style="background:${col}"></div>` }) });
      lyr.bindTooltip(esc(f.name), { permanent: true, direction: 'right', offset: [8, -14], className: 'draw-label' });
    } else {
      lyr = f.type === 'polygon'
        ? L.polygon(f.coords.map(ll), { pane: 'route', color: col, weight: 3, fillOpacity: 0.12, bubblingMouseEvents: false })
        : L.polyline(f.coords.map(ll), { pane: 'route', color: col, weight: 4, bubblingMouseEvents: false });
      lyr.bindTooltip(`${esc(f.name)} · ${f.type === 'polygon' ? fmtArea(areaM2(f.coords)) : fmtDist(lengthNM(f.coords))}`,
        { permanent: true, direction: 'center', className: 'draw-label', sticky: false });
    }
    lyr.on('click', (e) => {
      // Pågår en ritning fästs trycket som en punkt; annars öppnas ritningens meny (ta bort, byt namn, dela)
      // även när ett verktyg är valt — förut skapade ett tryck på en sparad punkt en ny punkt i stället
      if (mode === 'route' || (mode && mode !== 'point' && pts.length)) { drawTap(e.latlng); return; }
      L.popup({ maxWidth: 340 }).setLatLng(e.latlng).setContent(popupHtml(f)).openOn(map);
    });
    lyr.addTo(savedLayer);
  }
}

function popupHtml(f) {
  const id = f.id;
  const own = drawActions.ownPos();
  const c = f.type === 'point' ? f.coords[0] : null;
  const rel = c && own ? `<div><b>${fmtDist(distNM(own, c))}</b> · ${magBrg(own, c)}°M från dig</div>` : '';
  return `<h4>${esc(f.name)}</h4><div>${describe(f)}</div>${rel}
    <div class="pbtns">${f.type === 'point' ? `<button onclick="window.ulnavDraw.dto('${id}')">${ic('arrowRight')}Direkt till</button><button class="sec" onclick="window.ulnavDraw.addWp('${id}')">${ic('plus')}Rutt</button>` : ''}
    ${f.type === 'line' ? `<button onclick="window.ulnavDraw.asRoute('${id}')">${ic('route')}Använd som rutt</button>` : ''}
    <button class="sec" onclick="window.ulnavDraw.share('${id}')">${ic('share')}Dela</button><button class="sec" onclick="window.ulnavDraw.rename('${id}')">${ic('edit')}Byt namn</button><button class="sec" onclick="window.ulnavDraw.del('${id}')">${ic('trash')}Ta bort</button></div>`;
}

const byId = (id) => drawings.find((f) => f.id === id);
window.ulnavDraw = {
  dto(id) { const f = byId(id); map.closePopup(); drawActions.directTo({ ...f.coords[0], name: f.name }); },
  addWp(id) { const f = byId(id); map.closePopup(); drawActions.addWaypoint({ ...f.coords[0], name: f.name }); toast('+ ' + f.name); },
  asRoute(id) {
    const f = byId(id); map.closePopup();
    if (!confirm(`Ersätta aktuell rutt med "${f.name}"?`)) return;
    drawActions.setRoute({ name: f.name, wps: f.coords.map((p, i) => ({ lat: p.lat, lon: p.lon, name: i === 0 ? 'Start' : i === f.coords.length - 1 ? 'Mål' : `WP${i + 1}`, alt: settings.cruiseAlt })) });
  },
  rename(id) { const f = byId(id); const n = prompt('Nytt namn:', f.name); if (!n) return; f.name = n; saveOne(f); drawSaved(); emit(); map.closePopup(); },
  del(id) { const i = drawings.findIndex((f) => f.id === id); if (i < 0 || !confirm(`Ta bort "${drawings[i].name}"?`)) return; lib.remove('drawing', id); drawings.splice(i, 1); drawSaved(); emit(); map.closePopup(); },
  share(id) { map.closePopup(); window.ulnav.share('drawing', id); },
  zoom(id) {
    const f = byId(id);
    if (f.type === 'point') map.setView(ll(f.coords[0]), Math.max(map.getZoom(), 12));
    else map.fitBounds(f.coords.map(ll), { padding: [60, 100] });
    if (!savedOn) { savedOn = true; savedLayer.addTo(map); drawSaved(); }
  },
};

// ---------- flik ----------
export function renderDrawTab(el) {
  el.innerHTML = `<h3>Verktyg</h3>
    <div class="btnrow"><button class="btn" data-m="measure">${ic('measure')}Mät avstånd</button><button class="btn" data-m="line">${ic('polyline')}Linje</button>
    <button class="btn" data-m="polygon">${ic('polygon')}Yta</button><button class="btn" data-m="point">${ic('pin')}Punkt</button>
    <button class="btn" data-m="field">${ic('runway')}Lägg till fält</button></div>
    
    <h3>Sparade (${drawings.length})</h3>
    ${drawings.length ? `<ul class="aplist">${drawings.map((f) => `<li><div class="info"><b class="popinfo">${ic({ point: 'pin', line: 'polyline', polygon: 'polygon' }[f.type], 16)} ${esc(f.name)}</b><span>${describe(f)}</span></div>
      <button class="btn small" onclick="window.ulnavDraw.zoom('${f.id}')">${ic('search')}Visa</button><button class="btn small icon" onclick="window.ulnavDraw.share('${f.id}')" aria-label="Dela">${ic('share')}</button><button class="btn small danger" onclick="window.ulnavDraw.del('${f.id}')" aria-label="Ta bort">${ic('trash')}</button></li>`).join('')}</ul>`
      : `<div class="empty">${ic('ruler', 34)}<b>Inget sparat ännu</b><span>Mät en sträcka eller rita en linje, yta eller punkt — de sparas här.</span></div>`}
    <div class="btnrow"><button class="btn" id="dExp">${ic('download')}Exportera GeoJSON</button>
    <label class="btn">${ic('upload')}Importera GeoJSON<input type="file" id="dImp" accept=".geojson,.json,application/geo+json,application/json" hidden></label></div>`;
  el.querySelectorAll('[data-m]').forEach((b) => b.onclick = () => { drawActions.closeSide?.(); openDrawBar(b.dataset.m); });
  $('#dExp', el).onclick = () => { if (!drawings.length) return toast('Inget att exportera'); download('ritningar.geojson', JSON.stringify(toGeoJSON(), null, 1), 'application/geo+json'); };
  $('#dImp', el).onchange = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    try { const n = importGeoJSON(JSON.parse(await file.text())); toast(`${n} objekt importerade`); }
    catch (err) { toast('Kunde inte läsa filen: ' + err.message); }
  };
}

export function toGeoJSON() {
  return { type: 'FeatureCollection', features: drawings.map((f) => ({
    type: 'Feature', properties: { name: f.name, kind: f.type },
    geometry: f.type === 'point' ? { type: 'Point', coordinates: [f.coords[0].lon, f.coords[0].lat] }
      : f.type === 'line' ? { type: 'LineString', coordinates: f.coords.map((p) => [p.lon, p.lat]) }
      : { type: 'Polygon', coordinates: [[...f.coords, f.coords[0]].map((p) => [p.lon, p.lat])] },
  })) };
}
function importGeoJSON(gj) {
  const feats = gj.type === 'FeatureCollection' ? gj.features : gj.type === 'Feature' ? [gj] : [{ type: 'Feature', properties: {}, geometry: gj }];
  let n = 0;
  for (const ft of feats) {
    const g = ft.geometry, name = ft.properties?.name || ft.properties?.namn || `Import ${++n}`;
    const P = ([lon, lat]) => ({ lat, lon });
    const add = (type, coords) => { const f = { id: lib.newId(), type, name, coords }; drawings.push(f); saveOne(f); n++; };
    if (!g) continue;
    if (g.type === 'Point') add('point', [P(g.coordinates)]);
    else if (g.type === 'LineString') add('line', g.coordinates.map(P));
    else if (g.type === 'Polygon') add('polygon', g.coordinates[0].slice(0, -1).map(P));
    else if (g.type === 'MultiPoint') g.coordinates.forEach((c) => add('point', [P(c)]));
    else if (g.type === 'MultiLineString') g.coordinates.forEach((c) => add('line', c.map(P)));
    else if (g.type === 'MultiPolygon') g.coordinates.forEach((c) => add('polygon', c[0].slice(0, -1).map(P)));
  }
  if (!savedOn) { savedOn = true; savedLayer.addTo(map); } drawSaved(); emit();
  return n;
}
