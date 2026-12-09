'use strict';
// Все запросы к Photon (поиск адресов по OpenStreetMap, бесплатный общий сервер photon.komoot.io) — только через этот модуль.
// Общий сервер режет тех, кто шлёт много запросов: тогда подсказки адреса у сотрудников «пропадают» на часы.
// Поэтому три очереди:
//  - fg  — подсказки адреса в формах: сразу, без очереди;
//  - mid — ИИ подбор (запустил человек): по одному, с паузой GAP_MID;
//  - bg  — фоновые задачи (дома для фидов, координаты сделок, карта ЦИАН, метро): по одному, не чаще GAP_BG,
//          а если Photon начал отказывать (429/403/5xx/таймаут) — фон молчит PAUSE_MS, чтобы не продлевать блокировку.
const https = require('https');
const BASE = (process.env.GEO_API || 'https://photon.komoot.io/api/').replace(/\/api\/?$/, '/');
const UA = { 'User-Agent': 'marta-ai/1.0 (+https://github.com/mkrvu/martaai)', Accept: 'application/json' };
const GAP_MID = 250, GAP_BG = 1500, PAUSE_MS = 15 * 60 * 1000;

const st = { ok: 0, fail: 0, lastErr: '', lastErrAt: null, pausedUntil: 0, lastOkAt: null };
const chain = { mid: Promise.resolve(), bg: Promise.resolve() };
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Туннель через зарубежный сервер (GEO_TUNNEL=хост:порт сервиса photon-relay; порт +1 — Nominatim). TLS идёт насквозь —
// имя сервера и сертификат проверяются как обычно. Туннель не поднят — сразу напрямую
const TUNNEL = /^([\w.-]+):(\d+)$/.exec(process.env.GEO_TUNNEL || '');
const tun = { state: TUNNEL ? 'нет данных' : 'не настроен', lastOkAt: null };
const soft = (m, extra) => Object.assign(new Error(m), { soft: true }, extra || {});
function viaTunnel(port, host, pathQs, timeout) {
  return new Promise((ok, no) => {
    const req = https.request({ host: TUNNEL[1], port, servername: host, path: pathQs, headers: { ...UA, Host: host }, timeout }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (c) => { b += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return no(Object.assign(new Error('HTTP ' + res.statusCode), { soft: res.statusCode === 429 || res.statusCode === 403 || res.statusCode >= 500, http: true }));
        try { ok(JSON.parse(b)); } catch (e) { no(soft('не JSON', { http: true })); }
      });
    });
    req.on('timeout', () => req.destroy(soft('таймаут')));
    req.on('error', (e) => no(e.soft ? e : soft('нет связи')));
    req.end();
  });
}
async function direct(url, timeout) {
  let r;
  try { r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeout) }); }
  catch (e) { throw soft(e.name === 'TimeoutError' ? 'таймаут' : 'нет связи'); }
  if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { soft: r.status === 429 || r.status === 403 || r.status >= 500 });
  try { return await r.json(); } catch (e) { throw soft('не JSON'); }
}
async function photon(path, params, timeout) {
  const qs = path + '?' + new URLSearchParams(params);
  if (TUNNEL) {
    try { const d = await viaTunnel(+TUNNEL[2], new URL(BASE).hostname, new URL(BASE).pathname + qs, timeout); tun.state = 'ok'; tun.lastOkAt = new Date().toISOString(); return d; }
    catch (e) { tun.state = e.message; if (e.http) throw e; }   // ответил сам Photon (429 и т. п.) — напрямую не повторяем
  }
  return direct(BASE + qs, timeout);
}

// ---------- Запасной поиск: Nominatim (тоже OpenStreetMap), когда Photon не отвечает ----------
// Правила Nominatim: не чаще 1 запроса в секунду и не для подсказок при наборе — поэтому только ИИ подбор и фон (не «fg»).
// Ответ переводим в вид Photon (GeoJSON с теми же полями), чтобы остальной код не менялся
// у Марты Nominatim может идти через туннель с зарубежного сервера (relay-georgia.sh, SERVICE=nominatim) — тогда адрес в NOM_API
const NOM = (process.env.NOM_API || 'https://nominatim.openstreetmap.org/').replace(/\/?$/, '/');
const nom = { ok: 0, fail: 0, lastErr: '', lastOkAt: null, via: '' };
let nomChain = Promise.resolve(), photonDownUntil = 0;
const PHOTON_RETRY = 5 * 60 * 1000;
function nomParams(path, p) {
  const out = { format: 'geojson', addressdetails: '1', 'accept-language': 'ru' };
  if (path === 'reverse') return { ...out, lat: p.lat, lon: p.lon };
  const lat = +p.lat || 55.7963, lon = +p.lon || 49.1088;
  // lines: нужна сама линия улицы (все её части по отдельности), а не только точка
  const ln = p.lines ? { polygon_geojson: '1', polygon_threshold: '0.00003', dedupe: '0' } : {};
  return { ...out, ...ln, q: p.q || '', limit: String(Math.min(+p.limit || 8, 40)), countrycodes: 'ru',
    viewbox: [lon - 0.6, lat + 0.4, lon + 0.6, lat - 0.4].map((x) => x.toFixed(4)).join(','), bounded: '1' };
}
function toPhoton(d, params) {
  const feats = ((d && d.features) || []).map((f) => {
    const p = f.properties || {}, a = p.address || {}, bb = f.bbox, g = f.geometry || {};
    // линия улицы: точки линии — в properties.lines, а точкой объекта остаётся середина линии (остальной код ждёт Point)
    const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : null;
    const mid = lines ? lines[0][Math.floor(lines[0].length / 2)] : null;
    return { type: 'Feature', geometry: lines ? { type: 'Point', coordinates: mid } : g.type === 'Point' ? g : { type: 'Point', coordinates: bb ? [(bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2] : [] }, properties: {
      ...(lines ? { lines } : {}),
      name: p.name || '', street: a.road || a.pedestrian || '', housenumber: a.house_number || '',
      city: a.city || a.town || a.village || a.county || a.state || '', district: a.city_district || a.suburb || '',
      countrycode: String(a.country_code || '').toUpperCase(), osm_key: p.category || '', osm_value: p.type || '',
      ...(bb ? { extent: [bb[0], bb[3], bb[2], bb[1]] } : {}) } };
  }).filter((f) => {
    const p = f.properties;
    if (params.layer === 'house' && !p.housenumber) return false;
    if (params.osm_tag) { const [k, v] = String(params.osm_tag).split(':'); if (p.osm_key !== k || (v && p.osm_value !== v)) return false; }
    return true;
  });
  return { type: 'FeatureCollection', features: feats };
}
function nominatim(path, params, timeout) {
  const run = async () => {
    const qs = (path === 'reverse' ? 'reverse' : 'search') + '?' + new URLSearchParams(nomParams(path, params));
    const tries = TUNNEL ? (nom.via === 'туннель' ? ['туннель', 'напрямую'] : ['напрямую', 'туннель']) : ['напрямую'];
    let err;
    for (const via of tries) {
      try {
        const d = via === 'туннель' ? await viaTunnel(+TUNNEL[2] + 1, new URL(NOM).hostname, '/' + qs, timeout) : await direct(NOM + qs, timeout);
        nom.ok++; nom.lastOkAt = new Date().toISOString(); nom.via = via;
        return toPhoton(d, params);
      } catch (e) { err = e; if (e.http && !e.soft) break; }
    }
    nom.fail++; nom.lastErr = err.message;
    throw err;
  };
  const p = nomChain.then(run);
  nomChain = p.catch(() => {}).then(() => wait(1100));
  return p;
}
async function raw(path, params, timeout, prio) {
  // линии улиц Photon не отдаёт — сразу Nominatim
  if (params.lines) return nominatim(path, params, Math.max(timeout, 10000));
  if (prio === 'fg' || Date.now() >= photonDownUntil) {
    try { const d = await photon(path, params, timeout); photonDownUntil = 0; return d; }
    catch (e) { if (!e.soft || prio === 'fg') throw e; photonDownUntil = Date.now() + PHOTON_RETRY; }
  }
  if (prio === 'fg') throw soft('Photon не отвечает');
  return nominatim(path, params, Math.max(timeout, 10000));
}
function note(e, prio) {
  st.fail++; st.lastErr = e.message; st.lastErrAt = new Date().toISOString();
  if (e.soft && prio !== 'fg' && Date.now() > st.pausedUntil) { st.pausedUntil = Date.now() + PAUSE_MS; console.error('Photon отказывает (' + e.message + ') — фоновые запросы на паузе 15 минут'); }
}
async function call(path, params, { prio = 'bg', timeout = 8000 } = {}) {
  const run = async () => {
    if (prio === 'bg' && Date.now() < st.pausedUntil) throw Object.assign(new Error('пауза'), { paused: true });
    try { const d = await raw(path, params, timeout, prio); st.ok++; st.lastOkAt = new Date().toISOString(); return d; }
    catch (e) { note(e, prio); throw e; }
  };
  if (prio === 'fg') return run();
  const gap = prio === 'mid' ? GAP_MID : GAP_BG;
  const p = chain[prio].then(run);
  chain[prio] = p.catch(() => {}).then(() => wait(gap));
  return p;
}

module.exports = {
  // Поиск: params как у Photon (q, limit, lat, lon, layer, osm_tag); ответ — GeoJSON
  search: (params, opts) => call('api', params, opts),
  reverse: (params, opts) => call('reverse', params, opts),
  status: () => ({ ...st, paused: Date.now() < st.pausedUntil, tunnel: tun.state, tunnelOkAt: tun.lastOkAt,
    photonSkip: Date.now() < photonDownUntil, nominatim: nom }),
};
