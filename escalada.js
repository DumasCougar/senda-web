/* Avanzada · datos de escalada. Lo usan app.js (mapa) y via.html (ficha, web y Android).
   Los datos siguen las etiquetas de OpenStreetMap: https://wiki.openstreetmap.org/wiki/ES:Escalada */
const Escalada = (() => {
'use strict';
const SISTEMAS = { french: '', font: 'Bloque', uiaa: 'UIAA', yds_class: 'YDS', vscale: 'V', hueco: 'V', saxon: 'Sajona', nordic: 'Nórdica',
  british_trad: 'Británica', french_british: 'Británica', wi: 'Hielo', mixed: 'Mixto', ice: 'Hielo', aid: 'Artificial' };

// Grado de una vía: {g: '6b+', s: sistema} o null. Nunca convierte entre sistemas.
function grado(t) {
  const orden = ['french', 'font', ...Object.keys(SISTEMAS).slice(2)];
  const otros = Object.keys(t).filter(k => k.startsWith('climbing:grade:')).map(k => k.split(':')[2]);
  for (const s of [...new Set([...orden, ...otros])]) {
    const b = 'climbing:grade:' + s, g = t[b] || t[b + ':mean'];
    if (g) return { g, s };
    const mi = t[b + ':min'], ma = t[b + ':max'];
    if (mi || ma) return { g: mi && ma && mi !== ma ? mi + '–' + ma : (mi || ma), s };
  }
  return null;
}
const nombreSistema = s => s in SISTEMAS ? SISTEMAS[s] : s;
// Cifra del grado francés (6b+ → 6). 0 si no hay grado o es de otro sistema.
function cifra(t) {
  const x = grado(t);
  if (!x || (x.s !== 'french' && x.s !== 'font')) return 0;
  const m = /^\s*([1-9])/.exec(x.g);
  return m ? +m[1] : 0;
}
function color(t) {
  const n = cifra(t);
  return !n ? '#5F6B78' : n <= 5 ? '#2E7D32' : n === 6 ? '#1565C0' : n === 7 ? '#B71C1C' : '#2B2A26';
}
const FILTROS = [
  { id: 'todas', l: 'Todas las vías', ok: () => true },
  { id: '5', l: 'Hasta 5+', ok: n => n > 0 && n <= 5 },
  { id: '6', l: 'De 6a a 6c+', ok: n => n === 6 },
  { id: '7', l: 'De 7a a 7c+', ok: n => n === 7 },
  { id: '8', l: '8a o más', ok: n => n >= 8 }
];
const pasaFiltro = (t, id) => (FILTROS.find(f => f.id === id) || FILTROS[0]).ok(cifra(t));

// ---------- descarga (Overpass) ----------
function consulta(bb) {
  const rel = '["climbing"~"^(crag|area)$"]';
  return `[out:json][timeout:120];` +
    `(node["climbing"~"^(route_bottom|route)$"](${bb});way["climbing"="route"](${bb});)->.v;` +
    `(rel${rel}(${bb});rel(bn.v)${rel};rel(bw.v)${rel};)->.s;` +
    `(nwr["sport"="climbing"](${bb});nwr["climbing"="boulder"](${bb});)->.o;` +
    `.v out meta geom;.s out meta center;.o out meta center;`;
}
function leer(json, ahora) {
  const out = new Map(), pies = new Map();
  for (const e of json.elements || []) {
    const t = e.tags || {}, id = e.type + e.id;
    if (out.has(id)) continue;
    let lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
    const ruta = /^(route|route_bottom)$/.test(t.climbing || '');
    if (ruta && e.type === 'way') {           // la vía se dibuja de abajo arriba: el primer punto es el pie
      const g = (e.geometry || []).find(Boolean);
      if (g) { lat = g.lat; lon = g.lon; }
      if (e.nodes?.length) pies.set('node' + e.nodes[0], id);
    }
    if (lat == null || lon == null || t.climbing === 'route_top' || t.climbing === 'bolt') continue;
    const k = ruta ? 'via' : t.leisure === 'sports_centre' || t.leisure === 'fitness_centre' || t.indoor === 'yes' || (t.building && t.building !== 'no') || t['climbing:indoor'] === 'yes' ? 'roco' : 'sector';
    out.set(id, { id, lat, lon, k, t, m: (e.members || []).map(m => m.type + m.ref), ts: e.timestamp || '', dl: ahora });
  }
  // Si el pie está etiquetado aparte de la línea de la vía, es la misma vía: se juntan
  for (const [pie, via] of pies) {
    const p = out.get(pie), v = out.get(via);
    if (p && v && p.k === 'via') { v.t = { ...p.t, ...v.t }; out.delete(pie); out.forEach(o => { if (o.m.includes(pie) && !o.m.includes(via)) o.m.push(via); }); }
  }
  return [...out.values()];
}
const titulo = v => v.t.name || (v.k === 'via' ? 'Vía sin nombre' : v.k === 'roco' ? 'Rocódromo' : 'Zona de escalada');
function subtitulo(v) {
  if (v.k === 'roco') return 'Rocódromo';
  if (v.k === 'sector') return v.t.climbing === 'area' ? 'Escuela de escalada' : 'Sector de escalada';
  const g = grado(v.t);
  return 'Vía' + (g ? ' · ' + g.g + (nombreSistema(g.s) ? ' ' + nombreSistema(g.s) : '') : ' · sin grado');
}

// ---------- dibujo sobre la foto: «x,y|x,yB|x,yA» (x e y de 0 a 1) ----------
const leerTrazo = s => String(s || '').split('|').map(p => /^\s*([\d.]+),([\d.]+)([A-Za-z]?)/.exec(p)).filter(Boolean)
  .map(m => ({ x: +m[1], y: +m[2], c: m[3].toUpperCase() })).filter(p => p.x <= 1 && p.y <= 1);
const escribirTrazo = a => a.map(p => `${+p.x.toFixed(3)},${+p.y.toFixed(3)}${p.c || ''}`).join('|');
// Fotos de OpenStreetMap con su trazo: [{f: 'File:…', p: [puntos]}]
function fotosOsm(t) {
  const out = [];
  for (const k of Object.keys(t)) {
    const m = /^wikimedia_commons(:\d+)?$/.exec(k);
    if (!m || !/^File:/i.test(t[k])) continue;
    let s = t[k + ':path'] || '';
    for (let i = 2; t[`${k}:path#${i}`]; i++) s += (s && !s.endsWith('|') ? '|' : '') + t[`${k}:path#${i}`];
    out.push({ f: t[k].replace(/_/g, ' '), p: leerTrazo(s) });
  }
  return out.sort((a, b) => b.p.length - a.p.length);
}
// ¿Tiene la vía un croquis sobre foto, tuyo o de OpenStreetMap?
const conCroquis = v => !!(v.mia?.foto && v.mia.path) || fotosOsm(v.t).some(f => f.p.length > 1);
return { conCroquis, grado, nombreSistema, cifra, color, FILTROS, pasaFiltro, consulta, leer, titulo, subtitulo, leerTrazo, escribirTrazo, fotosOsm };
})();
if (typeof module !== 'undefined') module.exports = Escalada;
