/* Avanzada · versión web. Mapas IGN y militares, zonas sin conexión, GPX, puntos y grabación. */
(() => {
'use strict';
const APP_VERSION = '1.0.37';

// ------------------------------------------------------------------ utilidades
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf1 = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const nf2 = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const store = {
  get(k, d) { try { const v = localStorage.getItem('senda.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('senda.' + k, JSON.stringify(v)); } catch {} }
};
// Desde Instrucción: ?instruccion=walk|bike&d=AAAA-MM-DD → grabar la marcha o la bici y apuntarla allí al terminar
(() => { const q = new URLSearchParams(location.search), k = q.get('instruccion');
  if (k) { store.set('instrPending', { kind: k === 'bike' ? 'bike' : 'walk', d: q.get('d') || '' }); history.replaceState(null, '', location.pathname); } })();
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function haversine(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const coords = (lat, lon) => `${lat.toFixed(5)}, ${lon.toFixed(5)}`;

// Pequeño almacén clave-valor sobre Cache Storage (funciona en Safari y Chrome)
const DATA = 'senda-data', TILES = 'senda-tiles';
const kv = {
  key: k => new Request(location.origin + '/__senda__/' + encodeURIComponent(k)),
  async set(k, v) { const c = await caches.open(DATA); await c.put(kv.key(k), new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } })); },
  async get(k) { const c = await caches.open(DATA); const r = await c.match(kv.key(k)); return r ? r.json() : null; },
  async del(k) { const c = await caches.open(DATA); await c.delete(kv.key(k)); },
  async keys(prefix) {
    const c = await caches.open(DATA);
    return (await c.keys()).map(r => decodeURIComponent(r.url.split('/__senda__/')[1] || '')).filter(k => k.startsWith(prefix));
  }
};

// ------------------------------------------------------------------ capas
const ign = (svc, layer) => (z, x, y) =>
  `https://www.ign.es/wmts/${svc}?layer=${layer}&style=default&tilematrixset=GoogleMapsCompatible&Service=WMTS&Request=GetTile&Version=1.0.0&Format=image/jpeg&TileMatrix=${z}&TileCol=${x}&TileRow=${y}`;

const MIL_SHEETS = [
  { id: 'mejor', name: 'Lo más detallado disponible', layers: ['ceget_M682', 'CEGET_M7815', 'CEGET_M7814', 'ceget_P713'] },
  { id: 'P713', name: 'Serie P713 · 1:50.000', layers: ['ceget_P713'] },
  { id: 'M7814', name: 'Serie M7814 · 1:50.000', layers: ['CEGET_M7814'] },
  { id: 'M7815', name: 'Serie M7815 · 1:50.000', layers: ['CEGET_M7815'] },
  { id: 'M682', name: 'Serie M682 · 1:100.000', layers: ['ceget_M682'] },
  { id: '1M', name: 'Mapa de España 1:1.000.000', layers: ['CEGET_1M'] }
];
const W = 20037508.342789244;
function militaryUrl(sheetId) {
  const s = MIL_SHEETS.find(m => m.id === sheetId) || MIL_SHEETS[0];
  const layers = s.layers.join(','), styles = ','.repeat(s.layers.length - 1);
  return (z, x, y) => {
    const size = 2 * W / 2 ** z, minx = -W + x * size, maxy = W - y * size;
    return `https://wms-defensa.idee.es/mapas?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${layers}&STYLES=${styles}` +
      `&CRS=EPSG:3857&BBOX=${minx},${maxy - size},${minx + size},${maxy}&WIDTH=256&HEIGHT=256&FORMAT=image/png&TRANSPARENT=TRUE`;
  };
}

const BASES = {
  topo: { name: 'Topográfico IGN', sub: 'Mapa Topográfico Nacional 1:25.000', url: ign('mapa-raster', 'MTN'), max: 17,
    attr: '© <a href="https://www.ign.es">IGN/CNIG</a> CC BY 4.0' },
  base: { name: 'Mapa base IGN', sub: 'Pistas, caminos y poblaciones', url: ign('ign-base', 'IGNBaseTodo'), max: 19,
    attr: '© <a href="https://www.ign.es">IGN/CNIG</a> CC BY 4.0' },
  orto: { name: 'Ortofoto PNOA', sub: 'Vista aérea', url: ign('pnoa-ma', 'OI.OrthoimageCoverage'), max: 19,
    attr: '© <a href="https://www.ign.es">IGN/CNIG</a> · PNOA CC BY 4.0' },
  militar: { name: 'Militar', sub: 'Centro Geográfico del Ejército', url: null, max: 16,
    attr: '© Ministerio de Defensa · CEGET' }
};
const TRAILS = { url: (z, x, y) => `https://tile.waymarkedtrails.org/hiking/${z}/${x}/${y}.png`, max: 17,
  attr: 'Rutas © <a href="https://hiking.waymarkedtrails.org">waymarkedtrails.org</a> · © OpenStreetMap' };

async function tileFromCache(url) {
  try { const c = await caches.open(TILES); const r = await c.match(url); return r ? await r.blob() : null; } catch { return null; }
}

// Guarda sola cada tesela que se mira, para poder usarla luego sin conexión.
let autoCache = store.get('autoCache', true);
let autoCacheWarned = false;
async function cacheTile(url, blob) {
  if (!autoCache || !navigator.onLine) return;
  try {
    const c = await caches.open(TILES);
    if (await c.match(url)) return;
    await c.put(url, new Response(blob, { headers: { 'Content-Type': blob.type || 'image/png' } }));
  } catch (e) {
    // Si el navegador se queda sin espacio, deja de guardar y avisa una vez.
    if (!autoCacheWarned) { autoCacheWarned = true; status('El móvil se está quedando sin espacio: libera sitio o borra zonas antiguas', 6000); }
  }
}

// Capa de teselas: primero mira lo guardado; si baja de internet, lo guarda al vuelo.
const OfflineLayer = L.TileLayer.extend({
  initialize(urlFn, opts) { this._fn = urlFn; L.TileLayer.prototype.initialize.call(this, '', opts); },
  getTileUrl(c) { return this._fn(c.z, c.x, c.y); },
  createTile(coords, done) {
    const img = document.createElement('img');
    img.alt = ''; img.setAttribute('role', 'presentation');
    const url = this.getTileUrl(coords);
    tileFromCache(url).then(blob => {
      if (blob) {
        img.onload = () => { URL.revokeObjectURL(img.src); done(null, img); };
        img.onerror = e => done(e, img);
        img.src = URL.createObjectURL(blob);
        return;
      }
      if (!navigator.onLine) { done(new Error('sin conexión y sin guardar'), img); return; }
      // Descarga la tesela y la guarda a la vez (una sola petición).
      fetch(url, { mode: 'cors' }).then(r => {
        if (!r.ok) throw new Error('http ' + r.status);
        return r.blob();
      }).then(b => {
        cacheTile(url, b);
        img.onload = () => { URL.revokeObjectURL(img.src); done(null, img); };
        img.onerror = e => done(e, img);
        img.src = URL.createObjectURL(b);
      }).catch(() => {
        // Si falla el fetch con CORS, al menos muestra la tesela directa.
        img.onload = () => done(null, img);
        img.onerror = e => done(e, img);
        img.src = url;
      });
    });
    return img;
  }
});

// ------------------------------------------------------------------ mapa
const view = store.get('view', { lat: 40.2, lon: -3.7, z: 6 });
const map = L.map('map', { zoomControl: false, attributionControl: true, maxZoom: 19, minZoom: 5, tap: true })
  .setView([view.lat, view.lon], view.z);
map.attributionControl.setPrefix(false);
L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map);
map.on('moveend', () => {
  const c = map.getCenter();
  store.set('view', { lat: c.lat, lon: c.lng, z: map.getZoom() });
  refreshPois();
  checkUnsaved();
});

let baseKey = store.get('layer', 'topo');
let milSheet = store.get('milSheet', 'mejor');
let baseLayer = null, trailsLayer = null;

function baseDef(key) {
  const b = BASES[key] || BASES.topo;
  return { ...b, url: key === 'militar' ? militaryUrl(milSheet) : b.url };
}
function setBase(key) {
  baseKey = key; store.set('layer', key);
  if (typeof drawZones === 'function') try { drawZones(); checkUnsaved(); } catch {}
  if (baseLayer) map.removeLayer(baseLayer);
  const d = baseDef(key);
  baseLayer = new OfflineLayer(d.url, { maxNativeZoom: d.max, maxZoom: 19, attribution: d.attr, crossOrigin: true }).addTo(map);
  baseLayer.bringToBack();
}
function setTrails(on) {
  store.set('trails', on);
  if (trailsLayer) { map.removeLayer(trailsLayer); trailsLayer = null; }
  if (on) trailsLayer = new OfflineLayer(TRAILS.url, { maxNativeZoom: TRAILS.max, maxZoom: 19, attribution: TRAILS.attr, opacity: 0.9 }).addTo(map);
}
setBase(baseKey);
setTrails(store.get('trails', true));

// ------------------------------------------------------------------ hojas (diálogos)
const sheet = $('sheet');
function openSheet(title, bodyHtml, actions = []) {
  $('sheetTitle').textContent = title;
  $('sheetBody').innerHTML = bodyHtml;
  const act = $('sheetActions'); act.innerHTML = '';
  actions.forEach(a => {
    const b = document.createElement('button');
    b.textContent = a.label; if (a.cls) b.className = a.cls;
    b.addEventListener('click', () => { if (a.keep !== true) closeSheet(); a.fn && a.fn(); });
    act.appendChild(b);
  });
  sheet.hidden = false;
  const f = sheet.querySelector('input,textarea,select,.list button,.actions button'); if (f) setTimeout(() => f.focus(), 50);
}
function closeSheet() { sheet.hidden = true; }
$('sheetX').addEventListener('click', closeSheet);
sheet.addEventListener('click', e => { if (e.target === sheet) closeSheet(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !sheet.hidden) closeSheet(); });
function listSheet(title, items, extraActions = [{ label: 'Cerrar' }]) {
  openSheet(title, '<div class="list">' + items.map((it, i) =>
    `${it.group && it.group !== items[i - 1]?.group ? `<div class="grp" style="--g:${it.color}"><button class="grph" aria-expanded="false"><span class="ic">${it.groupIcon || ''}</span><span class="tx">${esc(it.group)}${it.groupSub ? `<small>${esc(it.groupSub)}</small>` : ''}</span><span class="fold">▾</span></button><div class="grpb" hidden>` : ''}<button data-i="${i}" class="${it.sel ? 'sel' : ''}${it.toggle !== undefined ? ' tg' : ''}"${it.toggle !== undefined ? ` role="switch" aria-checked="${!!it.toggle}"` : ''}>` +
    `${it.icon ? `<span class="ic" style="background:${it.color || '#2F5D46'}">${it.icon}</span>` : ''}` +
    `<span class="tx">${esc(it.label)}${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</span>` +
    `${it.toggle !== undefined ? `<span class="sw${it.toggle ? ' on' : ''}"></span>` : it.keep ? '' : '<span class="chev">›</span>'}</button>${it.group && it.group !== items[i + 1]?.group ? '</div></div>' : ''}`
  ).join('') + '</div>', extraActions);
  $('sheetBody').querySelectorAll('.grph').forEach(b => b.addEventListener('click', () => {   // grupo desplegable
    const open = b.getAttribute('aria-expanded') !== 'true';
    b.setAttribute('aria-expanded', open); b.nextElementSibling.hidden = !open;
  }));
  $('sheetBody').querySelectorAll('.list button[data-i]').forEach(b => b.addEventListener('click', () => {
    const it = items[+b.dataset.i];
    if (it.toggle !== undefined) {   // interruptor: cambia sin cerrar el menú
      it.toggle = !it.toggle; b.setAttribute('aria-checked', it.toggle); b.querySelector('.sw').classList.toggle('on', it.toggle);
      it.fn && it.fn(it.toggle); return;
    }
    if (!it.keep) closeSheet(); it.fn && it.fn();
  }));
}
const alertSheet = (title, msg) => openSheet(title, `<p>${esc(msg)}</p>`, [{ label: 'Vale', cls: 'main' }]);
const confirmSheet = (title, msg, okLabel, fn) => openSheet(title, `<p>${esc(msg)}</p>`, [{ label: 'Cancelar' }, { label: okLabel, cls: 'main danger', fn }]);

let statusTimer = 0;
function status(html, ms) {
  const s = $('status'); s.innerHTML = html; s.hidden = false;
  clearTimeout(statusTimer); if (ms) statusTimer = setTimeout(() => { s.hidden = true; }, ms);
}
const hideStatus = () => { $('status').hidden = true; };

// ------------------------------------------------------------------ capas: diálogo
$('bLayers').addEventListener('click', () => {
  const trails = store.get('trails', true), pois = store.get('pois', true);
  listSheet('Mapa', [
    ...Object.entries(BASES).map(([k, b]) => ({
      label: b.name, sub: k === 'militar' ? (MIL_SHEETS.find(m => m.id === milSheet) || MIL_SHEETS[0]).name : b.sub,
      icon: { topo: '▲', base: '⌗', orto: '◩', militar: '✪' }[k], color: { topo: '#6B4B3A', base: '#2F5D46', orto: '#1E5AA8', militar: '#4E5B31' }[k],
      sel: k === baseKey, fn: () => setBase(k)
    })),
    { label: 'Rutas señalizadas GR / PR / SL', icon: '〰', color: '#C8643B', toggle: trails, fn: v => setTrails(v) },
    { label: 'Elegir hoja del mapa militar…', icon: '⚙', color: '#4E5B31', fn: chooseMilitary }
  ]);
});
function chooseMilitary() {
  listSheet('Mapa militar', MIL_SHEETS.map(m => ({
    label: m.name, sub: m.id === 'mejor' ? 'Junta las series 1:50.000 y rellena con la 1:100.000' : '',
    icon: '✪', color: '#4E5B31', sel: m.id === milSheet,
    fn: () => { milSheet = m.id; store.set('milSheet', m.id); setBase('militar'); }
  })));
}

// ------------------------------------------------------------------ descarga de zonas
const MAX_TILES = 12000;
function tilesFor(bounds, z) {
  const n = 2 ** z, rad = Math.PI / 180;
  const tx = lon => Math.floor((lon + 180) / 360 * n);
  const ty = lat => Math.floor((1 - Math.log(Math.tan(lat * rad) + 1 / Math.cos(lat * rad)) / Math.PI) / 2 * n);
  const x0 = tx(bounds.getWest()), x1 = tx(bounds.getEast()), y0 = ty(bounds.getNorth()), y1 = ty(bounds.getSouth());
  const out = [];
  for (let x = Math.max(0, x0); x <= Math.min(n - 1, x1); x++) for (let y = Math.max(0, y0); y <= Math.min(n - 1, y1); y++) out.push([z, x, y]);
  return out;
}
let downloading = false;
function downloadDialogFor(b) {
  if (downloading) { status('Ya hay una descarga en marcha', 2500); return; }
  const z = Math.min(map.getBoundsZoom(b), 17), zMin = Math.max(6, z - 3), d = baseDef(baseKey);
  const levels = [...new Set([15, 16, 17].map(l => Math.min(l, d.max)))].filter(l => l >= zMin);
  if (!levels.length) { status('Esa zona es demasiado grande: elige una más pequeña', 3500); return; }
  const count = zMax => { let n = 0; for (let zz = zMin; zz <= zMax; zz++) n += tilesFor(b, zz).length; return n; };
  const names = { 15: 'Normal', 16: 'Detallado', 17: 'Máximo detalle' };
  listSheet('Guardar esta zona sin conexión', levels.map(l => {
    const n = count(l);
    return {
      label: `${names[l] || 'Zoom ' + l} · ${n.toLocaleString('es-ES')} teselas`, icon: '⤓', color: n > MAX_TILES ? '#9E9E9E' : '#1B3352',
      sub: n > MAX_TILES ? 'Zona demasiado grande: elige una más pequeña' : `Unos ${Math.max(1, Math.round(n * 22 / 1024))} MB · ${d.name}${store.get('trails', true) ? ' + rutas' : ''}${store.get('pois', true) ? ' + sitios' : ''}`,
      fn: () => n > MAX_TILES
        ? alertSheet('Zona demasiado grande', 'Elige una zona más pequeña o menos detalle. Los servicios públicos de mapas piden no hacer descargas masivas.')
        : startDownload(b, zMin, l)
    };
  }), [{ label: 'Cancelar', fn: () => selRect && (map.removeLayer(selRect), selRect = null) }]);
}

// Elegir una zona en el mapa tocando dos esquinas
let selecting = 0, selA = null, selRect = null, selMarker = null;
function startSelecting() {
  selecting = 1; selA = null;
  if (selRect) { map.removeLayer(selRect); selRect = null; }
  $('selUI').hidden = false; $('selTxt').textContent = 'Toca la primera esquina de la zona que quieres guardar';
  document.querySelector('.panel').style.visibility = 'hidden';
}
function endSelecting() {
  selecting = 0; $('selUI').hidden = true; document.querySelector('.panel').style.visibility = '';
  if (selMarker) { map.removeLayer(selMarker); selMarker = null; }
}
map.on('click', e => {
  if (!selecting) return;
  if (selecting === 1) {
    selA = e.latlng; selecting = 2;
    selMarker = L.circleMarker(selA, { radius: 7, color: '#FF5A1F', weight: 3, fillOpacity: 1, fillColor: '#fff' }).addTo(map);
    $('selTxt').textContent = 'Ahora toca la esquina contraria';
  } else {
    const b = L.latLngBounds(selA, e.latlng);
    endSelecting();
    selRect = L.rectangle(b, { color: '#FF5A1F', weight: 3, dashArray: '8 6', fillOpacity: 0.08 }).addTo(map);
    leaveFollow(); map.fitBounds(b, { padding: [40, 40] });
    downloadDialogFor(b);
  }
});
$('selCancel').addEventListener('click', endSelecting);

// Buscar un lugar (OpenStreetMap Nominatim) para ir y descargarlo sin estar allí
function searchSheet() {
  openSheet('Buscar un lugar', `<label for="qPlace">Pueblo, sierra, pico, refugio…</label>
    <input id="qPlace" type="text" autocomplete="off" placeholder="Por ejemplo: Peñalara">`, [
    { label: 'Cancelar' },
    { label: 'Buscar', cls: 'main', keep: true, fn: async () => {
      const q = $('qPlace').value.trim(); if (!q) return;
      if (!navigator.onLine) return status('Para buscar necesitas conexión', 3000);
      status('Buscando…');
      try {
        const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=8&accept-language=es&countrycodes=es,ad,pt,fr&q=' + encodeURIComponent(q));
        const list = await r.json(); hideStatus();
        if (!list.length) return status('No he encontrado ese lugar', 3000);
        listSheet('Resultados', list.map(x => ({ label: x.name || x.display_name.split(',')[0], sub: x.display_name.split(',').slice(1, 4).join(',').trim(),
          icon: '⌖', color: '#1E5AA8', fn: () => {
            const bb = x.boundingbox.map(Number);
            if (bb[1] - bb[0] > 0.002) map.fitBounds([[bb[0], bb[2]], [bb[1], bb[3]]]); else map.setView([+x.lat, +x.lon], 14);
            leaveFollow();
            listSheet('¿Qué quieres hacer?', [
              { label: 'Guardar lo que se ve en pantalla', icon: '⤓', color: '#1B3352', fn: () => downloadDialogFor(map.getBounds()) },
              { label: 'Elegir una zona tocando dos esquinas', icon: '⬚', color: '#FF5A1F', fn: startSelecting }
            ]);
          } })));
      } catch { status('No se pudo buscar. Inténtalo de nuevo', 3000); }
    } }
  ]);
}

$('bDownload').addEventListener('click', () => listSheet('Guardar mapas sin conexión', [
  { label: 'Guardar lo que se ve en pantalla', sub: 'Mueve el mapa a cualquier sitio, no hace falta estar allí', icon: '⤓', color: '#1B3352', fn: () => downloadDialogFor(map.getBounds()) },
  { label: 'Elegir una zona en el mapa', sub: 'Tocando dos esquinas', icon: '⬚', color: '#FF5A1F', fn: startSelecting },
  { label: 'Buscar un lugar y guardarlo', sub: 'Pueblo, sierra, pico, refugio…', icon: '⌕', color: '#1E5AA8', fn: searchSheet },
  { label: 'Marcar en el mapa lo que ya está guardado', sub: 'Recuadros verdes; aviso si estás fuera', icon: '▣', color: '#2F5D46',
    toggle: store.get('showZones', true), fn: v => { store.set('showZones', v); drawZones(); checkUnsaved(); } }
]));

// ------------------------------------------------------------------ zonas guardadas en el mapa
const zonesLayer = L.layerGroup().addTo(map);
function addZone(b, z, auto) {
  const zones = store.get('zones', []);
  zones.push({ t: Date.now(), layer: baseDef(baseKey).name, key: baseKey, b, z, auto: !!auto });
  const manual = zones.filter(x => !x.auto), autos = zones.filter(x => x.auto).slice(-300);
  store.set('zones', manual.concat(autos));
  drawZones(); checkUnsaved();
}
function zonesFor() { return store.get('zones', []).filter(z => !z.key || z.key === baseKey); }
function drawZones() {
  zonesLayer.clearLayers();
  if (!store.get('showZones', true)) return;
  for (const z of zonesFor()) {
    L.rectangle([[z.b[0], z.b[1]], [z.b[2], z.b[3]]], z.auto
      ? { color: '#2F5D46', weight: 1, opacity: 0.5, dashArray: '3 5', fill: false, interactive: false }
      : { color: '#2F5D46', weight: 2.5, opacity: 0.85, dashArray: '10 6', fillOpacity: 0.04, interactive: false }).addTo(zonesLayer);
  }
}
function checkUnsaved() {
  const el = $('unsaved');
  if (!store.get('showZones', true) || map.getZoom() < 11) { el.hidden = true; return; }
  const c = map.getCenter();
  const inside = zonesFor().some(z => c.lat >= z.b[0] && c.lat <= z.b[2] && c.lng >= z.b[1] && c.lng <= z.b[3]);
  el.hidden = inside;
}
$('unsaved').addEventListener('click', () => $('bDownload').click());

async function downloadTiles(urlFn, bounds, zMin, zMax, label) {
  const list = [];
  for (let z = zMin; z <= zMax; z++) tilesFor(bounds, z).forEach(t => list.push(urlFn(...t)));
  const cache = await caches.open(TILES);
  let done = 0, failed = 0, i = 0;
  const draw = () => status(`${label}: ${done.toLocaleString('es-ES')} / ${list.length.toLocaleString('es-ES')}<div class="bar"><i style="width:${(done / list.length * 100).toFixed(1)}%"></i></div>`);
  draw();
  async function worker() {
    while (i < list.length) {
      const url = list[i++];
      try {
        if (!(await cache.match(url))) {
          const r = await fetch(url, { mode: 'cors' });
          if (r.ok) await cache.put(url, r); else failed++;
        }
      } catch { failed++; }
      done++; if (done % 10 === 0 || done === list.length) draw();
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  return failed;
}

async function startDownload(bounds, zMin, zMax) {
  downloading = true;
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch {}
  let failed = 0, poiMsg = '';
  try {
    failed += await downloadTiles(baseDef(baseKey).url, bounds, zMin, zMax, 'Mapa');
    if (store.get('trails', true)) failed += await downloadTiles(TRAILS.url, bounds, zMin, Math.min(zMax, 16), 'Rutas señalizadas');
    if (store.get('pois', true)) {
      status('Sitios: alojamiento, refugios, emblemáticos…');
      try {
        const list = await fetchPois(bounds);
        await kv.set('pois/' + Date.now(), list);
        await loadPois();
        poiMsg = ` · ${list.length} sitios de interés`;
      } catch { poiMsg = ' · no se pudieron bajar los sitios (reinténtalo con mejor cobertura)'; }
      status('Vías de escalada…');
      try {
        const list = await fetchVias(bounds);
        if (list.length) { await kv.set('pois/' + Date.now(), list); await loadPois(); poiMsg += ` · ${list.filter(p => p.v.k === 'via').length} vías de escalada`; }
      } catch { poiMsg += ' · no se pudieron bajar las vías de escalada'; }
    }
    addZone([bounds.getSouth(), bounds.getWest(), bounds.getNorth(), bounds.getEast()], [zMin, zMax], false);
    if (selRect) { map.removeLayer(selRect); selRect = null; }
    status(`Zona guardada para usar sin conexión ✓${poiMsg}${failed ? ` · ${failed} teselas fallaron` : ''}`, 7000);
  } catch (e) {
    status('No se pudo terminar la descarga: ' + esc(e.message || e), 7000);
  }
  downloading = false;
}

// ------------------------------------------------------------------ sitios de interés (OpenStreetMap)
const POI_STYLE = {
  AGUA_P: { c: '#1E88E5', g: '💧', l: 'Agua potable', on: true },
  AGUA_N: { c: '#00897B', g: '≈', l: 'Fuentes y manantiales sin tratar', on: true },
  REFUGIO: { c: '#C8643B', g: '⌂', l: 'Refugios', on: true },
  ALOJ: { c: '#7A4E9E', g: 'H', l: 'Alojamiento', on: true },
  CAMP: { c: '#5B7F2A', g: '⛺', l: 'Camping y autocaravanas', on: true },
  EMBL: { c: '#B07A10', g: '★', l: 'Patrimonio y sitios emblemáticos', on: true },
  NAT: { c: '#2E7D32', g: '◉', l: 'Miradores, cascadas y cuevas', on: true },
  CIMA: { c: '#6B4B3A', g: '▲', l: 'Cimas y collados', on: true },
  ESCALA: { c: '#4B2EDB', g: '🧗', l: 'Escalada: sectores y vías', on: true },
  PICNIC: { c: '#8D6E63', g: '♣', l: 'Áreas recreativas y barbacoas', on: true },
  PASO: { c: '#E65100', g: '!', l: 'Vados y barreras en pistas (4x4)', on: true },
  SOS: { c: '#D32F2F', g: '✚', l: 'Emergencias y salud', on: true },
  GAS: { c: '#455A64', g: '⛽', l: 'Gasolineras', on: true },
  COCHE: { c: '#37474F', g: '🔧', l: 'Talleres y recarga eléctrica', on: true },
  BANO: { c: '#0277BD', g: '🏊', l: 'Zonas de baño y playas fluviales', on: true },
  MUSEO: { c: '#6A1B9A', g: 'M', l: 'Museos y centros de interpretación', on: true },
  TIENDA: { c: '#558B2F', g: '🛒', l: 'Tiendas y supermercados', on: false },
  CAJERO: { c: '#00695C', g: '€', l: 'Cajeros y bancos', on: false },
  COMER: { c: '#AD1457', g: '🍴', l: 'Dónde comer y beber', on: false },
  PARK: { c: '#3B6E4F', g: 'P', l: 'Aparcamientos', on: false },
  INFO: { c: '#1565C0', g: 'i', l: 'Información turística', on: false },
  ASEO: { c: '#607D8B', g: 'WC', l: 'Aseos', on: false },
  WPT: { c: '#1E5AA8', g: '⚑', l: 'Punto de la ruta' }
};
const POI_CATS = Object.keys(POI_STYLE).filter(k => k !== 'WPT');
const catOn = k => { const m = store.get('poiCats', {}); return k in m ? m[k] : POI_STYLE[k].on; };
function setCat(k, on) { const m = store.get('poiCats', {}); m[k] = on; store.set('poiCats', m); refreshPois(); }

function categorize(t) {
  const tu = t.tourism, h = t.historic, n = t.natural, a = t.amenity, mm = t.man_made, dw = t.drinking_water, e = t.emergency;
  // Emergencias primero
  if (e === 'mountain_rescue') return ['SOS', 'Rescate de montaña'];
  if (e === 'phone') return ['SOS', 'Teléfono de emergencia'];
  if (e === 'defibrillator') return ['SOS', 'Desfibrilador'];
  if (a === 'hospital') return ['SOS', 'Hospital'];
  if (a === 'clinic' || a === 'doctors') return ['SOS', 'Centro de salud'];
  if (a === 'pharmacy') return ['SOS', 'Farmacia'];
  // Refugios y alojamiento
  if (tu === 'alpine_hut') return ['REFUGIO', 'Refugio de montaña'];
  if (tu === 'wilderness_hut') return ['REFUGIO', 'Refugio libre'];
  if (a === 'shelter') return ['REFUGIO', 'Refugio / abrigo'];
  const aloj = { hotel: 'Hotel', hostel: 'Albergue', guest_house: 'Casa rural / pensión', motel: 'Motel', apartment: 'Apartamento turístico', chalet: 'Casa rural' };
  if (aloj[tu]) return ['ALOJ', aloj[tu]];
  if (tu === 'camp_site') return ['CAMP', 'Camping'];
  if (tu === 'caravan_site') return ['CAMP', 'Área de autocaravanas'];
  // Agua
  if (a === 'drinking_water' || mm === 'drinking_fountain') return ['AGUA_P', 'Fuente de agua potable'];
  if (a === 'water_point') return ['AGUA_P', 'Punto de agua (rellenar depósitos)'];
  if (n === 'hot_spring') return ['NAT', 'Aguas termales'];
  const quality = dw === 'yes' || dw === 'treated' ? 'P' : (dw === 'no' || dw === 'untreated' || dw === 'conditional' || dw === 'boil') ? 'N' : '';
  if (n === 'spring') return quality === 'P' ? ['AGUA_P', 'Manantial con agua potable'] : ['AGUA_N', 'Manantial / fuente natural'];
  if (mm === 'water_well') return quality === 'P' ? ['AGUA_P', 'Pozo con agua potable'] : ['AGUA_N', 'Pozo'];
  if (mm === 'water_tap') return quality === 'N' ? ['AGUA_N', 'Grifo (agua no potable)'] : ['AGUA_P', 'Grifo de agua'];
  if (a === 'watering_place') return ['AGUA_N', 'Abrevadero'];
  if (a === 'fountain' && quality === 'P') return ['AGUA_P', 'Fuente de agua potable'];
  // Naturaleza
  if (tu === 'viewpoint') return ['NAT', 'Mirador'];
  if (n === 'waterfall' || t.waterway === 'waterfall') return ['NAT', 'Cascada'];
  if (n === 'cave_entrance') return ['NAT', 'Cueva'];
  if (n === 'tree' && (t.denotation === 'natural_monument' || t.name)) return ['NAT', 'Árbol singular'];
  // Patrimonio
  const hist = { castle: 'Castillo', fort: 'Fortaleza', monument: 'Monumento', ruins: 'Ruinas', archaeological_site: 'Yacimiento arqueológico',
    monastery: 'Monasterio', tower: 'Torre', aqueduct: 'Acueducto', wayside_shrine: 'Humilladero / ermita', bridge: 'Puente histórico', dolmen: 'Dolmen',
    city_gate: 'Puerta de muralla', citywalls: 'Muralla', palace: 'Palacio', manor: 'Casa solariega', milestone: 'Miliario', wayside_cross: 'Cruz de término',
    church: 'Iglesia histórica', memorial: 'Memorial', mine: 'Mina histórica', building: 'Edificio histórico' };
  if (hist[h]) return ['EMBL', hist[h]];
  const mmEmbl = { windmill: 'Molino de viento', watermill: 'Molino de agua', lighthouse: 'Faro' };
  if (mmEmbl[mm]) return ['EMBL', mmEmbl[mm]];
  if (t.heritage) return ['EMBL', 'Bien de interés cultural'];
  if (a === 'place_of_worship' && (t.building === 'chapel' || /ermita|santuario/i.test(t.name || ''))) return ['EMBL', 'Ermita / santuario'];
  if (tu === 'attraction') return ['EMBL', 'Lugar de interés'];
  // Montaña
  if (n === 'peak') return ['CIMA', 'Cima'];
  if (n === 'saddle' || t.mountain_pass === 'yes') return ['CIMA', 'Collado / puerto'];
  // Ocio
  if (tu === 'picnic_site' || t.leisure === 'picnic_site') return ['PICNIC', 'Área recreativa'];
  if (a === 'bbq' || t.leisure === 'firepit') return ['PICNIC', 'Barbacoa / zona de fuego'];
  // 4x4
  if (t.ford) return ['PASO', t.ford === 'stepping_stones' ? 'Paso de piedras' : 'Vado (cruce de río)'];
  if (t.barrier) return ['PASO', { gate: 'Puerta / cancela', lift_gate: 'Barrera', chain: 'Cadena', block: 'Bloque', bollard: 'Bolardo' }[t.barrier] || 'Barrera'];
  // Servicios
  if (a === 'fuel') return ['GAS', 'Gasolinera'];
  if (a === 'charging_station') return ['COCHE', 'Punto de recarga eléctrica'];
  if (t.shop === 'car_repair') return ['COCHE', 'Taller mecánico'];
  if (t.shop === 'tyres') return ['COCHE', 'Neumáticos'];
  if (t.leisure === 'swimming_area') return ['BANO', 'Zona de baño'];
  if (n === 'beach') return ['BANO', 'Playa'];
  if (tu === 'museum') return ['MUSEO', /interpreta/i.test(t.name || '') ? 'Centro de interpretación' : 'Museo'];
  if (t.shop === 'supermarket') return ['TIENDA', 'Supermercado'];
  if (t.shop === 'convenience') return ['TIENDA', 'Tienda de alimentación'];
  if (t.shop === 'bakery') return ['TIENDA', 'Panadería'];
  if (a === 'atm') return ['CAJERO', 'Cajero'];
  if (a === 'bank') return ['CAJERO', 'Banco'];
  if (a === 'restaurant') return ['COMER', 'Restaurante'];
  if (a === 'bar' || a === 'pub') return ['COMER', 'Bar'];
  if (a === 'cafe') return ['COMER', 'Cafetería'];
  if (a === 'parking') return ['PARK', 'Aparcamiento'];
  if (tu === 'information') return ['INFO', t.information === 'visitor_centre' ? 'Centro de visitantes' : 'Oficina de turismo'];
  if (a === 'toilets') return ['ASEO', 'Aseos'];
  return null;
}
// Sitios guardados con la versión anterior
function remapOld(p) {
  if (p.c === 'AGUA') p.c = /fuente$/i.test(p.t) || p.t === 'Fuente' ? 'AGUA_N' : 'AGUA_P';
  else if (p.c === 'ALOJ' && /camping|autocaravanas/i.test(p.t)) p.c = 'CAMP';
  else if (p.c === 'EMBL' && /mirador|cascada|cueva/i.test(p.t)) p.c = 'NAT';
  return p;
}
async function fetchPois(b) {
  const bb = `${b.getSouth()},${b.getWest()},${b.getNorth()},${b.getEast()}`;
  const q = `[out:json][timeout:180];(` +
    `nwr["tourism"~"^(hotel|hostel|guest_house|motel|apartment|chalet|camp_site|caravan_site|alpine_hut|wilderness_hut|viewpoint|attraction|picnic_site|museum)$"](${bb});` +
    `nwr["amenity"~"^(charging_station|atm|bank)$"](${bb});nwr["shop"~"^(car_repair|tyres|supermarket|convenience|bakery)$"](${bb});` +
    `nwr["leisure"="swimming_area"](${bb});nwr["natural"="beach"]["name"](${bb});` +
    `nwr["man_made"~"^(windmill|watermill|lighthouse)$"](${bb});nwr["heritage"]["name"](${bb});` +
    `nwr["tourism"="information"]["information"~"^(office|visitor_centre)$"](${bb});` +
    `nwr["amenity"="shelter"]["shelter_type"!="public_transport"](${bb});` +
    `nwr["amenity"~"^(drinking_water|water_point|watering_place|bbq|fuel|hospital|clinic|doctors|pharmacy|restaurant|bar|pub|cafe|parking|toilets)$"](${bb});` +
    `nwr["amenity"="fountain"]["drinking_water"~"^(yes|treated)$"](${bb});` +
    `nwr["natural"~"^(spring|hot_spring|waterfall|cave_entrance|saddle)$"](${bb});` +
    `node["natural"="peak"]["name"](${bb});node["mountain_pass"="yes"](${bb});` +
    `node["natural"="tree"]["denotation"="natural_monument"](${bb});` +
    `nwr["man_made"~"^(water_well|water_tap|drinking_fountain)$"](${bb});` +
    `nwr["waterway"="waterfall"](${bb});nwr["leisure"~"^(picnic_site|firepit)$"](${bb});` +
    `nwr["historic"~"^(castle|monument|ruins|archaeological_site|monastery|tower|aqueduct|fort|wayside_shrine|bridge|dolmen|city_gate|citywalls|palace|manor|milestone|wayside_cross|church|memorial|mine|building)$"]["name"](${bb});` +
    `nwr["amenity"="place_of_worship"]["building"="chapel"](${bb});` +
    `nwr["emergency"~"^(phone|defibrillator|mountain_rescue)$"](${bb});` +
    `way["highway"="track"]["ford"](${bb});node["ford"](${bb});` +
    `way["highway"="track"](${bb})->.t;node(w.t)["barrier"~"^(gate|lift_gate|chain|block)$"];` +
    `);out center tags;`;
  const r = await fetch('https://overpass-api.de/api/interpreter', { method: 'POST', body: 'data=' + encodeURIComponent(q),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  if (!r.ok) throw new Error('Overpass ' + r.status);
  const j = await r.json(), out = [];
  for (const e of j.elements || []) {
    const t = e.tags || {}, cat = categorize(t);
    const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
    if (!cat || lat == null) continue;
    const yes = v => v === 'yes';
    const fuels = [['diesel', 'Diésel'], ['octane_95', 'Gasolina 95'], ['octane_98', 'Gasolina 98'], ['lpg', 'GLP'], ['adblue', 'AdBlue'], ['HGV_diesel', 'Gasóleo camión']]
      .filter(([k]) => yes(t['fuel:' + k])).map(([, l]) => l).join(', ');
    const extra = [
      t.stars && 'Categoría: ' + '★'.repeat(Math.min(5, parseInt(t.stars) || 0)) + (/s$/i.test(t.stars) ? ' superior' : ''),
      t.ele && 'Altitud: ' + t.ele + ' m',
      t.capacity && 'Plazas: ' + t.capacity, t.beds && 'Camas: ' + t.beds, t.rooms && 'Habitaciones: ' + t.rooms,
      t.fee && (yes(t.fee) ? 'De pago' : t.fee === 'no' ? 'Gratis' : 'Precio: ' + t.fee),
      t.reservation && (t.reservation === 'required' ? 'Reserva obligatoria' : t.reservation === 'recommended' ? 'Reserva recomendada' : ''),
      t.fireplace && (yes(t.fireplace) ? 'Tiene chimenea' : ''), t['drinking_water'] && t.tourism && yes(t.drinking_water) ? 'Tiene agua potable' : '',
      t.brand || t.operator ? (t.brand || t.operator) : '', fuels && 'Combustibles: ' + fuels,
      t.opening_hours && 'Horario: ' + (t.opening_hours === '24/7' ? 'abierto 24 horas' : t.opening_hours),
      t.seasonal && t.seasonal !== 'no' && 'Puede cerrar o secarse según la temporada',
      t.wheelchair && (yes(t.wheelchair) ? 'Accesible en silla de ruedas' : ''),
      t.internet_access && t.internet_access !== 'no' && 'Wifi / internet',
      t.cuisine && 'Cocina: ' + t.cuisine.replace(/_/g, ' ').replace(/;/g, ', '),
      t.heritage && 'Protegido como patrimonio', t.start_date && 'Fecha: ' + t.start_date,
      (t.phone || t['contact:phone']) && 'Tel. ' + (t.phone || t['contact:phone']),
      (t.email || t['contact:email']) && (t.email || t['contact:email']),
      t.website || t['contact:website'] || '',
      t.wikipedia && 'Wikipedia: https://es.wikipedia.org/wiki/' + encodeURIComponent((t.wikipedia.split(':')[1] || t.wikipedia).replace(/ /g, '_')),
      t.description
    ].filter(Boolean).join('\n');
    const stars = parseInt(t.stars) > 0 ? ' ' + '★'.repeat(Math.min(5, parseInt(t.stars))) : '';
    out.push({ id: e.type + e.id, lat, lon, n: t.name || cat[1], c: cat[0], t: cat[1] + stars, x: extra });
  }
  return out;
}
// Sectores y vías de escalada (OpenStreetMap). En «v» van los datos completos para la ficha (via.html).
async function fetchVias(b) {
  const bb = `${b.getSouth()},${b.getWest()},${b.getNorth()},${b.getEast()}`;
  let r;
  for (const espera of [6000, 14000, 0]) {      // el servidor público se satura a ratos: se reintenta dos veces
    r = await fetch('https://overpass-api.de/api/interpreter', { method: 'POST', body: 'data=' + encodeURIComponent(Escalada.consulta(bb)),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }).catch(e => { if (!espera) throw e; return null; });
    if (!espera || (r && ![429, 502, 503, 504].includes(r.status))) break;
    await new Promise(s => setTimeout(s, espera));
  }
  if (!r.ok) throw new Error('Overpass ' + r.status);
  const j = await r.json();
  if (j.remark && /error|timed out/i.test(j.remark)) throw new Error(j.remark);   // respuesta a medias
  return Escalada.leer(j, Date.now()).map(v => ({ id: v.id, lat: v.lat, lon: v.lon, n: Escalada.titulo(v), c: 'ESCALA', t: Escalada.subtitulo(v), x: '', v }));
}

let allPois = [];
const poiLayer = L.layerGroup().addTo(map);
const pinIcon = (st, big) => L.divIcon({ className: '', iconSize: big ? [34, 34] : [30, 30],
  html: `<div class="pin${big ? ' big' : ''}" style="background:${st.c}">${st.g}</div>` });
let croquisSerie = null;
async function loadPois() {
  const seen = new Set(), out = [];
  const keys = (await kv.keys('pois/')).sort().reverse();
  for (const k of keys) for (const p of (await kv.get(k)) || []) if (!seen.has(p.id)) { seen.add(p.id); out.push(remapOld(p)); }
  // Vías con croquis que la app trae de serie; si has descargado la zona, mandan los datos descargados
  try { croquisSerie ??= await (await fetch('data/croquis.json')).json(); } catch {}
  for (const p of croquisSerie || []) if (!seen.has(p.id)) out.push(p);
  allPois = out.sort((a, b) => POI_CATS.indexOf(a.c) - POI_CATS.indexOf(b.c));
  refreshPois();
}
function refreshPois() {
  poiLayer.clearLayers();
  if (!store.get('pois', true) || map.getZoom() < 12) return;
  const b = map.getBounds(); let n = 0;
  const on = Object.fromEntries(POI_CATS.map(k => [k, catOn(k)]));
  for (const p of allPois) {
    if (n >= 500) break;
    if (p.v || !on[p.c] || !b.contains([p.lat, p.lon])) continue;
    L.marker([p.lat, p.lon], { icon: pinIcon(POI_STYLE[p.c] || POI_STYLE.EMBL), keyboard: false })
      .on('click', () => poiDialog(p)).addTo(poiLayer);
    n++;
  }
  if (on.ESCALA) drawVias(b);
}

// ------------------------------------------------------------------ escalada
// Lo del usuario (vías propias, datos corregidos y dibujos) va aparte de lo descargado: u.<id>.vias.
// Las fotos se guardan en Cache Storage: u/<id>/foto/<pid>.
const ZOOM_VIAS = 15;
const misVias = () => store.get('u.' + meId() + '.vias', {});
const fotoKey = pid => `u/${meId()}/foto/${pid}`;
function todasVias() {
  const mias = misVias(), out = allPois.filter(p => p.v).map(p => ({ ...p.v, mia: mias[p.id] }));
  const ids = new Set(out.map(v => v.id));
  for (const m of Object.values(mias)) if (!ids.has(m.id)) out.push({ id: m.id, lat: m.lat, lon: m.lon, k: 'via', t: {}, m: [], own: true, mia: m });
  return out;
}
const datosVia = v => ({ ...v.t, ...(v.mia?.t || {}) });
// Cuántas vías tiene una zona, contando las de sus sectores
function nVias(z, por) {
  const ids = new Set(z.m || []); let n = 0;
  for (const i of ids) { const o = por.get(i); if (o?.k === 'via') n++; else (o?.m || []).forEach(j => ids.add(j)); }
  return n || parseInt(z.t['climbing:routes'], 10) || 0;
}
function drawVias(b) {
  const filtro = store.get('viaGrado', 'todas'), z = map.getZoom(); let n = 0;
  const todas = todasVias(), por = new Map(todas.map(v => [v.id, v]));
  for (const v of todas) {
    if (n >= 400) break;
    if (!b.contains([v.lat, v.lon]) || (v.k === 'via' && z < ZOOM_VIAS)) continue;
    const t = datosVia(v);
    if (v.k === 'via' && !Escalada.pasaFiltro(t, filtro)) continue;
    const icon = v.k === 'via'
      ? L.divIcon({ className: '', iconSize: [46, 26], iconAnchor: [23, 13], html: `<div class="viapin${Escalada.conCroquis(v) ? ' foto' : ''}" style="background:${Escalada.color(t)}">${esc(Escalada.grado(t)?.g || '?')}</div>` })
      : nVias(v, por) ? L.divIcon({ className: '', iconSize: [62, 28], iconAnchor: [31, 14], html: `<div class="viapin zona">🧗 ${nVias(v, por)}</div>` })
      : pinIcon(POI_STYLE.ESCALA);
    L.marker([v.lat, v.lon], { icon, keyboard: false, zIndexOffset: v.k === 'via' ? 0 : 1000, title: Escalada.titulo({ ...v, t }) }).on('click', () => {
      if (measuring) { mPts.push([v.lat, v.lon]); drawMeasure(); return; }
      openVia(v.id);
    }).addTo(poiLayer);
    n++;
  }
}
let viaFrame = null, viaData = null;
async function viaPayload(id, extra) {
  const todas = todasVias();
  if (extra?.nueva) todas.push(extra.nueva);
  const v = todas.find(x => x.id === id);
  if (!v) return null;
  const items = new Map([[v.id, v]]);
  const ids = new Set(v.m || []), deOtro = new Set();
  if (v.k !== 'via') {        // una zona trae también las vías de los sectores que tiene dentro
    const por = new Map(todas.map(x => [x.id, x]));
    for (const i of ids) (por.get(i)?.m || []).forEach(j => ids.add(j));      // el Set crece mientras se recorre
    todas.forEach(x => { if (x.k === 'sector' && x.id !== v.id && !ids.has(x.id)) (x.m || []).forEach(i => deOtro.add(i)); });
  }
  todas.forEach(x => {
    if (ids.has(x.id) || (x.m || []).includes(v.id)) { items.set(x.id, x); if (v.k === 'via') (x.m || []).forEach(i => ids.add(i)); }
  });
  todas.forEach(x => { if (ids.has(x.id) || (x.k === 'via' && !deOtro.has(x.id) && haversine([v.lat, v.lon], [x.lat, x.lon]) < 80)) items.set(x.id, x); });
  const fotos = {};
  for (const x of items.values()) { const p = x.mia?.foto; if (p && !fotos[p]) fotos[p] = await kv.get(fotoKey(p)); }
  return { foco: id, modo: extra?.nueva ? 'nueva' : 'ver', items: [...items.values()], fotos, error: extra?.error };
}
async function openVia(id, extra) {
  viaData = await viaPayload(id, extra);
  if (!viaData) return;
  if (viaFrame) { viaFrame.contentWindow.setData(viaData); return; }
  viaFrame = document.createElement('iframe');
  viaFrame.id = 'viaf'; viaFrame.title = 'Vía de escalada'; viaFrame.src = 'via.html';
  document.body.appendChild(viaFrame);
}
function closeVia() { viaFrame?.remove(); viaFrame = null; viaData = null; refreshPois(); }
function nuevaVia(ll) {
  const id = 'mia-' + uid();
  openVia(id, { nueva: { id, lat: ll.lat, lon: ll.lng, k: 'via', t: {}, m: [], own: true } });
}
window.addEventListener('message', async e => {
  const o = e.data && e.data.avanzada;
  if (!o || !viaFrame || e.source !== viaFrame.contentWindow) return;
  if (o.a === 'lista') viaFrame.contentWindow.setData(viaData);
  else if (o.a === 'cerrar') closeVia();
  else if (o.a === 'abrir') openVia(o.id);
  else if (o.a === 'ir') { const v = viaData.items.find(x => x.id === o.id); closeVia(); goTo([v.lat, v.lon], Escalada.titulo({ ...v, t: datosVia(v) })); }
  else if (o.a === 'guardar' || o.a === 'borrar') {
    const mias = misVias(), id = o.a === 'guardar' ? o.mia.id : o.id, antes = mias[id];
    if (o.a === 'guardar') {
      mias[id] = o.mia;
      let error = '';
      try {
        if (o.data) await kv.set(fotoKey(o.mia.foto), o.data);
        localStorage.setItem('senda.u.' + meId() + '.vias', JSON.stringify(mias));
      } catch { error = 'No se ha podido guardar: no queda espacio en el navegador.'; }
      if (!error) await limpiaFoto(antes?.foto, mias);
      if (!antes && o.mia.own && map.getZoom() < ZOOM_VIAS + 1) { leaveFollow(); map.setView([o.mia.lat, o.mia.lon], ZOOM_VIAS + 1); }
      refreshPois();
      if (error && !antes && o.mia.own) { closeVia(); status(error, 6000); } else openVia(id, { error });
    } else {
      delete mias[id]; store.set('u.' + meId() + '.vias', mias);
      await limpiaFoto(antes?.foto, mias);
      if (antes?.own) closeVia(); else { refreshPois(); openVia(id); }
    }
  }
});
async function limpiaFoto(pid, mias) { if (pid && !Object.values(mias).some(m => m.foto === pid)) await kv.del(fotoKey(pid)); }
// Sectores que tienen vías dibujadas sobre foto, del más cercano al centro del mapa al más lejano
function croquisSheet() {
  const todas = todasVias(), con = new Set(todas.filter(v => v.k === 'via' && Escalada.conCroquis(v)).map(v => v.id)), c = map.getCenter();
  const zona = new Map((croquisSerie || []).map(p => [p.id, p.v.z]));
  const l = todas.filter(v => v.k === 'sector').map(v => ({ v, n: (v.m || []).filter(i => con.has(i)).length, d: haversine([c.lat, c.lng], [v.lat, v.lon]) }))
    .filter(x => x.n).sort((a, b) => a.d - b.d);
  listSheet('Vías con croquis', l.map(({ v, n, d }) => ({ label: Escalada.titulo(v), icon: String(n), color: POI_STYLE.ESCALA.c,
    sub: [zona.get(v.id), `a ${d < 10000 ? (d / 1000).toFixed(1).replace('.', ',') : Math.round(d / 1000)} km`].filter(Boolean).join(' · '),
    fn: () => { store.set('pois', true); store.set('viaGrado', 'todas'); setCat('ESCALA', true); leaveFollow(); map.setView([v.lat, v.lon], 17); openVia(v.id); } })));
}
async function descargarVias() {
  if (!navigator.onLine) return status('Sin conexión', 3000);
  if (map.getZoom() < 9) return status('Acerca un poco más el mapa', 3000);
  status('Buscando vías de escalada en OpenStreetMap…');
  try {
    const list = await fetchVias(map.getBounds()), n = list.filter(p => p.v.k === 'via').length;
    if (list.length) { await kv.set('pois/' + Date.now(), list); await loadPois(); }
    status(list.length ? `${n} vías y ${list.length - n} sectores guardados ✓` : 'OpenStreetMap no tiene vías ni sectores en esta zona. Puedes añadirlas tú desde el botón de puntos', 6000);
  } catch { status('No se pudieron bajar las vías. Inténtalo con mejor cobertura o en una zona más pequeña', 5000); }
}
function filtroVias() {
  const f = store.get('viaGrado', 'todas');
  listSheet('Vías que se ven en el mapa', Escalada.FILTROS.map(x => ({ label: x.l, icon: x.id === 'todas' ? '✓' : x.id, color: { todas: '#1B3352', 5: '#2E7D32', 6: '#1565C0', 7: '#B71C1C', 8: '#2B2A26' }[x.id],
    sel: x.id === f, sub: x.id === 'todas' ? 'También las que no tienen grado' : '', fn: () => { store.set('viaGrado', x.id); refreshPois(); } })));
}
function poiDialog(p) {
  if (typeof measuring !== 'undefined' && measuring) { mPts.push([p.lat, p.lon]); drawMeasure(); return; }
  const warn = p.c === 'AGUA_N' ? '<p><b>Agua sin tratar o sin garantía sanitaria.</b> Hiérvela o fíltrala antes de beber.</p>'
    : p.c === 'AGUA_P' ? '<p>Marcada como potable en OpenStreetMap. Fíjate en el cartel: puede cambiar o secarse en verano.</p>' : '';
  const linkify = txt => esc(txt)
    .replace(/(https?:\/\/[^\s<]+)/g, u => `<a href="${u}" target="_blank" rel="noopener">${u.replace(/^https?:\/\/(www\.)?/, '').slice(0, 40)}</a>`)
    .replace(/Tel\. ([+\d][\d ]{6,})/g, (m, n) => `Tel. <a href="tel:${n.replace(/ /g, '')}">${n}</a>`);
  openSheet(p.n, `<p>${esc(p.t)}</p>${warn}${p.x ? `<p>${linkify(p.x)}</p>` : ''}<p><small>${coords(p.lat, p.lon)}</small></p>`, [
    { label: 'Ir aquí', fn: () => goTo([p.lat, p.lon], p.n) },
    { label: 'Guardar como punto', fn: () => { points.push({ id: uid(), lat: p.lat, lon: p.lon, title: p.n, note: p.t, cat: 6, time: Date.now() }); savePoints(); } },
    { label: 'Cerrar', cls: 'main' }
  ]);
}

// ------------------------------------------------------------------ puntos del usuario
const USER_CATS = [
  { c: '#2479C9', g: '≈', l: 'Fuente / agua' }, { c: '#D23B2F', g: '!', l: 'Paso difícil' },
  { c: '#B07A10', g: '◉', l: 'Mirador' }, { c: '#3B6E4F', g: 'P', l: 'Aparcamiento 4x4' },
  { c: '#8E1F1F', g: '⚠', l: 'Peligro' }, { c: '#5B7F2A', g: '△', l: 'Zona de acampada' },
  { c: '#2F5D46', g: '●', l: 'Otro' }
];
// Puntos de cada usuario: se guardan como u.<id>.points y se sincronizan con Supabase (tabla points)
let points = [];
const pointLayer = L.layerGroup().addTo(map);
const pKey = () => 'u.' + (session?.user?.id || '') + '.points';
function savePoints() {
  if (!session?.user?.id) { drawPoints(); return; }
  store.set(pKey(), points); drawPoints(); syncPoints();
}
function loadPoints() {
  points = [];
  const me = session?.user?.id;
  if (me) {
    points = store.get(pKey(), []);
    // Puntos de antes de la 1.0.20 (por dispositivo): pasan al primer usuario que entra
    const old = store.get('points', null);
    if (old && old.length) { const ids = new Set(points.map(p => p.id)); old.forEach(p => { if (!ids.has(p.id)) points.push(p); }); store.set(pKey(), points); }
    if (old) localStorage.removeItem('senda.points');
  }
  drawPoints();
  if (me) syncPoints();
}
const pSig = p => JSON.stringify([p.lat, p.lon, p.title, p.note, p.cat, p.time]);
let pSyncing = null;
function syncPoints() {
  if (!pSyncing) pSyncing = doSyncPoints().catch(err => console.warn('Sincronización de puntos:', err)).finally(() => { pSyncing = null; });
  return pSyncing;
}
async function doSyncPoints() {
  const me = session?.user?.id;
  if (!me || !navigator.onLine) return;
  const sk = 'u.' + me + '.psync';
  const synced = store.get(sk, {});            // id → firma de lo último sincronizado
  // 1) Subir nuevos, cambiados y borrados
  const ups = [];
  const here = new Set();
  for (const p of points) {
    here.add(p.id);
    if (synced[p.id] !== pSig(p)) ups.push({ id: p.id, lat: p.lat, lon: p.lon, title: p.title || '', note: p.note || '', cat: p.cat | 0, time: p.time || 0, deleted: false });
  }
  for (const id of Object.keys(synced)) if (!here.has(id)) ups.push({ id, deleted: true });
  if (ups.length) {
    // PostgREST pide las mismas columnas en todas las filas de un envío
    const full = ups.filter(u => !u.deleted), gone = ups.filter(u => u.deleted);
    if (full.length) await api('/rest/v1/points?on_conflict=user_id,id', { method: 'POST', body: full, prefer: 'resolution=merge-duplicates,return=minimal' });
    if (gone.length) await api('/rest/v1/points?on_conflict=user_id,id', { method: 'POST', body: gone, prefer: 'resolution=merge-duplicates,return=minimal' });
    if (session?.user?.id !== me) return;
    for (const u of full) { const p = points.find(q => q.id === u.id); if (p) synced[p.id] = pSig(p); }
    for (const u of gone) delete synced[u.id];
    store.set(sk, synced);
  }
  // 2) Bajar lo hecho en otros dispositivos
  const since = store.get('u.' + me + '.psince', null);
  let q = '/rest/v1/points?select=*&order=updated_at.asc';
  if (since) q += '&updated_at=gt.' + encodeURIComponent(new Date(new Date(since) - 60000).toISOString());
  const rows = await api(q);
  if (session?.user?.id !== me) return;
  let last = since, changed = false;
  for (const r of rows || []) {
    last = r.updated_at;
    const i = points.findIndex(p => p.id === r.id);
    if (i >= 0 && synced[r.id] !== pSig(points[i])) continue;   // cambiado aquí: manda lo de aquí
    if (r.deleted) { if (i >= 0) { points.splice(i, 1); changed = true; } delete synced[r.id]; continue; }
    const p = { id: r.id, lat: r.lat, lon: r.lon, title: r.title, note: r.note, cat: r.cat, time: +r.time };
    if (i >= 0) { if (pSig(points[i]) === pSig(p)) continue; points[i] = p; } else points.push(p);
    synced[r.id] = pSig(p); changed = true;
  }
  store.set(sk, synced);
  if (last) store.set('u.' + me + '.psince', last);
  if (changed) { store.set(pKey(), points); drawPoints(); }
}
function drawPoints() {
  pointLayer.clearLayers();
  points.forEach(p => L.marker([p.lat, p.lon], { icon: pinIcon(USER_CATS[p.cat] || USER_CATS[6], true), keyboard: false })
    .on('click', () => pointDialog(p)).addTo(pointLayer));
}
map.on('contextmenu', e => addPointDialog(e.latlng));
function addPointDialog(ll) {
  openSheet('Marcar punto', `
    <label for="pCat">Tipo</label>
    <select id="pCat">${USER_CATS.map((c, i) => `<option value="${i}">${c.l}</option>`).join('')}</select>
    <label for="pTitle">Nombre (opcional)</label><input id="pTitle" type="text" autocomplete="off">
    <label for="pNote">Nota</label><textarea id="pNote" placeholder="Estado del camino, si hay agua…"></textarea>`, [
    { label: 'Cancelar' },
    { label: 'Guardar', cls: 'main', fn: () => {
      const cat = +$('pCat').value;
      points.push({ id: uid(), lat: ll.lat, lon: ll.lng, title: $('pTitle').value.trim() || USER_CATS[cat].l, note: $('pNote').value.trim(), cat, time: Date.now() });
      savePoints();
    } }
  ]);
}
function pointDialog(p) {
  if (typeof measuring !== 'undefined' && measuring) { mPts.push([p.lat, p.lon]); drawMeasure(); return; }
  openSheet(p.title, `<p>${esc((USER_CATS[p.cat] || USER_CATS[6]).l)}</p>${p.note ? `<p>${esc(p.note)}</p>` : ''}<p><small>${coords(p.lat, p.lon)}</small></p>`, [
    { label: 'Borrar', cls: 'danger', fn: () => { points = points.filter(q => q.id !== p.id); savePoints(); } },
    { label: 'Cerrar' },
    { label: 'Ir aquí', cls: 'main', fn: () => goTo([p.lat, p.lon], p.title) }
  ]);
}

// ------------------------------------------------------------------ GPX
function parseGpx(text, fallback) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('El archivo no es un GPX válido');
  const byTag = (el, t) => [...el.getElementsByTagNameNS('*', t)];
  const pt = el => { const e = parseFloat(byTag(el, 'ele')[0]?.textContent); return [+el.getAttribute('lat'), +el.getAttribute('lon'), isNaN(e) ? null : e]; };
  const segs = [];
  byTag(doc, 'trkseg').forEach(s => segs.push(byTag(s, 'trkpt').map(pt)));
  byTag(doc, 'rte').forEach(r => segs.push(byTag(r, 'rtept').map(pt)));
  const wpts = byTag(doc, 'wpt').map(w => ({ lat: +w.getAttribute('lat'), lon: +w.getAttribute('lon'),
    name: byTag(w, 'name')[0]?.textContent?.trim() || '', desc: (byTag(w, 'desc')[0] || byTag(w, 'cmt')[0])?.textContent?.trim() || '' }));
  const nameEl = byTag(doc, 'metadata').flatMap(m => byTag(m, 'name'))[0] || byTag(doc, 'trk').flatMap(t => [...t.children].filter(c => c.localName === 'name'))[0];
  return { name: nameEl?.textContent?.trim() || fallback, segs: segs.filter(s => s.length), wpts };
}
function gpxXml(name, segs, wpts) {
  const x = s => esc(s);
  let o = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Avanzada" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>${x(name)}</name></metadata>\n`;
  for (const w of wpts) o += `<wpt lat="${w.lat}" lon="${w.lon}"><name>${x(w.name)}</name>${w.desc ? `<desc>${x(w.desc)}</desc>` : ''}</wpt>\n`;
  if (segs.length) {
    o += `<trk><name>${x(name)}</name>\n`;
    for (const s of segs) {
      o += '<trkseg>\n';
      for (const p of s) o += `<trkpt lat="${p[0]}" lon="${p[1]}">${p[2] != null ? `<ele>${p[2].toFixed(1)}</ele>` : ''}${p[3] ? `<time>${new Date(p[3]).toISOString()}</time>` : ''}</trkpt>\n`;
      o += '</trkseg>\n';
    }
    o += '</trk>\n';
  }
  return o + '</gpx>\n';
}
function stats(r) {
  let d = 0, up = 0, down = 0;
  for (const s of r.segs) {
    let ref = null;
    for (let i = 0; i < s.length; i++) {
      if (i) d += haversine(s[i - 1], s[i]);
      const e = s[i][2]; if (e == null) continue;
      if (ref == null) ref = e; else if (e - ref > 5) { up += e - ref; ref = e; } else if (ref - e > 5) { down += ref - e; ref = e; }
    }
  }
  return { d, up, down };
}
async function shareGpx(name, xml) {
  const file = new File([xml], name.replace(/[^\p{L}\p{N} ._-]/gu, '_') + '.gpx', { type: 'application/gpx+xml' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

// Rutas cargadas y recorridos grabados. Son de cada usuario: en este navegador se guardan
// como u/<id de usuario>/route/<id> y se sincronizan con Supabase (tabla routes) para
// verlas en cualquier móvil u ordenador donde entre ese usuario. Sin cobertura se guardan
// aquí y se suben al volver la conexión.
let routes = [];
const routeLayer = L.layerGroup().addTo(map);
const meId = () => session?.user?.id || '';
const rKey = id => `u/${meId()}/route/${id}`;
async function loadRoutes() {
  routes = [];
  if (!meId()) { drawRoutes(); return; }
  // Rutas de antes de la 1.0.19 (guardadas por dispositivo): pasan al primer usuario que entra
  for (const k of await kv.keys('route/')) {
    const r = await kv.get(k);
    if (r) { r.dirty = true; await kv.set(rKey(r.id), r); }
    await kv.del(k);
  }
  for (const k of await kv.keys(`u/${meId()}/route/`)) { const r = await kv.get(k); if (r && !r.deleted) routes.push(r); }
  routes.sort((a, b) => b.time - a.time);
  drawRoutes();
  syncRoutes();
}
/** changed = el contenido ha cambiado (hay que subirlo). Mostrar u ocultar no cuenta. */
async function saveRoute(r, changed = false) {
  if (changed) r.dirty = true;
  await kv.set(rKey(r.id), r);
  const i = routes.findIndex(x => x.id === r.id); if (i >= 0) routes[i] = r; else routes.unshift(r);
  drawRoutes();
  if (changed) syncRoutes();
}
async function deleteRoute(r) {
  routes = routes.filter(x => x.id !== r.id); drawRoutes();
  await kv.set(rKey(r.id), { id: r.id, kind: r.kind, name: r.name, deleted: true, dirty: true, time: r.time });
  syncRoutes();
}
let syncing = null;
function syncRoutes() {
  if (!syncing) syncing = doSync().catch(err => console.warn('Sincronización de rutas:', err)).finally(() => { syncing = null; });
  return syncing;
}
async function doSync() {
  const me = meId();
  if (!me || !navigator.onLine) return;
  // 1) Subir lo que se ha creado, cambiado o borrado aquí
  for (const k of await kv.keys(`u/${me}/route/`)) {
    const r = await kv.get(k);
    if (!r || !r.dirty) continue;
    const row = { id: r.id, kind: r.kind === 'track' ? 'track' : 'route', name: r.name || '', deleted: !!r.deleted,
      gpx: r.deleted ? '' : gpxXml(r.name, r.segs, r.wpts), created_at: new Date(r.time || Date.now()).toISOString() };
    const res = await api('/rest/v1/routes?on_conflict=user_id,id', { method: 'POST', body: row, prefer: 'resolution=merge-duplicates,return=representation' });
    if (meId() !== me) return;
    if (r.deleted) await kv.del(k);
    else { const cur = await kv.get(k); if (cur) { delete cur.dirty; cur.ts = res?.[0]?.updated_at; await kv.set(k, cur); } }
  }
  // 2) Bajar lo que se haya hecho en otros dispositivos
  const since = store.get('rsync.' + me, null);
  let q = '/rest/v1/routes?select=id,kind,name,gpx,deleted,created_at,updated_at&order=updated_at.asc';
  if (since) q += '&updated_at=gt.' + encodeURIComponent(new Date(new Date(since) - 60000).toISOString());
  const rows = await api(q);
  if (meId() !== me) return;
  let last = since, changed = false;
  for (const row of rows || []) {
    last = row.updated_at;
    const k = `u/${me}/route/${row.id}`;
    const cur = await kv.get(k);
    if (cur && cur.dirty) continue;                     // lo de aquí manda; se subirá
    if (cur && cur.ts === row.updated_at) continue;     // ya lo tengo
    if (row.deleted) { if (cur) { await kv.del(k); changed = true; } continue; }
    let g; try { g = parseGpx(row.gpx, row.name); } catch { continue; }
    await kv.set(k, { id: row.id, kind: row.kind, name: row.name || g.name, segs: g.segs, wpts: g.wpts,
      visible: cur ? !!cur.visible : false, time: new Date(row.created_at).getTime(), ts: row.updated_at });
    changed = true;
  }
  if (last) store.set('rsync.' + me, last);
  if (changed) {
    routes = [];
    for (const k of await kv.keys(`u/${me}/route/`)) { const r = await kv.get(k); if (r && !r.deleted) routes.push(r); }
    routes.sort((a, b) => b.time - a.time);
    drawRoutes();
  }
}
function drawRoutes() {
  routeLayer.clearLayers();
  for (const r of routes) {
    if (!r.visible) continue;
    const color = r.kind === 'track' ? '#9C4A27' : '#1E5AA8';
    for (const s of r.segs) if (s.length > 1) {
      L.polyline(s.map(p => [p[0], p[1]]), { color: '#fff', weight: 12, opacity: 1, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(routeLayer);
      L.polyline(s.map(p => [p[0], p[1]]), { color, weight: 7, lineCap: 'round', lineJoin: 'round' }).on('click', () => routeInfo(r)).addTo(routeLayer);
    }
    for (const w of r.wpts) L.marker([w.lat, w.lon], { icon: pinIcon(POI_STYLE.WPT), keyboard: false })
      .on('click', () => alertSheet(w.name || 'Punto de la ruta', [w.desc, coords(w.lat, w.lon)].filter(Boolean).join('\n\n'))).addTo(routeLayer);
  }
}
function fitRoute(r) {
  const ll = r.segs.flat().map(p => [p[0], p[1]]).concat(r.wpts.map(w => [w.lat, w.lon]));
  if (ll.length) leaveFollow();
  if (ll.length === 1) map.setView(ll[0], 15); else if (ll.length) map.fitBounds(ll, { padding: [40, 40] });
}
function routeInfo(r) {
  const s = stats(r);
  openSheet(r.name, `<p>Distancia: ${nf2.format(s.d / 1000)} km\nSubida: ${Math.round(s.up)} m · Bajada: ${Math.round(s.down)} m\nPuntos marcados: ${r.wpts.length}</p>`, [
    { label: 'Seguir ruta', cls: 'main', fn: () => { r.visible = true; saveRoute(r); followRoute(r, false); } },
    { label: 'Seguir al revés', fn: () => { r.visible = true; saveRoute(r); followRoute(r, true); } },
    { label: r.visible ? 'Ocultar' : 'Mostrar', fn: () => { r.visible = !r.visible; saveRoute(r); } },
    { label: 'Compartir GPX', fn: () => shareGpx(r.name, gpxXml(r.name, r.segs, r.wpts)) },
    { label: 'Borrar', cls: 'danger', fn: () => confirmSheet(`¿Borrar «${r.name}»?`, 'Se eliminará de tu cuenta, en todos tus dispositivos, y no se puede deshacer.', 'Borrar', () => deleteRoute(r)) },
    { label: 'Cerrar' }
  ]);
}
function library(kind) {
  const list = routes.filter(r => r.kind === kind);
  if (!list.length) return alertSheet(kind === 'route' ? 'Mis rutas' : 'Mis recorridos',
    kind === 'route' ? 'Aún no has cargado rutas. Usa «Importar ruta GPX».' : 'Aún no has grabado recorridos. Pulsa «● Grabar» al empezar a caminar.');
  listSheet(kind === 'route' ? 'Mis rutas' : 'Mis recorridos', list.map(r => ({
    label: r.name, sub: `${nf1.format(stats(r).d / 1000)} km${r.visible ? ' · en el mapa' : ''}`, icon: r.visible ? '◉' : '○',
    fn: () => { r.visible = true; saveRoute(r); fitRoute(r); routeInfo(r); }
  })));
}
$('fileGpx').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const g = parseGpx(await f.text(), f.name.replace(/\.gpx$/i, ''));
    if (!g.segs.some(s => s.length > 1) && !g.wpts.length) throw new Error('El archivo no tiene recorrido ni puntos');
    const r = { id: uid(), kind: 'route', name: g.name, segs: g.segs, wpts: g.wpts, visible: true, time: Date.now() };
    await saveRoute(r, true); fitRoute(r);
    status(`Ruta cargada: ${esc(r.name)} (${nf1.format(stats(r).d / 1000)} km)`, 4000);
  } catch (err) { alertSheet('No se pudo abrir', err.message || String(err)); }
});


// ------------------------------------------------------------------ guardar el mapa alrededor de tu posición
// Además de cada tesela que se ve, baja un margen alrededor de donde estás para tenerlo sin cobertura.
let lastAround = '';
async function cacheAround(lat, lon) {
  if (!autoCache || !navigator.onLine) return;
  const d = baseDef(baseKey);
  const z = Math.min(Math.max(Math.round(map.getZoom()), 14), d.max);
  const rad = Math.PI / 180;
  const tile = zz => { const n = 2 ** zz; return [Math.floor((lon + 180) / 360 * n),
    Math.floor((1 - Math.log(Math.tan(lat * rad) + 1 / Math.cos(lat * rad)) / Math.PI) / 2 * n), n]; };
  const [cx, cy] = tile(z);
  const key = `${baseKey}/${milSheet}/${z}/${cx}/${cy}`;
  if (key === lastAround) return;
  lastAround = key;
  const urls = [];
  const ring = (fn, zz, r) => { const [fx, fy, n] = tile(zz);
    for (let x = fx - r; x <= fx + r; x++) for (let y = fy - r; y <= fy + r; y++) if (x >= 0 && y >= 0 && x < n && y < n) urls.push(fn(zz, x, y)); };
  ring(d.url, z, 3);
  if (z - 1 >= 13) ring(d.url, z - 1, 2);
  if (store.get('trails', true)) ring(TRAILS.url, Math.min(z, TRAILS.max), 2);
  const cache = await caches.open(TILES);
  let i = 0;
  const worker = async () => {
    while (i < urls.length) {
      const u = urls[i++];
      try { if (!(await cache.match(u))) { const r = await fetch(u, { mode: 'cors' }); if (r.ok) await cacheTile(u, await r.blob()); } } catch {}
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  // Recuadro de lo guardado automáticamente (zona del anillo central)
  const n = 2 ** z, t2lon = x => x / n * 360 - 180, t2lat = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI;
  addZone([t2lat(cy + 4), t2lon(cx - 3), t2lat(cy - 3), t2lon(cx + 4)], [z, z], true);
}

// ------------------------------------------------------------------ posición y grabación
let me = null, meMarker = null, accCircle = null, follow = false, watchId = null;
let autoFollow = true, firstCentered = false, course = null, courseFrom = null, lastMoving = 0, lastTouch = 0, gpsT = 0;
const rec = store.get('rec', null) || { on: false, pts: [], start: 0, dist: 0, gain: 0, ref: null, alt: null, paused: false, pausedMs: 0, pauseAt: 0, gap: false };
const trackCasing = L.polyline([], { color: '#fff', weight: 12, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(map);
const trackLine = L.polyline([], { color: '#C8643B', weight: 7, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(map);
const setTrack = ll => { trackCasing.setLatLngs(ll); trackLine.setLatLngs(ll); };
let wakeLock = null, ticker = 0, lastSave = 0;

function startWatch() {
  if (watchId != null || !navigator.geolocation) return;
  watchId = navigator.geolocation.watchPosition(onPos, err => {
    if (err.code === 1) { if (sheet.hidden) alertSheet('Sin permiso de ubicación', 'Permite la ubicación para este sitio en los ajustes del navegador para ver tu posición y grabar recorridos.'); else status('Sin permiso de ubicación: actívalo en los ajustes del navegador', 5000); }
  }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 30000 });
}
function onPos(p) {
  const c = p.coords;
  me = [c.latitude, c.longitude];
  if (!meMarker) {
    accCircle = L.circle(me, { radius: c.accuracy, color: '#FF5A1F', weight: 1, fillOpacity: 0.08, interactive: false }).addTo(map);
    meMarker = L.marker(me, { icon: L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [18, 18] }), interactive: false, zIndexOffset: 1000 }).addTo(map);
  } else { meMarker.setLatLng(me); accCircle.setLatLng(me).setRadius(c.accuracy); }
  if (c.altitude != null && !rec.on) $('sAlt').textContent = Math.round(c.altitude) + ' m';
  if (c.heading != null && !isNaN(c.heading) && (c.speed || 0) > 0.8) gpsCourse = c.heading;
  trackCourse(c);
  gpsChip(c.accuracy);
  if (!firstCentered) { firstCentered = true; if (autoFollow && !mapBusy()) { if (map.getZoom() < 14) map.setView(me, 15, { animate: false }); setFollow(true); } }
  if (follow) centerAhead();
  if (rec.on) addPoint(c, p.timestamp);
  if (nav.on) navUpdate();
  cacheAround(c.latitude, c.longitude);
}
function addPoint(c, t) {
  if (rec.paused || c.accuracy > 35) return;
  const pt = [c.latitude, c.longitude, c.altitude ?? null, t];
  const last = rec.pts[rec.pts.length - 1];
  if (last) { const d = haversine(last, pt); if (d < 4) return; if (!rec.gap) rec.dist += d; rec.gap = false; }
  if (pt[2] != null) {
    rec.alt = pt[2];
    if (rec.ref == null) rec.ref = pt[2];
    else if (pt[2] - rec.ref > 6) { rec.gain += pt[2] - rec.ref; rec.ref = pt[2]; }
    else if (rec.ref - pt[2] > 6) rec.ref = pt[2];
  }
  rec.pts.push(pt);
  trackCasing.addLatLng([pt[0], pt[1]]); trackLine.addLatLng([pt[0], pt[1]]);
  if (Date.now() - lastSave > 10000) { store.set('rec', rec); lastSave = Date.now(); }
  drawStats();
}
// Hacia dónde vas: el rumbo del GPS o, si no lo da, lo que has avanzado
function trackCourse(c) {
  if ((c.speed || 0) > 0.8) { lastMoving = Date.now(); if (c.heading != null && !isNaN(c.heading)) course = c.heading; }
  if (!courseFrom) { courseFrom = { p: me, t: Date.now() }; return; }
  if (haversine(courseFrom.p, me) > Math.max(10, c.accuracy || 10)) {
    if ((c.heading == null || isNaN(c.heading)) && Date.now() - courseFrom.t < 60000) { lastMoving = Date.now(); course = bearing(courseFrom.p, me); }
    courseFrom = { p: me, t: Date.now() };
  }
}
const moving = () => Date.now() - lastMoving < 6000;
const mapBusy = () => placing || measuring || selecting || !sheet.hidden;
// Centra el mapa dejando más terreno a la vista por delante de ti
function centerAhead() {
  if (!me || mapBusy()) return;
  const z = map.getZoom(), s = map.getSize();
  let p = map.project(me, z);
  if (course != null) p = p.add([Math.sin(course * toRad) * s.x * 0.22, -Math.cos(course * toRad) * s.y * 0.22]);
  map.panTo(map.unproject(p, z), { animate: true });
}
// Señal del GPS: verde hasta 10 m, naranja hasta 25 m, rojo si es peor o no hay señal
function gpsChip(acc) {
  const el = $('gpsAcc'); el.hidden = false;
  el.className = 'gps ' + (acc == null || acc > 25 ? 'mal' : acc > 10 ? 'med' : 'bien');
  el.textContent = acc == null ? 'GPS sin señal' : `GPS ±${Math.round(acc)} m`;
  clearTimeout(gpsT); if (acc != null) gpsT = setTimeout(() => gpsChip(null), 60000);
}
function setFollow(on) { follow = on; $('bLocate').classList.toggle('follow', on); if (on) { autoFollow = true; centerAhead(); } }
// Ir a ver otro sitio: el mapa se queda ahí hasta que pulses ◎
function leaveFollow() { autoFollow = false; setFollow(false); }
map.on('dragstart', () => setFollow(false));
for (const ev of ['pointerdown', 'pointerup', 'wheel']) map.getContainer().addEventListener(ev, () => { lastTouch = Date.now(); }, { passive: true });
map.on('zoomend', () => { if (follow) centerAhead(); });
// Si moviste el mapa con el dedo y sigues en marcha, a los 15 segundos vuelve a ti
setInterval(() => { if (autoFollow && !follow && me && moving() && !mapBusy() && Date.now() - lastTouch > 15000) setFollow(true); }, 2000);
$('bLocate').addEventListener('click', () => {
  startWatch();
  if (!me) { status('Buscando señal GPS…', 3000); setFollow(true); return; }
  if (map.getZoom() < 14) map.setView(me, 15, { animate: false });
  setFollow(true);
});

const recElapsed = () => Date.now() - rec.start - (rec.pausedMs || 0) - (rec.paused ? Date.now() - rec.pauseAt : 0);
function togglePause() {
  if (!rec.on) return;
  if (rec.paused) { rec.pausedMs = (rec.pausedMs || 0) + Date.now() - rec.pauseAt; rec.paused = false; rec.gap = true; status('Grabación reanudada', 2500); }
  else { rec.paused = true; rec.pauseAt = Date.now(); status('Grabación en pausa', 2500); }
  store.set('rec', rec); drawStats();
}
$('bPause').addEventListener('click', togglePause);
function backtrack() {
  if (!rec.pts.length) return status('Aún no hay recorrido grabado', 3000);
  const path = rec.pts.slice().reverse().map(p => [p[0], p[1]]);
  if (me) path.unshift(me);
  if (path.length < 2) return status('Aún no hay recorrido grabado', 3000);
  startNav(path, 'Volver por el mismo camino', true, path[path.length - 1]);
}
function recMenu() {
  listSheet('Grabación', [
    { label: rec.paused ? 'Reanudar' : 'Pausar', sub: rec.paused ? 'Seguir grabando' : 'Para el tiempo y no apunta puntos', icon: rec.paused ? '▶' : '❚❚', color: '#E65100', fn: togglePause },
    { label: 'Volver por el mismo camino', sub: 'Te guía de vuelta por donde has venido', icon: '↩', color: '#7A2E8E', fn: backtrack },
    { label: 'Terminar y guardar', icon: '■', color: '#2F5D46', fn: stopDialog }
  ]);
}
const fmtTime = ms => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 3600)}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
function drawStats() {
  const b = $('bRec');
  if (rec.on) {
    $('sDist').textContent = nf2.format(rec.dist / 1000) + ' km';
    $('sTime').textContent = fmtTime(recElapsed());
    $('sGain').textContent = Math.round(rec.gain) + ' m';
    $('sAlt').textContent = rec.alt == null ? '—' : Math.round(rec.alt) + ' m';
    b.textContent = '■ Parar'; b.classList.add('on');
    document.querySelector('.panel').classList.add('recording');
    $('bPause').hidden = false; $('bPause').textContent = rec.paused ? '▶' : '❚❚'; $('bPause').classList.toggle('paused', !!rec.paused);
    $('sTime').classList.toggle('blink', !!rec.paused);
    bigClock.hidden = false; bigClock.classList.toggle('blink', !!rec.paused);
    bigClock.innerHTML = `<small>${rec.act ? (rec.act.kind === 'bike' ? 'Bici' : 'Marcha') + ' · Instrucción' : 'Grabando'}</small><b>${fmtTime(recElapsed())}</b><span>${nf2.format(rec.dist / 1000)} km</span>`;
  } else {
    bigClock.hidden = true;
    document.querySelector('.panel').classList.remove('recording');
    $('bPause').hidden = true; $('sTime').classList.remove('blink');
    $('sDist').textContent = $('sTime').textContent = $('sGain').textContent = '—';
    b.textContent = '● Grabar'; b.classList.remove('on');
  }
}
async function keepAwake() {
  try { if ('wakeLock' in navigator && rec.on && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); else store.set('rec', rec); });

function startRec() {
  Object.assign(rec, { on: true, pts: [], start: Date.now(), dist: 0, gain: 0, ref: null, alt: null, paused: false, pausedMs: 0, pauseAt: 0, gap: false });
  setTrack([]);
  store.set('rec', rec);
  startWatch(); setFollow(true); keepAwake();
  if (!home && me) { home = { lat: me[0], lon: me[1], t: Date.now() }; store.set('home', home); drawHome(); }
  clearInterval(ticker); ticker = setInterval(drawStats, 1000);
  drawStats();
  status('Grabando. Deja la pantalla encendida mientras caminas.', 4000);
}
// Reloj grande mientras se graba (toca para el menú de grabación)
const bigClock = Object.assign(document.createElement('button'), { id: 'bigClock', hidden: true, type: 'button' });
document.body.appendChild(bigClock);
bigClock.addEventListener('click', () => rec.on && recMenu());
// Marcha o bici empezada desde Instrucción
function startInstr() {
  const p = store.get('instrPending', null);
  if (!p || !session) return;
  store.set('instrPending', null);
  if (!rec.on) startRec();
  rec.act = p; store.set('rec', rec); drawStats();
  status(`${p.kind === 'bike' ? 'Bici' : 'Marcha'} para Instrucción: grabando. Al terminar pulsa «■ Parar» y se apunta sola.`, 6000);
}
async function flushInstr() {
  const out = store.get('instrOut', []);
  if (!out.length || !session) return !out.length;
  try {
    const u = await api('/auth/v1/user');
    const inbox = (u && u.user_metadata && u.user_metadata.instruccion_inbox) || [];
    await api('/auth/v1/user', { method: 'PUT', body: { data: { instruccion_inbox: inbox.concat(out) } } });
    store.set('instrOut', []); return true;
  } catch { return false; }
}
async function sendInstr(act, min, km, gain) {
  const out = store.get('instrOut', []);
  out.push({ id: 'w' + uid(), kind: act.kind, d: act.d || new Date().toISOString().slice(0, 10), min, km: Math.round(km * 10) / 10, gain, src: 'avanzada-web' });
  store.set('instrOut', out);
  const ok = await flushInstr(), lbl = act.kind === 'bike' ? 'Bici' : 'Marcha';
  openSheet(ok ? `${lbl} apuntada en Instrucción ✓` : `${lbl} guardada`,
    `<p><b>${min} min</b> · ${nf2.format(km)} km · ${gain} m de desnivel</p><p class="soft">${ok ? 'El Sargento ya la tiene en tu semana.' : 'Se apuntará en Instrucción en cuanto tengas cobertura.'}</p>`,
    [{ label: 'Quedarme aquí' }, { label: 'Volver a Instrucción', cls: 'main', fn: () => { location.href = INSTR_URL; } }]);
}
function defaultName(t) {
  return 'Recorrido ' + new Date(t).toLocaleString('es-ES', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function stopDialog() {
  openSheet('Terminar recorrido', `<p>${nf2.format(rec.dist / 1000)} km · ${fmtTime(recElapsed())}</p>
    <label for="rName">Nombre</label><input id="rName" type="text" value="${esc(defaultName(rec.start))}">`, [
    { label: 'Descartar', cls: 'danger', fn: () => confirmSheet('¿Descartar el recorrido?', 'Se perderá lo grabado.', 'Descartar', () => finishRec(null)) },
    { label: 'Seguir grabando' },
    { label: 'Guardar', cls: 'main', fn: () => finishRec($('rName').value.trim() || defaultName(rec.start)) }
  ]);
}
async function finishRec(name) {
  const pts = rec.pts.slice();
  const act = rec.act, actMin = Math.floor(recElapsed() / 60000), actKm = rec.dist / 1000, actGain = Math.round(rec.gain);
  rec.act = null;
  if (act && name != null && actMin >= 1) sendInstr(act, actMin, actKm, actGain);
  rec.on = false; rec.pts = [];
  store.set('rec', null);
  clearInterval(ticker);
  try { wakeLock && (await wakeLock.release()); } catch {}
  wakeLock = null;
  setTrack([]);
  drawStats();
  if (name == null) return;
  if (pts.length < 2) { status('Recorrido demasiado corto: no se ha guardado', 4000); return; }
  await saveRoute({ id: uid(), kind: 'track', name, segs: [pts], wpts: [], visible: true, time: Date.now() }, true);
  status('Recorrido guardado ✓', 3000);
}
$('bRec').addEventListener('click', () => rec.on ? recMenu() : startRec());

// Si se cerró la app en mitad de una grabación, se continúa
if (rec.on) {
  setTrack(rec.pts.map(p => [p[0], p[1]]));
  startWatch(); keepAwake();
  ticker = setInterval(drawStats, 1000);
  status('Continúa la grabación que tenías en marcha', 4000);
}
drawStats();


// ------------------------------------------------------------------ usuarios (Supabase)
const SUPA = 'https://gnhwgcsafiugqzkexblj.supabase.co';
const SUPA_KEY = 'sb_publishable_YuSfwgApmlm0xcBwTAvN_Q_8KMisif4';
let session = store.get('session', null);   // {access_token, refresh_token, expires_at, user:{id,email}}
let profile = store.get('profile', null);    // {role, approved, name, email}

async function authFetch(path, body) {
  const r = await fetch(SUPA + path, { method: 'POST', headers: { apikey: SUPA_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error_description || j.msg || j.message || 'Error ' + r.status); e.status = r.status; throw e; }
  return j;
}
function saveSession(j) {
  session = { access_token: j.access_token, refresh_token: j.refresh_token,
    expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600), user: { id: j.user.id, email: j.user.email } };
  store.set('session', session);
}
async function ensureFresh() {
  if (!session) throw new Error('Sin sesión');
  if (session.expires_at - 60 > Date.now() / 1000) return;
  saveSession(await authFetch('/auth/v1/token?grant_type=refresh_token', { refresh_token: session.refresh_token }));
}
async function api(path, { method = 'GET', body, prefer } = {}) {
  await ensureFresh();
  const h = { apikey: SUPA_KEY, Authorization: 'Bearer ' + session.access_token, 'Content-Type': 'application/json' };
  if (prefer) h.Prefer = prefer;
  const r = await fetch(SUPA + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch {}
  if (!r.ok) throw new Error((j && (j.message || j.msg || j.error_description)) || 'Error ' + r.status);
  return j;
}
const rpc = (fn, args) => api('/rest/v1/rpc/' + fn, { method: 'POST', body: args || {} });

async function loadProfile() {
  const rows = await api('/rest/v1/profiles?select=*&id=eq.' + session.user.id);
  profile = rows && rows[0] ? rows[0] : null;
  store.set('profile', profile);
  return profile;
}
function logout(msg) {
  const s = session; session = null; profile = null; requests = [];
  store.set('session', null); store.set('profile', null);
  routes = []; drawRoutes(); points = []; drawPoints();   // rutas y puntos son de cada usuario: fuera del mapa al salir
  if (s) fetch(SUPA + '/auth/v1/logout', { method: 'POST', headers: { apikey: SUPA_KEY, Authorization: 'Bearer ' + s.access_token } }).catch(() => {});
  showLogin(msg);
}
function showLogin(msg) {
  closeSheet(); askMode(false);
  $('login').hidden = false; $('lMsg').textContent = msg || '';
  setTimeout(() => { if (!$('loginForm').hidden) $('lEmail').focus(); }, 50);
  window.TrincheraCuenta?.welcome('avanzada', () => askMode(true));
}
$('lVer').textContent = 'Versión ' + APP_VERSION;
$('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('lBtn'); btn.disabled = true; btn.textContent = 'Entrando…'; $('lMsg').textContent = '';
  try {
    saveSession(await authFetch('/auth/v1/token?grant_type=password', { email: $('lEmail').value.trim(), password: $('lPass').value }));
    const st = await rpc('apps_status').catch(() => null);   // revisa también la prueba de 30 días
    const p = await loadProfile();
    if (!p || !p.approved) {
      if (st && st.prueba_terminada) logout(TRIAL_OVER);
      else if (st && st.rancho && !st.avanzada_suspendida) offerAvanzada();
      else logout(st && st.avanzada_suspendida ? 'Tu acceso a Avanzada está suspendido. Habla con el administrador.' : 'Tu cuenta no tiene acceso. Pídeselo al administrador.');
    }
    else { $('login').hidden = true; $('lPass').value = ''; rpc('touch').catch(() => {}); loadAvatar(); checkRequests(); novedades(); startInstr(); flushInstr(); loadRoutes(); loadPoints(); refreshPois();
      status(st && st.dias_prueba != null && st.dias_prueba <= 7 ? `Hola${p.name ? ', ' + esc(p.name) : ''} 👋 · te ${st.dias_prueba === 1 ? 'queda 1 día' : `quedan ${st.dias_prueba} días`} de prueba` : `Hola${p.name ? ', ' + esc(p.name) : ''} 👋`, 4000); }
  } catch (err) {
    $('lMsg').textContent = !navigator.onLine ? 'Sin conexión. La primera vez necesitas internet para entrar.'
      : /invalid/i.test(err.message) ? 'Correo o contraseña incorrectos.' : err.message;
  }
  btn.disabled = false; btn.textContent = 'Entrar';
});
// Quien ya usa Rancho puede activarse Avanzada con un botón (misma cuenta)
const RANCHO_URL = 'https://dumascougar.github.io/rancho/';
function offerAvanzada() {
  openSheet('¡Ya tienes Rancho!', '<p>Con tu misma cuenta puedes usar también <b>Avanzada</b>: rutas a pie y en 4x4, mapas sin conexión y vuelta a casa con flecha.</p>', [
    { label: 'Ahora no', fn: () => logout() },
    { label: 'Activar Avanzada', cls: 'main', fn: async () => {
      try { await rpc('avanzada_self_join'); const p = await loadProfile();
        if (!p || !p.approved) throw new Error('No se pudo activar');
        $('login').hidden = true; $('lPass').value = ''; rpc('touch').catch(() => {}); loadAvatar(); loadRoutes(); loadPoints(); refreshPois(); status('¡Bienvenido a Avanzada! 🧭', 3000);
      } catch (err) { logout(err.message); }
    } }
  ]);
}
async function openRancho() {
  try {
    const st = await rpc('apps_status');
    if (!st.rancho) await rpc('rancho_self_join');
    window.open(RANCHO_URL, '_blank', 'noopener');
  } catch (err) { status(!navigator.onLine ? 'Necesitas conexión para abrir Rancho' : esc(err.message), 5000); }
}
// Apps de la familia Trinchera que el usuario aún no tiene: aviso automático (rancho/familia/apps.json)
const INSTR_URL = 'https://dumascougar.github.io/instruccion/';
function novedades() {
  if (!window.TrincheraNovedades || !session) return;
  TrincheraNovedades.check({ current: 'avanzada', user: session.user.id,
    has: async () => {
      const st = await rpc('apps_status');
      const u = await api('/auth/v1/user').catch(() => null);
      return { avanzada: true, rancho: !!st.rancho, instruccion: !!(u && u.user_metadata && u.user_metadata.instruccion && u.user_metadata.instruccion.profile) };
    },
    open: app => app.id === 'rancho' ? openRancho() : window.open(app.url || INSTR_URL, '_blank', 'noopener') });
}
// Pedir acceso sin tener cuenta: la solicitud le llega al administrador (tabla access_requests)
function askMode(on) {
  $('loginForm').hidden = on; $('askForm').hidden = !on; $('askDone').hidden = true; $('aMsg').textContent = '';
  if (on) { if (!$('aEmail').value) $('aEmail').value = $('lEmail').value.trim(); $('login').scrollTop = $('askForm').offsetTop - 20; setTimeout(() => $('aName').focus(), 50); }
}
$('askBtn').addEventListener('click', () => askMode(true));
$('aBack').addEventListener('click', () => askMode(false));
$('aDoneBack').addEventListener('click', () => askMode(false));
$('askForm').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('aBtn'), uses = [...document.querySelectorAll('#aUses input:checked')].map(x => x.value).join(', ');
  btn.disabled = true; btn.textContent = 'Enviando…'; $('aMsg').textContent = '';
  try {
    const r = await fetch(SUPA + '/rest/v1/rpc/request_access', { method: 'POST', headers: { apikey: SUPA_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_name: $('aName').value, p_email: $('aEmail').value, p_phone: $('aPhone').value, p_uses: uses, p_device: $('aDevice').value, p_message: $('aText').value }) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(r.status === 404 ? 'Las solicitudes todavía no están activadas. Inténtalo más tarde.' : j.message || 'Error ' + r.status); }
    $('aDoneMail').textContent = $('aEmail').value.trim();
    $('askForm').reset(); $('askForm').hidden = true; $('askDone').hidden = false;
  } catch (err) { $('aMsg').textContent = !navigator.onLine || err instanceof TypeError ? 'Sin conexión. Necesitas internet para enviar la solicitud.' : err.message; }
  btn.disabled = false; btn.textContent = 'Enviar solicitud';
});
// Comprueba en segundo plano que la cuenta sigue activa. Sin cobertura, se sigue usando.
async function verifyAccess() {
  if (!session) return showLogin();
  if (!navigator.onLine) return;
  try {
    await rpc('touch').catch(() => {});   // revisa también la prueba de 30 días
    const p = await loadProfile();
    if (!p || !p.approved) {
      const st = await rpc('apps_status').catch(() => null);
      return logout(st && st.prueba_terminada ? TRIAL_OVER : 'Tu acceso a Avanzada se ha retirado. Habla con el administrador.');
    }
    rpc('apps_status').then(st => { trialDays = st?.dias_prueba ?? null; }).catch(() => {});
    checkRequests(); novedades(); startInstr(); flushInstr(); loadAvatar();
  } catch (err) {
    if (/refresh|invalid|expired|not found|JWT/i.test(err.message)) logout('Tu sesión ha caducado. Vuelve a entrar.');
  }
}
const isAdmin = () => !!(profile && profile.approved && profile.role === 'admin');

// ---- mi avatar: el dibujo es común a la familia (rancho/familia/avatar.js) y va en la cuenta; aquí lleva el equipo de explorador
const avKey = () => 'avatar.' + (session?.user?.id || 'x');
function paintMe() { if (session && window.Avatar) $('meBtn').innerHTML = Avatar.mine(store.get(avKey(), null), session.user.id, 'avanzada'); }
async function loadAvatar() {
  paintMe(); if (!session || !navigator.onLine || !window.Avatar) return;
  try { const u = await api('/auth/v1/user'); if (!session || u?.id !== session.user.id) return; store.set(avKey(), Avatar.from(u)); paintMe(); } catch {}
}
function avatarSheet() {
  Avatar.edit({ app: 'avanzada', id: session.user.id, state: store.get(avKey(), null), sheet: (t, html) => { openSheet(t, html); return $('sheetBody'); }, close: closeSheet, toast: t => status(esc(t), 3000),
    save: async st => {
      const next = await Avatar.store(st, 'avanzada', () => api('/auth/v1/user'), data => api('/auth/v1/user', { method: 'PUT', body: { data } }));
      store.set(avKey(), next); paintMe();
      rpc('instr_set_avatar', { p_avatar: next.c }).catch(() => {});   // para su unidad de Instrucción, si la tiene
    } });
}
$('meBtn').onclick = () => accountSheet();
paintMe();
// «Mi cuenta» es común a toda la familia (rancho/familia/cuenta.js); aquí solo va lo particular de Avanzada
function accountSheet() {
  TrincheraCuenta.open({
    app: 'avanzada', version: APP_VERSION, versionKey: 'web', name: profile?.name, email: session?.user?.email, admin: isAdmin(), requests: requests.length, trialDays,
    own: [
      { icon: '🙂', label: 'Mi avatar', fn: avatarSheet },
      { icon: '🔔', label: 'Fuera de ruta', sub: `a ${store.get('offRoute', 30)} m`, fn: offRouteSheet },
      { icon: '🗺️', label: 'Mapas', sub: 'guardados', fn: storageInfo },
      { icon: 'ℹ️', label: 'Ayuda', fn: () => alertSheet('Avanzada ' + APP_VERSION, HELP) },
    ],
    sheet: (t, html) => { openSheet(t, html); return $('sheetBody'); }, close: closeSheet, users: adminPanel,
    openApp: id => id === 'rancho' ? openRancho() : window.open(INSTR_URL, '_blank', 'noopener'),
    password: async pw => { await ensureFresh();
      const r = await fetch(SUPA + '/auth/v1/user', { method: 'PUT', headers: { apikey: SUPA_KEY, Authorization: 'Bearer ' + session.access_token, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.msg || j.message || 'Error ' + r.status); } },
    confirm: confirmSheet, logout: () => logout(), toast: t => status(esc(t), 3000),
  });
}
let trialDays = null;

// ------------------------------------------------------------------ panel de administración
const ago = t => { if (!t) return 'nunca'; const m = (Date.now() - new Date(t)) / 60000;
  return m < 2 ? 'ahora' : m < 60 ? `hace ${Math.round(m)} min` : m < 1440 ? `hace ${Math.round(m / 60)} h` : new Date(t).toLocaleDateString('es-ES'); };
let requests = [];
const loadRequests = async () => (requests = await api('/rest/v1/access_requests?select=*&order=created_at.asc') || []);
const nReq = n => n === 1 ? '1 persona pide acceso' : `${n} personas piden acceso`;
/** Al abrir la app, avisa al administrador si hay solicitudes que no ha visto. */
const TRIAL_OVER = 'Tu prueba de 30 días ha terminado. Ya hemos avisado al administrador para que te dé más tiempo.';
// Pruebas de 30 días: avisa al administrador de quién ha terminado y le deja decidir
async function checkTrials() {
  if (!isAdmin() || !sheet.hidden) return;
  let list = []; try { list = await rpc('admin_trials') || []; } catch { return; }
  const pend = list.filter(t => t.expired && !t.reviewed);
  const key = pend.map(t => t.id).sort().join(',') + '|' + new Date().toDateString();
  if (pend.length && store.get('trialSeen', '') !== key) { store.set('trialSeen', key); openSheet(pend.length === 1 ? 'Una prueba de 30 días ha terminado' : `${pend.length} pruebas de 30 días han terminado`, `<p>${esc(pend.map(t => '· ' + (t.name || t.email)).join('\n'))}</p>`, [{ label: 'Más tarde' }, { label: 'Ver usuarios', cls: 'main', fn: adminPanel }]); }
}
function trialsSheet(pend) {
  openSheet(pend.length === 1 ? 'Una prueba ha terminado' : `${pend.length} pruebas han terminado`, '<p>Sus 30 días se acabaron y están bloqueados en Avanzada, Rancho e Instrucción. Decide qué hacer con cada uno:</p>', [{ label: 'Más tarde' }]);
  $('sheetBody').insertAdjacentHTML('beforeend', `<div class="list">${pend.map((t, i) => `<button data-t="${i}"><span class="ic" style="background:#C8553D">⏳</span><span class="tx">${esc(t.name || t.email)}<small>${esc(t.email)} · ${esc((t.apps || []).map(a => ({ avanzada: 'Avanzada', rancho: 'Rancho', instruccion: 'Instrucción' })[a] || a).join(', ') || 'sin apps')}</small></span></button>`).join('')}</div>`);
  $('sheetBody').querySelectorAll('[data-t]').forEach(b => b.onclick = () => trialSheet(pend[b.dataset.t], pend));
}
function trialSheet(t, pend) {
  const done = msg => { status(msg, 3000); const rest = (pend || []).filter(x => x.id !== t.id); rest.length ? trialsSheet(rest) : closeSheet(); };
  openSheet(t.name || t.email, `<p>${esc(t.email)}\nTenía: ${esc((t.apps || []).map(a => ({ avanzada: 'Avanzada', rancho: 'Rancho', instruccion: 'Instrucción' })[a] || a).join(', ') || '—')}</p>`, [
    { label: 'Dejar bloqueado', cls: 'danger', fn: async () => { try { await rpc('admin_trial_dismiss', { uid: t.id }); done('Se queda bloqueado'); } catch (err) { status('Error: ' + esc(err.message), 5000); } } },
    { label: '30 días más', fn: async () => { try { await rpc('admin_extend', { uid: t.id, p_days: 30 }); done('Desbloqueado 30 días ✓'); } catch (err) { status('Error: ' + esc(err.message), 5000); } } },
    { label: 'Para siempre', cls: 'main', fn: async () => { try { await rpc('admin_extend', { uid: t.id, p_days: null }); done('Desbloqueado para siempre ✓'); } catch (err) { status('Error: ' + esc(err.message), 5000); } } }
  ]);
}
async function allTrialsSheet() {
  let list = []; try { list = await rpc('admin_trials') || []; } catch (err) { return status('Error: ' + esc(err.message), 5000); }
  if (!list.length) return openSheet('Pruebas de 30 días', '<p>Nadie está de prueba. Las cuentas nuevas tendrán 30 días.</p>', [{ label: 'Cerrar', cls: 'main' }]);
  listSheet('Pruebas de 30 días', list.map(t => ({ label: t.name || t.email, sub: t.expired ? (t.reviewed ? 'Bloqueado' : 'Prueba terminada') : `Le ${t.dias === 1 ? 'queda 1 día' : `quedan ${t.dias} días`}`,
    icon: t.expired ? '⏳' : '✓', color: t.expired ? '#C8553D' : '#5E7A3E', fn: () => trialSheet(t) })));
}
async function checkRequests() {
  if (!isAdmin()) return;
  checkTrials();
  try { await loadRequests(); } catch { return; }
  const last = requests.length ? requests[requests.length - 1].created_at : '';
  if (!last || last <= store.get('reqSeen', '') || !sheet.hidden) return;
  store.set('reqSeen', last);
  openSheet(nReq(requests.length), `<p>${esc(requests.slice(-4).map(q => '· ' + q.name).join('\n'))}</p>`, [{ label: 'Más tarde' }, { label: 'Ver', cls: 'main', fn: requestsSheet }]);
}
async function requestsSheet() {
  openSheet('Solicitudes de acceso', '<p>Cargando…</p>', [{ label: 'Volver', fn: adminPanel }]);
  try { await loadRequests(); } catch (err) { return alertSheet('Solicitudes de acceso', 'No se pudieron cargar: ' + err.message); }
  if (!requests.length) return openSheet('Solicitudes de acceso', '<p>No hay ninguna pendiente.</p>', [{ label: 'Volver', cls: 'main', fn: adminPanel }]);
  listSheet('Solicitudes de acceso', requests.map(q => ({ label: q.name, sub: [q.email, q.uses, ago(q.created_at)].filter(Boolean).join(' · '), icon: '✉', color: '#FF5A1F', fn: () => requestSheet(q) })), [{ label: 'Volver', fn: adminPanel }]);
}
const delRequest = q => api('/rest/v1/access_requests?id=eq.' + q.id, { method: 'DELETE', prefer: 'return=minimal' });
function requestSheet(q) {
  const row = (k, v) => v ? `<p><small>${k}</small>\n<b>${esc(v)}</b></p>` : '';
  openSheet(q.name, row('Correo', q.email) + row('Teléfono', q.phone) + row('La usaría para', q.uses) + row('Dispositivo', q.device) + row('Mensaje', q.message) + row('Enviada', new Date(q.created_at).toLocaleString('es-ES')), [
    { label: 'Volver', fn: requestsSheet },
    { label: 'Descartar', cls: 'danger', fn: () => confirmSheet(`¿Descartar a ${q.name}?`, 'Se borra la solicitud y sus datos. No se le avisa.', 'Descartar', async () => {
      try { await delRequest(q); status('Solicitud descartada', 3000); requestsSheet(); } catch (err) { status('Error: ' + esc(err.message), 5000); } }) },
    { label: 'Dar acceso', cls: 'main', fn: () => newUserSheet(q) }
  ]);
}
const randomPass = () => { const c = 'abcdefghjkmnpqrstuvwxyz23456789'; return [...crypto.getRandomValues(new Uint32Array(10))].map(x => c[x % c.length]).join(''); };
/** Tras dar acceso: los datos para entrar, listos para mandárselos. */
function credentialsSheet(q, email, pw) {
  const txt = `Hola, ${q.name}. Ya tienes acceso a Avanzada.\n\nEntra en ${location.origin + location.pathname}\nUsuario: ${email}\nContraseña: ${pw}\n\nCámbiala al entrar, en Menú → Mi cuenta.`;
  openSheet('Acceso creado', `<p>Mándale sus datos para entrar:</p><textarea id="credT" rows="9" readonly>${esc(txt)}</textarea>`, [
    { label: 'Hecho', fn: adminPanel },
    { label: 'Copiar', keep: true, fn: async () => { try { await navigator.clipboard.writeText(txt); } catch { $('credT').select(); document.execCommand('copy'); } status('Copiado ✓', 2000); } },
    { label: navigator.share ? 'Enviar' : 'Enviar por correo', cls: 'main', keep: true, fn: () => navigator.share ? navigator.share({ text: txt }).catch(() => {})
      : location.href = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent('Tu acceso a Avanzada')}&body=${encodeURIComponent(txt)}` }
  ]);
}
// Panel de usuarios común con Rancho (el mismo en las dos apps)
function adminPanel() {
  closeSheet();
  if (!navigator.onLine) return alertSheet('Sin conexión', 'El panel de usuarios necesita internet.');
  if (document.getElementById('usersFrame')) return;
  const f = document.createElement('iframe');
  f.id = 'usersFrame'; f.src = 'https://dumascougar.github.io/rancho/usuarios.html?app=avanzada&v=' + APP_VERSION; f.title = 'Usuarios';
  f.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;z-index:3000;background:#FBF7EF';
  document.body.appendChild(f);
}
addEventListener('message', e => {
  if (e.origin !== location.origin) return;
  if (e.data?.type === 'usuarios-close') { document.getElementById('usersFrame')?.remove(); session = store.get('session', session); }
  if (e.data?.type === 'usuarios-changed' || e.data?.type === 'usuarios-session') session = store.get('session', session);
});
async function adminPanelOld() {
  if (!navigator.onLine) return alertSheet('Sin conexión', 'El panel de usuarios necesita internet.');
  openSheet('Usuarios', '<p>Cargando…</p>', [{ label: 'Cerrar' }]);
  let users;
  try { users = await api('/rest/v1/profiles?select=*&order=created_at.asc'); }
  catch (err) { return alertSheet('Usuarios', 'No se pudo cargar la lista: ' + err.message); }
  try { await loadRequests(); } catch { requests = []; }
  const active = users.filter(u => u.approved).length;
  openSheet('Usuarios', `<p>${users.length} usuarios · ${active} activos · ${users.length - active} suspendidos</p>${requests.length ? `<button id="reqB" class="reqb">✉ ${nReq(requests.length)}<span>Ver ›</span></button>` : ''}<div class="users">` + users.map((u, i) => `
    <button class="user" data-i="${i}"><b>${esc(u.name || u.email)}</b><small>${esc(u.email)} · última conexión: ${ago(u.last_seen)}</small>
    <span class="tag ${u.approved ? '' : 'off'}">${u.approved ? 'Activo' : 'Suspendido'}</span>${u.role === 'admin' ? '<span class="tag adm">Administrador</span>' : ''}${u.id === session.user.id ? '<span class="tag">Tú</span>' : ''}</button>`).join('') + '</div>',
  [{ label: 'Cerrar' }, { label: 'Nuevo usuario', cls: 'main', fn: () => newUserSheet() }]);
  $('reqB')?.addEventListener('click', requestsSheet);
  $('sheetBody').querySelectorAll('.user').forEach(b => b.addEventListener('click', () => userSheet(users[+b.dataset.i])));
}
function newUserSheet(q) {
  openSheet(q ? 'Dar acceso' : 'Nuevo usuario', `
    <label for="uName">Nombre</label><input id="uName" type="text" autocomplete="off" value="${esc(q?.name || '')}">
    <label for="uEmail">Correo (será su usuario)</label><input id="uEmail" type="text" inputmode="email" autocomplete="off" autocapitalize="off" value="${esc(q?.email || '')}">
    <label for="uPass">Contraseña inicial</label><input id="uPass" type="text" autocomplete="new-password" placeholder="Mínimo 6 caracteres" value="${q ? randomPass() : ''}">
    <label class="check"><input id="uAdmin" type="checkbox"> Administrador (puede gestionar usuarios)</label>`, [
    { label: 'Cancelar', fn: q ? requestsSheet : adminPanel },
    { label: 'Crear', cls: 'main', keep: true, fn: async () => {
      const email = $('uEmail').value.trim(), pw = $('uPass').value;
      if (!/^\S+@\S+\.\S+$/.test(email)) return status('Escribe un correo válido', 3000);
      if (pw.length < 6) return status('La contraseña debe tener al menos 6 caracteres', 3000);
      try { await rpc('admin_create_user', { p_email: email, p_password: pw, p_name: $('uName').value.trim(), p_admin: $('uAdmin').checked });
        if (q) { await delRequest(q).catch(() => {}); return credentialsSheet(q, email, pw); }
        status(`Usuario creado ✓ Dale su correo y contraseña`, 4000); adminPanel();
      } catch (err) { status('No se pudo crear: ' + esc(err.message), 5000); }
    } }
  ]);
}
function userSheet(u) {
  const me = u.id === session.user.id;
  const act = (fn, ok) => async () => { try { await fn(); status(ok, 3000); adminPanel(); } catch (err) { status('Error: ' + esc(err.message), 5000); } };
  const patch = body => api('/rest/v1/profiles?id=eq.' + u.id, { method: 'PATCH', body, prefer: 'return=minimal' });
  listSheet(u.name || u.email, [
    ...(me ? [] : [{ label: u.approved ? 'Suspender' : 'Reactivar', sub: u.approved ? 'No podrá entrar hasta que lo reactives' : 'Vuelve a tener acceso', icon: u.approved ? '⏸' : '▶', fn: act(() => patch({ approved: !u.approved }), u.approved ? 'Usuario suspendido' : 'Usuario reactivado ✓') }]),
    ...(me ? [] : [{ label: u.role === 'admin' ? 'Quitar administrador' : 'Hacer administrador', icon: '★', fn: act(() => patch({ role: u.role === 'admin' ? 'user' : 'admin' }), 'Rol cambiado ✓') }]),
    { label: 'Cambiar nombre', icon: '✎', fn: () => openSheet('Cambiar nombre', `<label for="eName">Nombre</label><input id="eName" type="text" value="${esc(u.name || '')}">`, [
      { label: 'Cancelar', fn: adminPanel }, { label: 'Guardar', cls: 'main', fn: act(() => patch({ name: $('eName').value.trim() }), 'Nombre guardado ✓') }]) },
    { label: 'Poner contraseña nueva', icon: '🔑', fn: () => openSheet('Contraseña nueva', `<p>${esc(u.email)}</p><label for="ePass">Contraseña</label><input id="ePass" type="text" autocomplete="new-password" placeholder="Mínimo 6 caracteres">`, [
      { label: 'Cancelar', fn: adminPanel }, { label: 'Guardar', cls: 'main', fn: act(() => rpc('admin_set_password', { uid: u.id, pw: $('ePass').value }), 'Contraseña cambiada ✓') }]) },
    ...(me ? [] : [{ label: 'Eliminar usuario', sub: 'Borra la cuenta para siempre', icon: '🗑', fn: () => confirmSheet(`¿Eliminar a ${u.name || u.email}?`, 'Se borra su cuenta y no podrá volver a entrar. No se puede deshacer. Si solo quieres cortarle el acceso un tiempo, usa «Suspender».', 'Eliminar', act(() => rpc('admin_delete_user', { uid: u.id }), 'Usuario eliminado')) }])
  ], [{ label: 'Volver', fn: adminPanel }]);
}


// ------------------------------------------------------------------ navegación: casa, puntos y rutas
const nav = { on: false, path: [], cum: [], name: '', strict: false, idx: 0, off: false, lastBeep: 0, arrived: false, target: null };
const navCasing = L.polyline([], { color: '#fff', weight: 12, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(map);
const navLine = L.polyline([], { color: '#7A2E8E', weight: 7, dashArray: '1 12', lineCap: 'round', interactive: false }).addTo(map);
let navTargetMarker = null, heading = null, gpsCourse = null, audioCtx = null;
const toRad = Math.PI / 180;
function bearing(a, b) {
  const y = Math.sin((b[1] - a[1]) * toRad) * Math.cos(b[0] * toRad);
  const x = Math.cos(a[0] * toRad) * Math.sin(b[0] * toRad) - Math.sin(a[0] * toRad) * Math.cos(b[0] * toRad) * Math.cos((b[1] - a[1]) * toRad);
  return (Math.atan2(y, x) / toRad + 360) % 360;
}
// Distancia de p al segmento a-b (metros) y fracción t sobre el segmento
function segDist(p, a, b) {
  const k = Math.cos(p[0] * toRad) * 111320, m = 110540;
  const ax = (a[1] - p[1]) * k, ay = (a[0] - p[0]) * m, bx = (b[1] - p[1]) * k, by = (b[0] - p[0]) * m;
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
  return { d: Math.hypot(ax + t * dx, ay + t * dy), t };
}
const fmtDist = m => m < 1000 ? Math.round(m) + ' m' : nf2.format(m / 1000) + ' km';

function beep() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.25, 0.5].forEach(t => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = 1100; o.connect(g); g.connect(audioCtx.destination);
      g.gain.setValueAtTime(0.4, audioCtx.currentTime + t); g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + t + 0.18);
      o.start(audioCtx.currentTime + t); o.stop(audioCtx.currentTime + t + 0.2);
    });
  } catch {}
  try { navigator.vibrate && navigator.vibrate([300, 150, 300]); } catch {}
}

// Brújula del móvil (en iPhone hay que pedir permiso)
let compassOn = false;
async function startCompass() {
  if (compassOn) return;
  try { if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') {
    if (await DeviceOrientationEvent.requestPermission() !== 'granted') return; } } catch { return; }
  const h = e => {
    let v = null;
    if (typeof e.webkitCompassHeading === 'number') v = e.webkitCompassHeading;
    else if (e.absolute && typeof e.alpha === 'number') v = 360 - e.alpha;
    if (v != null) { heading = (v + (screen.orientation?.angle || 0) + 360) % 360; drawNav(); }
  };
  window.addEventListener('deviceorientationabsolute', h, true);
  window.addEventListener('deviceorientation', h, true);
  compassOn = true;
}

async function fetchRoute(from, to, profile) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 9000);
  try {
    const r = await fetch(`https://routing.openstreetmap.de/routed-${profile}/route/v1/driving/${from[1]},${from[0]};${to[1]},${to[0]}?overview=full&geometries=geojson`, { signal: ctl.signal });
    const j = await r.json();
    if (j.code !== 'Ok' || !j.routes?.length) return null;
    return j.routes[0].geometry.coordinates.map(c => [c[1], c[0]]);
  } catch { return null; } finally { clearTimeout(t); }
}

function startNav(path, name, strict, target) {
  if (!path || path.length < 2) return;
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch {}
  startCompass(); startWatch(); keepAwakeNav();
  const cum = [0]; for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + haversine(path[i - 1], path[i]));
  Object.assign(nav, { on: true, path, cum, name, strict, idx: 0, off: false, lastBeep: 0, arrived: false, target: target || path[path.length - 1] });
  navCasing.setLatLngs(path); navLine.setLatLngs(path);
  if (navTargetMarker) map.removeLayer(navTargetMarker);
  navTargetMarker = L.marker(nav.target, { icon: L.divIcon({ className: '', iconSize: [34, 34], html: '<div class="pin big" style="background:#7A2E8E">◎</div>' }), interactive: false }).addTo(map);
  $('navCard').hidden = false; $('navName').textContent = name; document.body.classList.add('navon');
  // Un vistazo a la ruta entera y enseguida el mapa se acerca y te sigue
  setFollow(false); map.fitBounds(path, { padding: [60, 60] }); autoFollow = true; lastTouch = Date.now();
  setTimeout(() => { if (nav.on && me && autoFollow && !mapBusy()) { if (map.getZoom() < 16) map.setView(me, 16, { animate: false }); setFollow(true); } }, 4000);
  if (me) navUpdate(); else drawNav();
}
function stopNav() {
  nav.on = false; navLine.setLatLngs([]); navCasing.setLatLngs([]);
  if (navTargetMarker) { map.removeLayer(navTargetMarker); navTargetMarker = null; }
  $('navCard').hidden = true; $('navCard').classList.remove('off'); document.body.classList.remove('navon');
  if (!rec.on) { try { wakeLock && wakeLock.release(); } catch {} wakeLock = null; }
}
async function keepAwakeNav() { try { if ('wakeLock' in navigator && !wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch {} }
$('navStop').addEventListener('click', () => confirmSheet('¿Terminar la navegación?', nav.name, 'Terminar', stopNav));

let navInfo = { remain: 0, brg: 0 };
function navUpdate() {
  if (!nav.on || !me) return;
  const P = nav.path;
  // Busca el tramo más cercano (cerca de donde íbamos, o en todo el camino si nos hemos perdido)
  let best = { d: Infinity, i: nav.idx, t: 0 };
  const from = Math.max(0, nav.idx - 3), to = Math.min(P.length - 1, nav.idx + 400);
  const scan = (a, b) => { for (let i = a; i < b; i++) { const r = segDist(me, P[i], P[i + 1]); if (r.d < best.d) best = { d: r.d, i, t: r.t }; } };
  scan(from, to); if (best.d > 80) scan(0, P.length - 1);
  nav.idx = best.i;
  const along = nav.cum[best.i] + best.t * (nav.cum[best.i + 1] - nav.cum[best.i]);
  const remain = Math.max(0, nav.cum[nav.cum.length - 1] - along) + best.d;
  // Punto al que apunta la flecha: 30 m más adelante por el camino
  let aim = P[P.length - 1];
  for (let i = best.i + 1; i < P.length; i++) if (nav.cum[i] - along >= 30) { aim = P[i]; break; }
  navInfo = { remain, brg: bearing(me, aim) };
  // Fuera de ruta
  const limit = nav.strict ? store.get('offRoute', 30) : Infinity;
  const off = best.d > limit;
  if (off && Date.now() - nav.lastBeep > 15000) { beep(); nav.lastBeep = Date.now(); }
  if (off !== nav.off) { nav.off = off; $('navCard').classList.toggle('off', off); $('navWarn').hidden = !off; if (off) status('Te has salido de la ruta', 4000); }
  if (off) navInfo.brg = bearing(me, P[Math.min(best.i + 1, P.length - 1)]);
  // Llegada
  if (haversine(me, nav.target) < 25 && !nav.arrived) { nav.arrived = true; beep(); status('Has llegado: ' + esc(nav.name) + ' ✓', 6000); }
  drawNav();
}
function drawNav() {
  if (!nav.on) return;
  const h = heading ?? gpsCourse;
  const rot = navInfo.brg - (h ?? 0);
  $('navArrow').style.transform = `rotate(${rot}deg)`;
  $('navDist').textContent = fmtDist(navInfo.remain);
  $('navName').textContent = nav.off ? nav.name : `${nav.name}${h == null ? ' · flecha con el norte arriba' : ''}`;
}

// Ir a un punto: ruta más rápida si hay cobertura; sin ella, desandar lo grabado o línea recta
async function goTo(target, name, isHome) {
  if (!me) { status('Buscando señal GPS… inténtalo en unos segundos', 3500); startWatch(); return; }
  const go = async profile => {
    status('Buscando el camino más rápido…');
    let path = navigator.onLine ? await fetchRoute(me, target, profile) : null, how = 'camino más rápido';
    if (path) path = [me, ...path, target];
    else if (isHome && rec.on && rec.pts.length > 1) { path = [me, ...rec.pts.slice().reverse().map(p => [p[0], p[1]])]; how = 'desandando tu recorrido'; }
    else { path = [me, target]; how = 'en línea recta (sin cobertura)'; }
    hideStatus();
    startNav(path, `${name} · ${how}`, how !== 'en línea recta (sin cobertura)', target);
  };
  listSheet(`Ir a ${name}`, [
    { label: 'A pie', sub: 'Por senderos y caminos', icon: '🚶', color: '#2F5D46', fn: () => go('foot') },
    { label: 'En coche / 4x4', sub: 'Por pistas y carreteras', icon: '🚙', color: '#455A64', fn: () => go('car') }
  ], [{ label: 'Cancelar' }]);
}
function followRoute(r, reverse) {
  let path = r.segs.flat().map(p => [p[0], p[1]]);
  if (reverse) path.reverse();
  startNav(path, (reverse ? '↩ ' : '') + r.name, true);
}

// Casa
let home = store.get('home', null);
let homeMarker = null;
function drawHome() {
  if (homeMarker) map.removeLayer(homeMarker);
  homeMarker = home ? L.marker([home.lat, home.lon], { icon: L.divIcon({ className: '', iconSize: [34, 34],
    html: '<div class="pin big" style="background:#2F5D46">⌂</div>' }) }).on('click', homeSheet).addTo(map) : null;
}
drawHome();
function setHomeHere() {
  if (!me) { status('Buscando señal GPS…', 3000); startWatch(); return; }
  home = { lat: me[0], lon: me[1], t: Date.now() }; store.set('home', home); drawHome();
  status('Casa marcada aquí ⌂', 3000);
}
function homeSheet() {
  startWatch();
  if (!home) return openSheet('Volver a casa', '<p>Marca este sitio como «casa» (el coche, el refugio, el inicio de la ruta…). Cuando quieras volver, pulsa otra vez y Avanzada te guía.</p>',
    [{ label: 'Cancelar' }, { label: 'Marcar casa aquí', cls: 'main', fn: setHomeHere }]);
  const d = me ? ' · a ' + fmtDist(haversine(me, [home.lat, home.lon])) : '';
  listSheet('Casa' + d, [
    { label: 'Volver a casa', sub: 'Camino más rápido con flecha', icon: '⌂', color: '#2F5D46', fn: () => goTo([home.lat, home.lon], 'Casa', true) },
    ...(rec.on && rec.pts.length > 1 ? [{ label: 'Volver por el mismo camino', sub: 'Por donde has venido grabando', icon: '↩', color: '#7A2E8E', fn: backtrack }] : []),
    { label: 'Mover la casa a mi posición', icon: '⊕', color: '#455A64', fn: setHomeHere },
    { label: 'Ver la casa en el mapa', icon: '◎', color: '#455A64', fn: () => { leaveFollow(); map.setView([home.lat, home.lon], Math.max(map.getZoom(), 15)); } },
    { label: 'Quitar la casa', icon: '✕', color: '#A3271D', fn: () => { home = null; store.set('home', null); drawHome(); } }
  ]);
}
$('bHome').addEventListener('click', homeSheet);

// Puntos: marcar aquí, a mano, e ir a ellos
function parseCoords(t) {
  const n = String(t).replace(/,(?=\d)/g, '.').match(/-?\d+(?:\.\d+)?/g);
  if (!n || n.length < 2) return null;
  const lat = +n[0], lon = +n[1];
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lat, lon] : null;
}
let placing = false, placeFn = addPointDialog;
function startPlacing(fn = addPointDialog) { placing = true; placeFn = fn; $('placeUI').hidden = false; document.querySelector('.panel').style.visibility = 'hidden'; }
function endPlacing() { placing = false; $('placeUI').hidden = true; document.querySelector('.panel').style.visibility = ''; }
map.on('click', e => { if (placing) { endPlacing(); placeFn(e.latlng); } });
$('placeCancel').addEventListener('click', endPlacing);
$('placeOk').addEventListener('click', () => { const c = map.getCenter(); endPlacing(); placeFn(c); });
$('bMark').addEventListener('click', () => { startWatch(); listSheet('Puntos', [
  { label: 'Poner punto en el mapa', sub: 'Tocando el sitio en el mapa', icon: '✚', color: '#FF5A1F', fn: () => startPlacing() },
  { label: 'Marcar punto aquí', sub: 'En tu posición actual', icon: '⊕', color: '#2F5D46', fn: () => me ? addPointDialog(L.latLng(me[0], me[1])) : status('Buscando señal GPS…', 3000) },
  { label: 'Añadir punto con coordenadas', sub: 'Escribe latitud y longitud', icon: '⌖', color: '#455A64', fn: manualPoint },
  { label: 'Añadir vía de escalada aquí', sub: 'Tu posición, al pie de la vía', icon: '🧗', color: POI_STYLE.ESCALA.c, fn: () => me ? nuevaVia(L.latLng(me[0], me[1])) : status('Buscando señal GPS…', 3000) },
  { label: 'Añadir vía de escalada en el mapa', sub: 'Tocando el pie de la vía', icon: '🧗', color: POI_STYLE.ESCALA.c, fn: () => startPlacing(nuevaVia) },
  { label: 'Ir a un punto…', sub: `${points.length} puntos guardados`, icon: '➤', color: '#7A2E8E', fn: goToList }
]); });
function manualPoint() {
  openSheet('Punto con coordenadas', `<p>Grados decimales, como en Google Maps. Ejemplo: 40.41678, -3.70379</p>
    <label for="mCoords">Latitud, longitud</label><input id="mCoords" type="text" inputmode="decimal" autocomplete="off" placeholder="40.41678, -3.70379">`, [
    { label: 'Cancelar' },
    { label: 'Siguiente', cls: 'main', keep: true, fn: () => {
      const c = parseCoords($('mCoords').value);
      if (!c) return status('No entiendo esas coordenadas', 3000);
      leaveFollow(); map.setView(c, Math.max(map.getZoom(), 14));
      addPointDialog(L.latLng(c[0], c[1]));
    } }
  ]);
}
function goToList() {
  const items = [];
  if (home) items.push({ label: 'Casa', icon: '⌂', p: [home.lat, home.lon], home: true });
  [...points].sort((a, b) => b.time - a.time).forEach(p => items.push({ label: p.title, icon: (USER_CATS[p.cat] || USER_CATS[6]).g, p: [p.lat, p.lon] }));
  routes.filter(r => r.visible).forEach(r => r.wpts.forEach(w => items.push({ label: w.name || 'Punto de ' + r.name, icon: '⚑', p: [w.lat, w.lon] })));
  if (!items.length) return alertSheet('Ir a un punto', 'No tienes puntos. Usa «Marcar punto aquí», añádelo con coordenadas o mantén pulsado el mapa.');
  listSheet('Ir a…', items.map(it => ({ label: it.label, icon: it.icon,
    sub: me ? 'a ' + fmtDist(haversine(me, it.p)) : '', fn: () => goTo(it.p, it.label, it.home) })));
}



// Distancia a la que avisa si te sales de la ruta
const OFF_PRESETS = [
  { m: 30, label: 'Andando · 30 m', sub: 'Recomendado a pie' },
  { m: 60, label: 'Bicicleta · 60 m', sub: '' },
  { m: 100, label: 'Coche / 4x4 · 100 m', sub: 'Recomendado en coche' }
];
function offRouteSheet() {
  const cur = store.get('offRoute', 30);
  listSheet('Aviso fuera de ruta', [
    ...OFF_PRESETS.map(p => ({ label: p.label, sub: p.sub, icon: p.m === cur ? '●' : '○', sel: p.m === cur,
      fn: () => { store.set('offRoute', p.m); status(`Avisará a ${p.m} m de la ruta`, 3000); } })),
    { label: 'Otra distancia…', sub: OFF_PRESETS.some(p => p.m === cur) ? '' : `Ahora: ${cur} m`, icon: OFF_PRESETS.some(p => p.m === cur) ? '○' : '●', fn: () =>
      openSheet('Otra distancia', `<label for="offM">Metros (entre 10 y 500)</label><input id="offM" type="text" inputmode="numeric" value="${cur}">`, [
        { label: 'Cancelar' },
        { label: 'Guardar', cls: 'main', keep: true, fn: () => {
          const m = parseInt($('offM').value, 10);
          if (!(m >= 10 && m <= 500)) return status('Pon un número entre 10 y 500', 3000);
          store.set('offRoute', m); closeSheet(); status(`Avisará a ${m} m de la ruta`, 3000);
        } }]) }
  ]);
}



// ------------------------------------------------------------------ buscar municipio (sin conexión) o lugar (con conexión)
let munis = null;
const norm = t => String(t).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9ñ ]/g, ' ').trim();
async function loadMunis() {
  if (munis) return munis;
  try { const r = await fetch('data/municipios.json'); munis = (await r.json()).map(m => ({ n: m[0], p: m[1], lat: m[2], lon: m[3], k: norm(m[0]) })); }
  catch { munis = []; }
  return munis;
}
let searchMarker = null;
function goToPlace(lat, lon, name, sub, bb) {
  if (bb) map.fitBounds(bb); else map.setView([lat, lon], 14);
  leaveFollow();
  if (searchMarker) map.removeLayer(searchMarker);
  searchMarker = L.marker([lat, lon], { icon: L.divIcon({ className: '', iconSize: [34, 34], html: '<div class="pin big" style="background:#1E5AA8">⌖</div>' }), zIndexOffset: 800 })
    .on('click', () => { if (measuring) { mPts.push([lat, lon]); drawMeasure(); } else placeSheet(lat, lon, name, sub); }).addTo(map);
  placeSheet(lat, lon, name, sub);
}
function placeSheet(lat, lon, name, sub) {
  listSheet(name, [
    { label: 'Ir aquí', sub: me ? 'A ' + fmtDist(haversine(me, [lat, lon])) + ' en línea recta' : sub, icon: '➤', color: '#7A2E8E', fn: () => goTo([lat, lon], name) },
    { label: 'Guardar esta zona sin conexión', sub: 'Lo que se ve en pantalla', icon: '⤓', color: '#1B3352', fn: () => downloadDialogFor(map.getBounds()) },
    { label: 'Guardar como punto', icon: '⚑', color: '#2F5D46', fn: () => { points.push({ id: uid(), lat, lon, title: name, note: sub || '', cat: 6, time: Date.now() }); savePoints(); status('Punto guardado ✓', 2500); } },
    { label: 'Quitar la marca de búsqueda', icon: '✕', color: '#9E9E9E', fn: () => { if (searchMarker) { map.removeLayer(searchMarker); searchMarker = null; } } }
  ]);
}
async function searchMunicipio() {
  openSheet('Buscar municipio', `<label for="qMuni">Nombre del pueblo o ciudad</label>
    <input id="qMuni" type="text" autocomplete="off" placeholder="Por ejemplo: Cercedilla">
    <div id="muniRes" class="list reslist"></div>`, [
    { label: 'Cerrar' },
    { label: 'Buscar en OpenStreetMap', keep: true, fn: () => { const q = $('qMuni').value.trim(); if (q) searchOnline(q); } }
  ]);
  const list = await loadMunis();
  const inp = $('qMuni'), out = $('muniRes');
  let res = [];
  const draw = () => {
    const q = norm(inp.value);
    if (q.length < 2) { out.innerHTML = `<p><small>${list.length.toLocaleString('es-ES')} municipios de España guardados en la app: funciona sin cobertura.</small></p>`; return; }
    res = list.filter(m => m.k.includes(q)).sort((a, b) => (b.k.startsWith(q) - a.k.startsWith(q)) || a.n.length - b.n.length).slice(0, 40);
    out.innerHTML = res.length ? res.map((m, i) => `<button data-i="${i}"><span class="ic" style="background:#1E5AA8">⌖</span><span class="tx">${esc(m.n)}<small>${esc(m.p)}${me ? ' · a ' + fmtDist(haversine(me, [m.lat, m.lon])) : ''}</small></span><span class="chev">›</span></button>`).join('')
      : '<p><small>No hay ningún municipio con ese nombre. Prueba «Buscar en OpenStreetMap» para picos, refugios o aldeas.</small></p>';
  };
  inp.addEventListener('input', draw);
  out.addEventListener('click', e => { const b = e.target.closest('button[data-i]'); if (!b) return; const m = res[+b.dataset.i]; closeSheet(); goToPlace(m.lat, m.lon, m.n, m.p); });
  draw();
}
async function searchOnline(q) {
  if (!navigator.onLine) return status('Sin conexión: solo puedes buscar municipios', 3500);
  status('Buscando en OpenStreetMap…');
  try {
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=10&accept-language=es&countrycodes=es,ad,pt,fr&q=' + encodeURIComponent(q));
    const list = await r.json(); hideStatus();
    if (!list.length) return status('No he encontrado ese lugar', 3000);
    listSheet('Resultados', list.map(x => ({ label: x.name || x.display_name.split(',')[0], sub: x.display_name.split(',').slice(1, 4).join(',').trim(), icon: '⌖', color: '#1E5AA8',
      fn: () => { const bb = x.boundingbox.map(Number); goToPlace(+x.lat, +x.lon, x.name || x.display_name.split(',')[0], x.display_name.split(',').slice(1, 3).join(',').trim(),
        bb[1] - bb[0] > 0.004 ? [[bb[0], bb[2]], [bb[1], bb[3]]] : null); } })));
  } catch { status('No se pudo buscar. Inténtalo de nuevo', 3000); }
}
$('bSearch').addEventListener('click', searchMunicipio);

// ------------------------------------------------------------------ medir distancias
let measuring = false, mPts = [];
const mCasing = L.polyline([], { color: '#fff', weight: 10, lineCap: 'round', lineJoin: 'round', interactive: false });
const mLine = L.polyline([], { color: '#E65100', weight: 5, lineCap: 'round', lineJoin: 'round', dashArray: '10 8', interactive: false });
const mDots = L.layerGroup();
function drawMeasure() {
  mCasing.setLatLngs(mPts); mLine.setLatLngs(mPts); mDots.clearLayers();
  let total = 0;
  mPts.forEach((p, i) => {
    if (i) total += haversine(mPts[i - 1], p);
    L.circleMarker(p, { radius: 6, color: '#E65100', weight: 3, fillColor: '#fff', fillOpacity: 1, interactive: false }).addTo(mDots);
    if (i) L.marker(p, { icon: L.divIcon({ className: '', iconSize: null, iconAnchor: [-8, 22], html: `<div class="mlabel">${fmtDist(total)}</div>` }), interactive: false }).addTo(mDots);
  });
  $('mTotal').textContent = fmtDist(total);
  const last = mPts.length > 1 ? haversine(mPts[mPts.length - 2], mPts[mPts.length - 1]) : 0;
  $('mTxt').textContent = mPts.length < 2 ? 'Toca el mapa para ir marcando el recorrido que quieres medir'
    : `${mPts.length} puntos · último tramo ${fmtDist(last)}${me ? ' · desde ti hasta el final ' + fmtDist(haversine(me, mPts[mPts.length - 1])) : ''}`;
}
function startMeasure() {
  measuring = true; mPts = []; map.doubleClickZoom.disable();
  mCasing.addTo(map); mLine.addTo(map); mDots.addTo(map);
  $('measureUI').hidden = false; document.querySelector('.panel').style.visibility = 'hidden'; $('bSearch').style.visibility = 'hidden';
  drawMeasure();
}
function endMeasure() {
  measuring = false; map.doubleClickZoom.enable(); $('measureUI').hidden = true; document.querySelector('.panel').style.visibility = ''; $('bSearch').style.visibility = '';
  [mCasing, mLine, mDots].forEach(l => map.removeLayer(l));
}
map.on('click', e => { if (measuring) { mPts.push([e.latlng.lat, e.latlng.lng]); drawMeasure(); } });
$('mUndo').addEventListener('click', () => { mPts.pop(); drawMeasure(); });
$('mClear').addEventListener('click', () => { mPts = []; drawMeasure(); });
$('mDone').addEventListener('click', endMeasure);

// ------------------------------------------------------------------ menú de sitios de interés
function sitesSheet() {
  const all = store.get('pois', true);
  const count = k => allPois.filter(p => p.c === k).length;
  listSheet('Sitios en el mapa', [
    { label: 'Mostrar sitios en el mapa', sub: all ? 'Se ven a partir de zoom 12' : 'Ahora ocultos', icon: '◎', color: '#1B3352', toggle: all,
      fn: v => { store.set('pois', v); refreshPois(); } },
    ...[
      { label: 'Ver sectores y vías', sub: count('ESCALA') ? `${count('ESCALA')} guardados` : 'Ninguno guardado aún', icon: '🧗', toggle: catOn('ESCALA'), fn: v => setCat('ESCALA', v) },
      { label: 'Ver vías con croquis', sub: 'Dibujadas sobre la foto de la pared', icon: '✎', fn: croquisSheet },
      { label: 'Filtrar vías por grado', sub: Escalada.FILTROS.find(f => f.id === store.get('viaGrado', 'todas'))?.l, icon: '6a', fn: filtroVias },
      { label: 'Descargar vías de esta zona', sub: 'Sectores y vías, para verlos sin cobertura', icon: '⤓', fn: descargarVias },
      { label: 'Añadir vía aquí', sub: 'Tu posición, al pie de la vía', icon: '⊕', fn: () => me ? nuevaVia(L.latLng(me[0], me[1])) : status('Buscando señal GPS…', 3000) },
      { label: 'Añadir vía en el mapa', sub: 'Tocando el pie de la vía', icon: '✚', fn: () => startPlacing(nuevaVia) }
    ].map(x => ({ ...x, color: POI_STYLE.ESCALA.c, group: 'Escalada', groupIcon: '🧗',
      groupSub: count('ESCALA') ? `${count('ESCALA')} sectores y vías guardados` : 'Ver, filtrar, descargar y añadir vías' })),
    ...POI_CATS.filter(k => k !== 'ESCALA').map(k => ({ label: POI_STYLE[k].l, sub: count(k) ? `${count(k)} guardados` : 'Ninguno guardado aún', icon: POI_STYLE[k].g, color: POI_STYLE[k].c,
      toggle: catOn(k), fn: v => setCat(k, v) })),
    { label: 'Descargar sitios de esta zona', sub: 'Solo los sitios, sin el mapa', icon: '⤓', color: '#1B3352', keep: false, fn: async () => {
      if (!navigator.onLine) return status('Sin conexión', 3000);
      if (map.getZoom() < 10) return status('Acerca un poco más el mapa', 3000);
      status('Buscando sitios en OpenStreetMap…');
      try { const list = await fetchPois(map.getBounds()); await kv.set('pois/' + Date.now(), list); await loadPois(); status(`${list.length} sitios guardados ✓`, 4000); }
      catch { status('No se pudieron bajar los sitios. Inténtalo con mejor cobertura o en una zona más pequeña', 5000); }
    } }
  ], [{ label: 'Hecho', cls: 'main' }]);
}
$('bSites').addEventListener('click', sitesSheet);

// ------------------------------------------------------------------ menú
$('bMenu').addEventListener('click', () => listSheet('Avanzada ' + APP_VERSION, [
  { label: 'Mi cuenta', sub: isAdmin() && requests.length ? nReq(requests.length) : session?.user?.email || '', icon: '◎', color: '#1B3352', fn: accountSheet },
  { label: 'Medir distancias', sub: 'Tocando puntos en el mapa', icon: '📏', color: '#E65100', fn: startMeasure },
  { label: 'Buscar municipio o lugar', sub: 'Los municipios funcionan sin cobertura', icon: '⌕', color: '#1E5AA8', fn: searchMunicipio },
  { label: 'Importar ruta GPX', sub: 'Desde Wikiloc u otra app', icon: '⤒', color: '#1E5AA8', fn: () => $('fileGpx').click() },
  { label: 'Mis rutas', icon: '〰', color: '#1E5AA8', fn: () => library('route') },
  { label: 'Mis recorridos grabados', icon: '◷', color: '#9C4A27', fn: () => library('track') },
  { label: 'Vista 3D del relieve', sub: 'Montañas en relieve con tus rutas · necesita conexión', icon: '⛰', color: '#C8643B', fn: open3d },
  { label: 'Mis puntos marcados', icon: '⚑', color: '#2F5D46', fn: pointsList },
  { label: 'Exportar mis puntos (GPX)', icon: '⇪', color: '#2F5D46', fn: () => points.length
      ? shareGpx('Mis puntos Avanzada', gpxXml('Mis puntos Avanzada', [], points.map(p => ({ lat: p.lat, lon: p.lon, name: p.title, desc: [(USER_CATS[p.cat] || {}).l, p.note].filter(Boolean).join(' · ') }))))
      : status('No tienes puntos marcados', 2500) },
  { label: 'Aviso fuera de ruta', sub: `A ${store.get('offRoute', 30)} m de la ruta`, icon: '!', color: '#E65100', fn: offRouteSheet },
  { label: 'Zonas guardadas y espacio', icon: '▤', color: '#455A64', fn: storageInfo },
  { label: 'Instalar en el móvil', icon: '▣', color: '#455A64', fn: installHelp },
  { label: 'Ayuda y fuentes de los mapas', sub: 'Avanzada versión ' + APP_VERSION, icon: '?', color: '#455A64', fn: () => alertSheet('Avanzada ' + APP_VERSION, HELP) }
]));
// ------------------------------------------------------------------ vista 3D (vista3d.html, también la usa la app Android)
function open3d() {
  if (!navigator.onLine) return alertSheet('Vista 3D', 'La vista 3D necesita conexión para bajar el relieve. El mapa normal sigue funcionando sin cobertura.');
  closeSheet();
  const c = map.getCenter();
  const data = {
    center: [c.lat, c.lng], zoom: map.getZoom() - 0.5, base: baseKey === 'militar' ? 'topo' : baseKey, me,
    routes: routes.filter(r => r.visible).map(r => ({ kind: r.kind, segs: r.segs.map(s => s.map(p => [p[0], p[1]])) })),
    points: points.map(p => ({ lat: p.lat, lon: p.lon, color: (USER_CATS[p.cat] || USER_CATS[6]).c }))
  };
  const f = document.createElement('iframe');
  f.id = 'v3d'; f.title = 'Vista 3D';
  f.src = 'vista3d.html#' + encodeURIComponent(JSON.stringify({ center: data.center, zoom: data.zoom, base: data.base }));
  f.onload = () => { try { f.contentWindow.setData(data); } catch {} };
  document.body.appendChild(f);
}
window.addEventListener('message', e => { if (e.data === 'cerrar3d') $('v3d')?.remove(); });

// ------------------------------------------------------------------ aviso de versión nueva
// version.json dice cuál es la última versión publicada (web y app Android).
async function checkUpdate() {
  if (!navigator.onLine || $('upd')) return;
  try {
    const v = await (await fetch('version.json?t=' + Date.now(), { cache: 'no-store' })).json();
    const n = s => String(s || '').split('.').map(x => +x || 0).reduce((a, x) => a * 1000 + x, 0);
    if (n(v.web) <= n(APP_VERSION)) return;
    const b = document.createElement('div');
    b.id = 'upd';
    b.innerHTML = `<span>Hay una versión nueva de Avanzada <b>${esc(v.web)}</b>${v.novedades ? `<small>${esc(v.novedades)}</small>` : ''}</span><button>Actualizar</button><i title="Ahora no">✕</i>`;
    b.querySelector('button').onclick = async () => {
      try { const r = await navigator.serviceWorker?.getRegistration(); await r?.update(); } catch {}
      location.reload();
    };
    b.querySelector('i').onclick = () => b.remove();
    document.body.appendChild(b);
  } catch {}
}
setTimeout(checkUpdate, 4000);
setInterval(checkUpdate, 30 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkUpdate(); });

function pointsList() {
  if (!points.length) return alertSheet('Mis puntos', 'Mantén pulsado el mapa para marcar un punto.');
  listSheet('Mis puntos', [...points].sort((a, b) => b.time - a.time).map(p => ({
    label: p.title, sub: (USER_CATS[p.cat] || USER_CATS[6]).l, icon: (USER_CATS[p.cat] || USER_CATS[6]).g,
    fn: () => { leaveFollow(); map.setView([p.lat, p.lon], Math.max(map.getZoom(), 15)); }
  })));
}
async function storageInfo() {
  let used = '';
  try { const e = await navigator.storage.estimate(); used = `Ocupado: ${nf1.format((e.usage || 0) / 1048576)} MB de ${nf1.format((e.quota || 0) / 1048576)} MB disponibles.\n`; } catch {}
  let persisted = false; try { persisted = await navigator.storage.persisted(); } catch {}
  const zones = store.get('zones', []).filter(z => !z.auto);
  const txt = used + (persisted ? 'El navegador conservará los mapas guardados.\n' : 'El navegador podría borrar los mapas si se queda sin espacio.\n') +
    `\nZonas guardadas: ${zones.length}\n` + zones.slice(-8).reverse().map(z => `· ${new Date(z.t).toLocaleDateString('es-ES')} · ${z.layer} · zoom ${z.z[0]}–${z.z[1]}`).join('\n');
  openSheet('Zonas guardadas', `<p>${esc(txt)}</p>`, [
    { label: 'Borrar mapas guardados', cls: 'danger', fn: () => confirmSheet('¿Borrar todos los mapas guardados?', 'Se quitan las teselas descargadas y los sitios de interés. Tus rutas, recorridos y puntos se mantienen.', 'Borrar', async () => {
      await caches.delete(TILES); for (const k of await kv.keys('pois/')) await kv.del(k);
      store.set('zones', []); allPois = []; refreshPois(); baseLayer.redraw(); drawZones(); checkUnsaved(); status('Mapas guardados borrados', 3000);
    }) },
    { label: autoCache ? 'Dejar de guardar automáticamente' : 'Guardar el mapa automáticamente', fn: () => {
      autoCache = !autoCache; store.set('autoCache', autoCache);
      status(autoCache ? 'Avanzada guardará el mapa que veas y el de alrededor de tu posición' : 'Guardado automático desactivado', 4000);
    } },
    { label: 'Ver zonas en el mapa', fn: () => { store.set('showZones', true); drawZones(); checkUnsaved(); } },
    { label: 'Cerrar', cls: 'main' }
  ]);
}
function installHelp() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  alertSheet('Instalar Avanzada', ios
    ? 'En el iPhone, abre esta página en Safari, pulsa el botón Compartir (el cuadrado con la flecha) y elige «Añadir a pantalla de inicio». Aparecerá el icono de Avanzada como una app más.'
    : 'En Chrome, abre el menú ⋮ y pulsa «Instalar aplicación» o «Añadir a pantalla de inicio». En Android también tienes la app nativa, que graba con la pantalla apagada.');
}
const HELP = `ANTES DE SALIR (con cobertura)
· Avanzada guarda sola el mapa que vas viendo y el de alrededor de tu posición mientras hay cobertura.
· Para llevar una zona entera, acércate a ella y pulsa el botón de descarga: se guardan el mapa, las rutas señalizadas y los sitios de interés.
· Repite en cada capa que quieras llevar (topográfico, militar, ortofoto…).
· Importa la ruta GPX desde el menú.

EN RUTA (sin cobertura)
· «● Grabar» guarda tu recorrido. En la web la pantalla debe seguir encendida (Avanzada la mantiene encendida mientras graba).
· Si sigues una ruta y te alejas de ella, Avanzada pita y vibra. La distancia se cambia en el menú, en «Aviso fuera de ruta».
· Mantén pulsado el mapa para marcar fuentes, pasos difíciles, aparcamientos…
· El mapa te sigue y deja más terreno a la vista hacia donde vas. Si lo mueves con el dedo, a los 15 segundos vuelve a ti si sigues en marcha; con el botón de posición vuelve al momento.
· La tarjeta del GPS dice la precisión: verde, buena (hasta 10 m); naranja, media (hasta 25 m); rojo, mala o sin señal.

ESCALADA
· En Sitios (★) está todo junto en el desplegable violeta «Escalada» (tócalo para abrirlo): ver, filtrar, descargar y añadir vías.
· «Ver vías con croquis» te lleva a los sectores con las vías dibujadas sobre la foto. En el mapa, esas vías llevan el borde dorado.
· Toca un sector para ver todas sus vías, cada una con su número y su color, y el esquema de la pared. Los sectores se ven desde zoom 12 y cada vía, en su inicio, desde zoom 15.
· Toca una vía para ver su ficha, su esquema y el dibujo sobre la pared. Si no hay foto, pon la tuya y dibújala.
· Para añadir una vía que falte, usa el botón de puntos.
· Tus vías, fotos y dibujos se guardan en este dispositivo.
· Comprueba siempre el estado de los seguros en la pared.

FUENTES
· Topográfico, mapa base y ortofoto: © Instituto Geográfico Nacional / CNIG (CC BY 4.0).
· Mapa militar: © Ministerio de Defensa, Centro Geográfico del Ejército. Uso personal.
· Rutas señalizadas: waymarkedtrails.org, datos © colaboradores de OpenStreetMap.
· Vista 3D: relieve de Mapzen/AWS Terrain Tiles; motor MapLibre GL (licencia BSD).
· Alojamiento, refugios, sitios y vías de escalada: © colaboradores de OpenStreetMap (ODbL).
· Fotos de paredes: Wikimedia Commons, con autor y licencia en cada ficha.`;

// ------------------------------------------------------------------ arranque
if (session) { verifyAccess(); setTimeout(startInstr, 1500); } else showLogin();
window.addEventListener('online', () => { verifyAccess(); syncRoutes(); syncPoints(); });
// Apunta el último acceso (se ve en Usuarios): al abrir la app y al volver a ella, como mucho una vez cada 10 minutos
let seenAt = Date.now();   // al abrir ya lo apunta verifyAccess
function touchSeen() { if (!session || !navigator.onLine || Date.now() - seenAt < 6e5) return; seenAt = Date.now(); rpc('touch').catch(() => { seenAt = 0; }); }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { syncRoutes(); syncPoints(); touchSeen(); } });
loadPois(); loadRoutes(); loadPoints();
drawZones(); checkUnsaved();
try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch {}
if (navigator.permissions) navigator.permissions.query({ name: 'geolocation' }).then(p => { if (p.state === 'granted') startWatch(); }).catch(() => {});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
