import * as db from './db.js';
import { buildGPX, shareGPX, fileName } from './gpx.js';

/* ============ KONFIGURÁCIA ============ */
// Mapa: Leaflet + dlaždice OpenStreetMap (bez tokenu a bez účtu).

const MAX_ACCURACY_M = 15;     // horšie body ignorujeme
const MIN_STEP_M = 3;          // minimálny posun pre uloženie bodu
const STILL_AFTER_MS = 6000;   // po koľkých ms státia sa zapne auto-pauza
const MOVING_SPEED_MS = 0.7;   // m/s, nad tým sa považuje za pohyb
const ACCEL_STD_MOVING = 0.12; // m/s², smerodajná odchýlka akcelerometra pri pohybe
const ROUTE_COLOR = '#ff7a1a';
const HISTORY_COLOR = '#3aa0ff';

/* ============ STAV ============ */
const $ = (id) => document.getElementById(id);
const S = {
  state: 'idle',            // idle | recording | paused
  auto: false,              // auto-pauza
  track: null,
  coords: [],
  dist: 0, movingMs: 0, ascent: 0,
  lastPt: null, altSm: null, altRef: null,
  nextKm: 1, speed: null, fixAt: 0, lastFix: null,
  tickAt: 0, stillSince: null, savedAt: 0,
  watchId: null, wake: null, pace: false,
  lastTrackId: null,
};
let map = null, routeOverlay = null, historyLine = null;
let userDot = null, userAcc = null, follow = true, baseLayers = null, activeLayers = [];
let livePins = [], historyPins = [];
let motionOk = false, compassOn = false, lastHeading = null;
let audioCtx = null, toastTimer = null;
const accBuf = [];

/* ============ POMOCNÉ FUNKCIE ============ */
const coord = (lat, lon) => [lat, lon];
const pad2 = (n) => String(n).padStart(2, '0');

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function fmtTime(ms) {
  const s = Math.floor(ms / 1000);
  return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor(s / 60) % 60)}:${pad2(s % 60)}`;
}

function fmtPace(kmh) {
  if (kmh == null || kmh < 0.5) return '–';
  const min = 60 / kmh;
  let m = Math.floor(min), s = Math.round((min - m) * 60);
  if (s === 60) { m += 1; s = 0; }
  return `${m}:${pad2(s)}`;
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

function ensureAudio() {
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { /* zvuk nie je k dispozícii */ }
}

function beep() {
  if (!audioCtx) return;
  const t0 = audioCtx.currentTime;
  [0, 0.22].forEach((delay, i) => {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.frequency.value = i ? 1175 : 880;
    gain.gain.setValueAtTime(0.0001, t0 + delay);
    gain.gain.exponentialRampToValueAtTime(0.4, t0 + delay + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + delay + 0.18);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(t0 + delay);
    osc.stop(t0 + delay + 0.2);
  });
}

/* ============ MAPA (Leaflet + OpenStreetMap) ============ */
function initMap() {
  if (typeof L === 'undefined') { $('map').classList.add('nomap'); return; }
  map = L.map('map', { zoomControl: false, center: [48.7, 19.7], zoom: 8, zoomSnap: 0.5 });
  const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  });
  const sat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19, attribution: 'Imagery &copy; Esri',
  });
  const labels = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 });
  baseLayers = { Standard: [osm], Satellite: [sat], Hybrid: [sat, labels] };
  setMapType('Standard');
  map.on('dragstart', () => { follow = false; });
}

function setMapType(type) {
  if (!map || !baseLayers) return;
  activeLayers.forEach((l) => l.remove());
  activeLayers = baseLayers[type];
  activeLayers.forEach((l) => l.addTo(map));
}

function showUser(c) {
  if (!map) return;
  const ll = [c.latitude, c.longitude];
  if (!userDot) {
    userAcc = L.circle(ll, { radius: c.accuracy, weight: 1, color: '#3aa0ff', fillOpacity: 0.12, interactive: false }).addTo(map);
    userDot = L.marker(ll, {
      interactive: false, keyboard: false,
      icon: L.divIcon({ className: 'me', html: '<div class="me-arrow"></div><div class="me-dot"></div>', iconSize: [26, 26], iconAnchor: [13, 13] }),
    }).addTo(map);
  } else {
    userDot.setLatLng(ll);
    userAcc.setLatLng(ll);
    userAcc.setRadius(c.accuracy);
  }
  if (follow) map.setView(ll, Math.max(map.getZoom(), 16), { animate: true });
}

function drawRoute() {
  if (!map || S.coords.length < 2) return;
  if (!routeOverlay) {
    routeOverlay = L.polyline(S.coords, { color: ROUTE_COLOR, weight: 5, lineJoin: 'round', lineCap: 'round' }).addTo(map);
  } else {
    routeOverlay.setLatLngs(S.coords);
  }
}

function makePin(p, color) {
  const label = document.createElement('span');
  label.textContent = p.name; // textContent, nie HTML
  return L.marker([p.lat, p.lon], {
    icon: L.divIcon({ className: 'pin', html: `<span style="background:${color}"></span>`, iconSize: [18, 18], iconAnchor: [9, 9] }),
  }).bindTooltip(label, { permanent: true, direction: 'top', offset: [0, -8] });
}

function clearLive() {
  if (!map) return;
  if (routeOverlay) { routeOverlay.remove(); routeOverlay = null; }
  livePins.forEach((m) => m.remove());
  livePins = [];
}

function clearHistoryView() {
  if (!map) return;
  if (historyLine) { historyLine.remove(); historyLine = null; }
  historyPins.forEach((m) => m.remove());
  historyPins = [];
}

/* ============ SENZORY ============ */
function onMotion(e) {
  const a = e.accelerationIncludingGravity;
  if (!a || a.x == null) return;
  const now = Date.now();
  accBuf.push([now, Math.hypot(a.x, a.y, a.z)]);
  while (accBuf.length && accBuf[0][0] < now - 2000) accBuf.shift();
  motionOk = true;
}

function accelStd() {
  if (accBuf.length < 10) return 0;
  const mean = accBuf.reduce((s, v) => s + v[1], 0) / accBuf.length;
  return Math.sqrt(accBuf.reduce((s, v) => s + (v[1] - mean) ** 2, 0) / accBuf.length);
}

function isMoving(now) {
  const gpsFresh = S.speed != null && now - S.fixAt < 5000;
  if (gpsFresh && S.speed > MOVING_SPEED_MS) return true;
  if (!motionOk) return !gpsFresh;
  return accelStd() > ACCEL_STD_MOVING;
}

function onOrientation(e) {
  if (!compassOn || e.webkitCompassHeading == null) return;
  const h = e.webkitCompassHeading;
  if (lastHeading != null && Math.abs(((h - lastHeading + 540) % 360) - 180) < 3) return;
  lastHeading = h;
  const arrow = document.querySelector('.me-arrow');
  if (arrow) arrow.style.transform = `rotate(${h}deg)`;
}

function requestPermissions() {
  const jobs = [];
  const ask = (Ctor, onGranted) => {
    if (typeof Ctor !== 'undefined' && typeof Ctor.requestPermission === 'function') {
      jobs.push(Ctor.requestPermission().then((r) => r === 'granted' && onGranted()).catch(() => false));
    } else if (typeof Ctor !== 'undefined') {
      onGranted();
    }
  };
  ask(window.DeviceMotionEvent, () => window.addEventListener('devicemotion', onMotion));
  ask(window.DeviceOrientationEvent, () => window.addEventListener('deviceorientation', onOrientation));
  if ('Notification' in window && Notification.permission === 'default') {
    jobs.push(Notification.requestPermission().catch(() => 'denied'));
  }
  return Promise.all(jobs);
}

async function lockScreen() {
  try {
    if ('wakeLock' in navigator && !S.wake) {
      S.wake = await navigator.wakeLock.request('screen');
      S.wake.addEventListener('release', () => { S.wake = null; });
    }
  } catch { /* wake lock nie je dostupný */ }
}

async function unlockScreen() {
  try { await S.wake?.release(); } catch { /* ignoruj */ }
  S.wake = null;
}

/* ============ GPS ============ */
function updateAscent(alt, altAcc) {
  if (alt == null || (altAcc != null && altAcc > 15)) return;
  S.altSm = S.altSm == null ? alt : S.altSm + 0.25 * (alt - S.altSm);
  if (S.altRef == null) { S.altRef = S.altSm; return; }
  const d = S.altSm - S.altRef;
  if (d >= 2) { S.ascent += d; S.altRef = S.altSm; }
  else if (d <= -2) { S.altRef = S.altSm; }
}

async function onPosition(pos) {
  const c = pos.coords;
  S.speed = c.speed;
  S.fixAt = Date.now();
  S.lastFix = { lat: c.latitude, lon: c.longitude, alt: c.altitude };
  showUser(c);
  if (S.state !== 'recording' || S.auto) return;
  if (c.accuracy > MAX_ACCURACY_M) return;

  const p = { trackId: S.track.id, lat: c.latitude, lon: c.longitude, alt: c.altitude, acc: c.accuracy, spd: c.speed, t: pos.timestamp };
  if (S.lastPt) {
    const d = haversine(S.lastPt.lat, S.lastPt.lon, p.lat, p.lon);
    if (d < MIN_STEP_M) return;
    S.dist += d;
  }
  S.lastPt = p;
  S.coords.push(coord(p.lat, p.lon));
  updateAscent(c.altitude, c.altitudeAccuracy);
  drawRoute();
  checkKilometers();
  render();
  try { await db.addPoint(p); } catch { toast('Chyba ukladania bodu'); }
}

function onGeoError(err) {
  if (err.code === 1) toast('Poloha je zamietnutá – povoľ ju v Nastaveniach iPhonu');
  else if (err.code === 2) toast('Poloha nie je dostupná');
}

function startWatch() {
  if (S.watchId != null) navigator.geolocation.clearWatch(S.watchId);
  S.watchId = navigator.geolocation.watchPosition(onPosition, onGeoError, {
    enableHighAccuracy: true, maximumAge: 0, timeout: 20000,
  });
}

/* ============ KILOMETRE ============ */
function checkKilometers() {
  while (S.dist >= S.nextKm * 1000) {
    announceKm(S.nextKm);
    S.nextKm += 1;
  }
}

async function announceKm(km) {
  beep();
  const avg = S.movingMs > 5000 ? (S.dist / 1000) / (S.movingMs / 3600000) : null;
  const body = `Čas ${fmtTime(S.movingMs)}${avg ? ` · ø ${avg.toFixed(1)} km/h` : ''}`;
  toast(`Prejdený ${km} km`);
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const reg = await navigator.serviceWorker.ready;
      await reg.showNotification(`Prejdený ${km} km`, { body, tag: 'km', icon: './icons/icon-192.png' });
    } catch { /* notifikácia sa nepodarila, stačí zvuk a toast */ }
  }
}

/* ============ TIK, STATISTIKY A UI ============ */
function tick() {
  const now = Date.now();
  const dt = Math.min(now - S.tickAt, 5000);
  S.tickAt = now;
  if (S.state === 'recording') {
    if (isMoving(now)) {
      S.stillSince = null;
      S.auto = false;
    } else {
      S.stillSince ??= now;
      if (now - S.stillSince >= STILL_AFTER_MS) S.auto = true;
    }
    if (!S.auto) S.movingMs += dt;
    if (now - S.savedAt > 10000) persist();
  }
  render();
}

function render() {
  const live = S.state === 'recording' && !S.auto && S.speed != null && Date.now() - S.fixAt < 6000;
  const kmh = live ? S.speed * 3.6 : null;
  const avg = S.movingMs > 5000 ? (S.dist / 1000) / (S.movingMs / 3600000) : null;
  $('dist').textContent = (S.dist / 1000).toFixed(2);
  $('time').textContent = fmtTime(S.movingMs);
  $('spd').textContent = S.pace ? fmtPace(kmh) : (kmh == null ? '–' : kmh.toFixed(1));
  $('avg').textContent = S.pace ? fmtPace(avg) : (avg == null ? '–' : avg.toFixed(1));
  $('spdLabel').firstChild.textContent = S.pace ? 'min/km · ø ' : 'km/h · ø ';
  $('asc').textContent = `+${Math.round(S.ascent)}`;
  $('status').textContent = { idle: 'Pripravené', recording: S.auto ? 'Auto-pauza – stojíš' : 'Záznam beží', paused: 'Pozastavené' }[S.state];
  $('btnPause').textContent = S.state === 'paused' ? 'Pokračovať' : 'Pauza';
  document.body.dataset.state = S.state;
  document.body.dataset.auto = S.auto ? '1' : '0';
}

function persist(end = false) {
  if (!S.track) return Promise.resolve();
  Object.assign(S.track, { dist: S.dist, movingMs: S.movingMs, ascent: S.ascent, nextKm: S.nextKm });
  if (end) { S.track.active = false; S.track.endedAt = Date.now(); }
  S.savedAt = Date.now();
  return db.updateTrack(S.track).catch(() => toast('Chyba ukladania trasy'));
}

/* ============ ŠTART / PAUZA / STOP ============ */
function resetStats() {
  Object.assign(S, { coords: [], dist: 0, movingMs: 0, ascent: 0, lastPt: null, altSm: null, altRef: null, nextKm: 1, stillSince: null, auto: false });
}

async function beginSession(resumeTrack) {
  const perms = requestPermissions(); // musí sa zavolať hneď v rámci kliknutia
  ensureAudio();
  await perms;
  clearHistoryView();
  clearLive();
  resetStats();

  if (resumeTrack) {
    S.track = resumeTrack;
    const [pts, pins] = await Promise.all([db.getByTrack('points', resumeTrack.id), db.getByTrack('pins', resumeTrack.id)]);
    let d = 0;
    pts.forEach((p, i) => { if (i) d += haversine(pts[i - 1].lat, pts[i - 1].lon, p.lat, p.lon); });
    S.coords = pts.map((p) => coord(p.lat, p.lon));
    S.dist = d;
    S.lastPt = pts[pts.length - 1] || null;
    S.movingMs = resumeTrack.movingMs || 0;
    S.ascent = resumeTrack.ascent || 0;
    S.nextKm = resumeTrack.nextKm || Math.floor(d / 1000) + 1;
    if (map) { livePins = pins.map((p) => makePin(p, ROUTE_COLOR).addTo(map)); }
    drawRoute();
  } else {
    S.track = { name: new Date().toLocaleString('sk-SK'), startedAt: Date.now(), endedAt: null, active: true, dist: 0, movingMs: 0, ascent: 0, nextKm: 1 };
    S.track.id = await db.createTrack(S.track);
  }

  S.state = 'recording';
  S.tickAt = Date.now();
  S.lastTrackId = S.track.id;
  await lockScreen();
  startWatch();
  follow = true;
  render();
}

function togglePause() {
  if (S.state === 'recording') { S.state = 'paused'; S.auto = false; persist(); }
  else if (S.state === 'paused') { S.state = 'recording'; S.tickAt = Date.now(); S.stillSince = null; }
  render();
}

async function stopSession() {
  if (!confirm('Ukončiť a uložiť záznam?')) return;
  if (S.watchId != null) navigator.geolocation.clearWatch(S.watchId);
  S.watchId = null;
  await persist(true);
  await unlockScreen();
  S.lastTrackId = S.track.id;
  S.state = 'idle';
  S.auto = false;
  startWatch(); // ďalej ukazuj polohu na mape
  render();
  toast(`Trasa uložená: ${(S.dist / 1000).toFixed(2)} km`);
}

/* ============ BODY (PINS) ============ */
function openPinDialog() {
  if (!S.lastFix) { toast('Čakám na GPS signál'); return; }
  $('pinName').value = '';
  $('pinDialog').showModal();
}

async function savePin(name) {
  const f = S.lastFix;
  const pin = { trackId: S.track.id, lat: f.lat, lon: f.lon, alt: f.alt, name: name.trim() || 'Bod', t: Date.now() };
  await db.addPin(pin);
  if (map) livePins.push(makePin(pin, ROUTE_COLOR).addTo(map));
  toast(`Uložené: ${pin.name}`);
}

/* ============ EXPORT A HISTÓRIA ============ */
async function exportTrack(id) {
  if (id == null) { toast('Zatiaľ nie je čo exportovať'); return; }
  const track = await db.getTrack(id);
  if (!track) { toast('Trasa sa nenašla'); return; }
  const [pts, pins] = await Promise.all([db.getByTrack('points', id), db.getByTrack('pins', id)]);
  if (!pts.length && !pins.length) { toast('Trasa nemá žiadne body'); return; }
  const result = await shareGPX(fileName(track), buildGPX(track, pts, pins));
  if (result === 'downloaded') toast('GPX súbor stiahnutý');
}

async function showTrack(id) {
  if (!map) { toast('Mapa nie je dostupná'); return; }
  const [pts, pins] = await Promise.all([db.getByTrack('points', id), db.getByTrack('pins', id)]);
  clearHistoryView();
  const items = [];
  if (pts.length > 1) {
    historyLine = L.polyline(pts.map((p) => coord(p.lat, p.lon)), { color: HISTORY_COLOR, weight: 5, lineJoin: 'round', lineCap: 'round' }).addTo(map);
    items.push(historyLine);
  }
  historyPins = pins.map((p) => makePin(p, HISTORY_COLOR).addTo(map));
  items.push(...historyPins);
  $('historyDialog').close();
  if (!items.length) { toast('Trasa nemá žiadne body'); return; }
  follow = false;
  map.fitBounds(L.featureGroup(items).getBounds(), { animate: true, paddingTopLeft: [40, 130], paddingBottomRight: [40, 270], maxZoom: 18 });
}

function button(label, onClick, cls = '') {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  if (cls) b.className = cls;
  b.addEventListener('click', onClick);
  return b;
}

async function openHistory() {
  const list = $('historyList');
  list.replaceChildren();
  const tracks = (await db.listTracks()).filter((t) => !(t.active && S.track && t.id === S.track.id && S.state !== 'idle'));
  if (!tracks.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'Zatiaľ žiadne trasy. Spusti prvý záznam tlačidlom ŠTART.';
    list.append(p);
  }
  for (const t of tracks) {
    const item = document.createElement('div');
    item.className = 'item';
    const h = document.createElement('h3');
    h.textContent = t.name;
    const small = document.createElement('small');
    small.textContent = `${((t.dist || 0) / 1000).toFixed(2)} km · ${fmtTime(t.movingMs || 0)} · +${Math.round(t.ascent || 0)} m`;
    const acts = document.createElement('div');
    acts.className = 'acts';
    acts.append(
      button('Zobraziť', () => showTrack(t.id)),
      button('GPX', () => exportTrack(t.id)),
      button('Zmazať', async () => {
        if (!confirm('Zmazať túto trasu?')) return;
        await db.deleteTrack(t.id);
        if (S.lastTrackId === t.id) S.lastTrackId = null;
        openHistory();
      }, 'del'),
    );
    item.append(h, small, acts);
    list.append(item);
  }
  $('historyDialog').showModal();
}

/* ============ KOMPAS A TYPY MAPY ============ */
async function toggleCompass() {
  const btn = $('btnCompass');
  if (!compassOn) {
    const DOE = window.DeviceOrientationEvent;
    if (DOE && typeof DOE.requestPermission === 'function') {
      const r = await DOE.requestPermission().catch(() => 'denied');
      if (r !== 'granted') { toast('Kompas nie je povolený'); return; }
      window.addEventListener('deviceorientation', onOrientation);
    } else if (DOE) {
      window.addEventListener('deviceorientation', onOrientation);
    }
  }
  compassOn = !compassOn;
  btn.setAttribute('aria-pressed', String(compassOn));
  document.body.classList.toggle('compass', compassOn);
  if (!compassOn) lastHeading = null;
}

/* ============ OBNOVA PO PÁDE ============ */
async function checkRecovery() {
  const t = await db.getActiveTrack();
  if (!t) return;
  const pts = await db.getByTrack('points', t.id);
  $('resumeText').textContent = `Záznam z ${t.name} sa neskončil riadne. Uložených bodov: ${pts.length}. Chceš pokračovať a dokresliť doterajšiu trasu?`;
  if (map && pts.length > 1) {
    S.coords = pts.map((p) => coord(p.lat, p.lon));
    drawRoute();
    follow = false;
    map.fitBounds(routeOverlay.getBounds(), { animate: false, paddingTopLeft: [40, 130], paddingBottomRight: [40, 270] });
  }
  $('resumeYes').onclick = () => { $('resumeDialog').close(); beginSession(t); };
  $('resumeNo').onclick = async () => {
    $('resumeDialog').close();
    Object.assign(t, { active: false, endedAt: pts.length ? pts[pts.length - 1].t : Date.now() });
    await db.updateTrack(t);
    S.lastTrackId = t.id;
    toast('Trasa uložená do histórie');
  };
  $('resumeDialog').showModal();
}

/* ============ INICIALIZÁCIA ============ */
function wireUi() {
  $('btnStart').addEventListener('click', () => beginSession(null));
  $('btnPause').addEventListener('click', togglePause);
  $('btnStop').addEventListener('click', stopSession);
  $('btnPin').addEventListener('click', openPinDialog);
  $('btnExport').addEventListener('click', () => exportTrack(S.lastTrackId));
  $('btnHistory').addEventListener('click', openHistory);
  $('historyClose').addEventListener('click', () => $('historyDialog').close());
  $('btnCompass').addEventListener('click', toggleCompass);
  $('speedCell').addEventListener('click', () => { S.pace = !S.pace; render(); });

  $('btnCenter').addEventListener('click', () => {
    if (!map) return;
    clearHistoryView();
    follow = true;
    if (S.lastFix) map.setView(coord(S.lastFix.lat, S.lastFix.lon), Math.max(map.getZoom(), 16), { animate: true });
  });

  $('mapTypes').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-type]');
    if (!b) return;
    document.querySelectorAll('#mapTypes button').forEach((x) => x.classList.toggle('on', x === b));
    setMapType(b.dataset.type);
  });

  document.querySelectorAll('.chips button').forEach((c) => c.addEventListener('click', () => { $('pinName').value = c.dataset.chip; }));
  $('pinDialog').addEventListener('close', () => {
    if ($('pinDialog').returnValue === 'ok') savePin($('pinName').value);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.state !== 'idle') lockScreen();
    if (document.visibilityState === 'hidden' && S.state !== 'idle') persist();
  });
}

async function init() {
  initMap();
  wireUi();
  render();
  startWatch(); // poloha na mape aj pred štartom záznamu
  setInterval(tick, 1000);
  try { await navigator.storage?.persist?.(); } catch { /* ignoruj */ }
  if ('serviceWorker' in navigator) {
    try { await navigator.serviceWorker.register('./sw.js'); } catch { /* SW nie je dostupný */ }
  }
  try { await checkRecovery(); } catch { /* DB nedostupná */ }
}

init();
