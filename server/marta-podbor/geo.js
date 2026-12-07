'use strict';
// Все запросы к Photon (поиск адресов по OpenStreetMap, бесплатный общий сервер photon.komoot.io) — только через этот модуль.
// Общий сервер режет тех, кто шлёт много запросов: тогда подсказки адреса у сотрудников «пропадают» на часы.
// Поэтому три очереди:
//  - fg  — подсказки адреса в формах: сразу, без очереди;
//  - mid — ИИ подбор (запустил человек): по одному, с паузой GAP_MID;
//  - bg  — фоновые задачи (дома для фидов, координаты сделок, карта ЦИАН, метро): по одному, не чаще GAP_BG,
//          а если Photon начал отказывать (429/403/5xx/таймаут) — фон молчит PAUSE_MS, чтобы не продлевать блокировку.
const BASE = (process.env.GEO_API || 'https://photon.komoot.io/api/').replace(/\/api\/?$/, '/');
const UA = { 'User-Agent': 'adresa-crm/1.0 (+https://github.com/mkrvu/adresa_crm)', Accept: 'application/json' };
const GAP_MID = 250, GAP_BG = 1500, PAUSE_MS = 15 * 60 * 1000;

const st = { ok: 0, fail: 0, lastErr: '', lastErrAt: null, pausedUntil: 0, lastOkAt: null };
const chain = { mid: Promise.resolve(), bg: Promise.resolve() };
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function raw(path, params, timeout) {
  let r;
  try { r = await fetch(BASE + path + '?' + new URLSearchParams(params), { headers: UA, signal: AbortSignal.timeout(timeout) }); }
  catch (e) { throw Object.assign(new Error(e.name === 'TimeoutError' ? 'таймаут' : 'нет связи'), { soft: true }); }
  if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { soft: r.status === 429 || r.status === 403 || r.status >= 500 });
  try { return await r.json(); } catch (e) { throw Object.assign(new Error('не JSON'), { soft: true }); }
}
function note(e) {
  st.fail++; st.lastErr = e.message; st.lastErrAt = new Date().toISOString();
  if (e.soft && Date.now() > st.pausedUntil) { st.pausedUntil = Date.now() + PAUSE_MS; console.error('Photon отказывает (' + e.message + ') — фоновые запросы на паузе 15 минут'); }
}
async function call(path, params, { prio = 'bg', timeout = 8000 } = {}) {
  const run = async () => {
    if (prio === 'bg' && Date.now() < st.pausedUntil) throw Object.assign(new Error('пауза'), { paused: true });
    try { const d = await raw(path, params, timeout); st.ok++; st.lastOkAt = new Date().toISOString(); return d; }
    catch (e) { note(e); throw e; }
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
  status: () => ({ ...st, paused: Date.now() < st.pausedUntil }),
};
