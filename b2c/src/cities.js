'use strict';
// Город для подбора: центр и радиус (Photon), станции метро (Overpass / OpenStreetMap; для Казани — список из CRM),
// районы (из объявлений этого города). Всё кэшируется в базе на 30 дней.
const KZN_STATIONS = require('../podbor/stations');
const { cityKey } = require('./ads');

const METRO = ['москва', 'санкт-петербург', 'новосибирск', 'екатеринбург', 'нижний новгород', 'самара', 'казань'];
const BIG = { 'москва': 45000, 'санкт-петербург': 40000 };
const low = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е').trim();
// «в Москве», «в Казани» — для промптов; для остальных — «в городе Н»
const IN = { 'москва': 'в Москве', 'санкт-петербург': 'в Санкт-Петербурге', 'казань': 'в Казани', 'новосибирск': 'в Новосибирске', 'екатеринбург': 'в Екатеринбурге',
  'нижний новгород': 'в Нижнем Новгороде', 'самара': 'в Самаре', 'уфа': 'в Уфе', 'краснодар': 'в Краснодаре', 'ростов-на-дону': 'в Ростове-на-Дону', 'пермь': 'в Перми',
  'воронеж': 'в Воронеже', 'волгоград': 'в Волгограде', 'челябинск': 'в Челябинске', 'омск': 'в Омске', 'красноярск': 'в Красноярске', 'тюмень': 'в Тюмени', 'сочи': 'в Сочи' };

function createCities({ db, cfg, geo, log = console.log }) {
  const mem = new Map();
  async function centerOf(name, flats) {
    try {
      const d = await geo.search({ q: name, limit: '5', osm_tag: 'place' }, { prio: 'mid', timeout: 8000 });
      const f = ((d && d.features) || []).find((x) => /^(city|town)$/.test((x.properties || {}).osm_value || '') && low((x.properties || {}).name) === low(name))
        || ((d && d.features) || [])[0];
      if (f && f.geometry && f.geometry.coordinates) { const [lng, lat] = f.geometry.coordinates; return [lat, lng]; }
    } catch (e) { log('центр города ' + name + ': ' + e.message); }
    // запасной вариант — середина точек объявлений
    const pts = flats.filter((o) => o.lat != null).map((o) => [+o.lat, +o.lng]);
    if (!pts.length) return null;
    const med = (k) => pts.map((p) => p[k]).sort((a, b) => a - b)[Math.floor(pts.length / 2)];
    return [med(0), med(1)];
  }
  async function stationsOf(name, center, radius) {
    if (low(name) === 'казань') return KZN_STATIONS;
    if (!METRO.includes(low(name)) || !center) return [];
    const ql = `[out:json][timeout:30];(node["station"="subway"](around:${radius},${center[0]},${center[1]});node["railway"="station"]["subway"="yes"](around:${radius},${center[0]},${center[1]}););out;`;
    try {
      const r = await fetch(cfg.OVERPASS_API, { method: 'POST', body: new URLSearchParams({ data: ql }), headers: { 'User-Agent': 'Marta/1.0' }, signal: AbortSignal.timeout(40000) });
      const d = await r.json();
      const seen = new Set();
      return (d.elements || []).filter((e) => e.tags && e.tags.name && e.lat).map((e) => ({ name: e.tags.name.replace(/^метро\s+/i, ''), lat: e.lat, lng: e.lon }))
        .filter((s) => { const k = s.name + Math.round(s.lat * 100); if (seen.has(k)) return false; seen.add(k); return true; });
    } catch (e) { log('метро ' + name + ': ' + e.message); return null; }   // null — не кэшируем надолго
  }
  // Районы — из объявлений города (поле district у ads-api), только встречающиеся не реже 3 раз
  function districtsOf(name) {
    return db.all(`SELECT district, count(*) c FROM listings WHERE city_key = ? AND district <> '' GROUP BY district HAVING c >= 3 ORDER BY c DESC LIMIT 60`, cityKey(name))
      .map((r) => r.district.replace(/(^|\s)(район|р-н)(\s|$)/gi, ' ').trim()).filter(Boolean);
  }
  async function get(name, flats = []) {
    const key = low(name);
    const m = mem.get(key); if (m && Date.now() - m.at < 6 * 3600e3) return m.city;
    let row = db.get('SELECT * FROM cities WHERE name = ?', key);
    if (!row || Date.now() - row.updated > 30 * 864e5) {
      const radius = BIG[key] || 30000;
      const center = await centerOf(name, flats);
      if (!center) return null;
      const st = await stationsOf(name, center, radius);
      db.run(`INSERT INTO cities(name, lat, lng, radius, stations, updated) VALUES(?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET lat=excluded.lat, lng=excluded.lng,
        radius=excluded.radius, stations=excluded.stations, updated=excluded.updated`, key, center[0], center[1], radius, JSON.stringify(st || []), st === null ? Date.now() - 29 * 864e5 : Date.now());
      row = db.get('SELECT * FROM cities WHERE name = ?', key);
    }
    const city = { name, in: IN[key] || 'в городе ' + name, center: [row.lat, row.lng], radius: row.radius, districts: key === 'казань' ? [] : districtsOf(name), stations: JSON.parse(row.stations || '[]') };
    mem.set(key, { at: Date.now(), city });
    return city;
  }
  // Город из запроса → город из базы (как он записан у объявлений)
  function known(name) {
    if (!name) return null;
    const r = db.get('SELECT city, count(*) c FROM listings WHERE city_key = ? GROUP BY city ORDER BY c DESC LIMIT 1', cityKey(name));
    return r ? { name: r.city, count: r.c } : null;
  }
  return { get, known };
}
module.exports = { createCities, low };
