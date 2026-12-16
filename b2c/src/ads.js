'use strict';
// Объявления собственников со всей России через ads-api.ru: Авито, ЦИАН, Яндекс Недвижимость, Юла.
// Разбор объявления — как в CRM «Адреса» (app/src/adsapi.js), без телефонов и фото; добавлен город.
// Фильтр: аренда («Сдам»), только длительная, только частные лица, квартиры и комнаты, без комиссии.
// Правило ads-api: не чаще одного запроса в 5 секунд.
const SRC = { 1: 'av', 3: 'ya', 4: 'ci', 6: 'yu' };
const SRC_NAME = { av: 'Авито', ci: 'ЦИАН', ya: 'Яндекс Недвижимость', yu: 'Юла' };
const GAP = 5500;
// Ключ города: SQLite сравнивает без учёта регистра только латиницу, поэтому храним город в нижнем регистре отдельно
const cityKey = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/^г\.?\s*/, '').trim();

// Время ads-api — московское, «YYYY-MM-DD HH:MM:SS»
const mskToMs = (s) => Date.parse(String(s || '').replace(' ', 'T') + '+03:00') || null;
const toMsk = (ms) => new Date(ms + 3 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
const num = (v) => { const n = parseFloat(String(v ?? '').replace(',', '.').replace(/[^\d.]/g, '')); return Number.isFinite(n) ? n : null; };
const P = (a, ...keys) => { const p = a.params || {}; for (const k of keys) { const v = a['param_' + k] ?? p['param_' + k] ?? p[k]; if (v !== undefined && v !== null && v !== '') return v; } return null; };

// Город: поле ads-api, иначе первая часть адреса, похожая на город
const NOT_CITY = /(россия|область|край|республика|округ|район|р-н|ул\.|улица|проспект|пр-т|шоссе|переулок|бульвар|\d)/i;
// ads-api пишет город вместе с регионом: «Московская область, Москва» → «Москва»
const REGION = /(область|край|республика|округ|\bао\b|автономн)/i;
function normCity(s) {
  const parts = String(s || '').split(',').map((x) => x.replace(/^\s*(г\.|город)\s*/i, '').trim()).filter(Boolean);
  const city = parts.filter((x) => !REGION.test(x));
  return city.length ? city[city.length - 1] : '';
}
function cityOf(a) {
  const c = normCity(a.city || a.city1);
  if (c) return c;
  const part = String(a.address || '').split(',').map((x) => x.replace(/^\s*(г\.|город)\s*/i, '').trim()).find((x) => x && !NOT_CITY.test(x));
  return part || '';
}
// Комиссия: агентское вознаграждение в параметрах или в тексте — такое объявление не берём (обещаем «без комиссии»)
function hasFee(fee, text) {
  const f = String(fee ?? '').toLowerCase();
  if (f && !/^(0|нет|без|отсутств)/.test(f) && num(f)) return true;
  const t = String(text || '').toLowerCase().replace(/ё/g, 'е');
  if (/без\s+комисси|комисси[яи]\s*(нет|0\b|отсутств)/.test(t)) return false;
  return /(комисси[яию]|агентск[а-я]*\s+(вознагражд|услуг))[^.!?\n]{0,25}(\d|%|процент|половин)/.test(t);
}

function parse(a) {
  const src = SRC[+a.source_id]; if (!src) return null;
  if (+a.nedvigimost_type_id !== 2) return null;                 // не аренда
  if (![1, 3].includes(+a.person_type_id)) return null;          // не частное лицо
  const cat = +a.cat2_id, text = (String(a.title || '') + ' ' + String(a.description || '')).toLowerCase();
  let rooms = '', term = null, area = null, floor = null, floors = null, dep = null, fee = null;
  if (cat === 2) {
    const r = P(a, 2019); rooms = /студ/i.test(String(r || '')) ? 'Студия' : num(r) ? Math.min(5, num(r)) + 'к' : '';
    term = P(a, 2016); area = num(P(a, 2515)); floor = num(P(a, 2315)); floors = num(P(a, 2415)); dep = P(a, 6866); fee = P(a, 6862);
  } else if (cat === 3) {
    rooms = 'Комната'; term = P(a, 2574); area = num(P(a, 3038)); floor = num(P(a, 2838)); floors = num(P(a, 2938)); dep = P(a, 7188); fee = P(a, 7184);
  } else return null;
  if (term ? !/длительн/i.test(String(term)) : /посуточн|почасов/.test(text)) return null;   // только длительная
  if (hasFee(fee, a.description)) return null;
  const city = cityOf(a); if (!city) return null;
  const lat = num(a.coords && a.coords.lat), lng = num(a.coords && a.coords.lng);
  const created = mskToMs(a.time_source_created) || mskToMs(a.time) || Date.now();
  return {
    ext_id: String(a.id), src, url: /^https:\/\//.test(String(a.url || '')) ? String(a.url) : '', city,
    title: String(a.title || '').slice(0, 300), price: Math.round(num(a.price) || 0) || null,
    addr: String(a.address || '').slice(0, 300), metro: String(a.metro_only || a.metro || '').slice(0, 80), district: String(a.district_only || '').slice(0, 80),
    lat: lat && Math.abs(lat) > 1 ? lat : null, lng: lng && Math.abs(lng) > 1 ? lng : null,
    rooms, area, floor, floors, deposit: dep == null ? '' : String(dep).slice(0, 40), about: String(a.description || '').slice(0, 6000),
    created, updated: mskToMs(a.time_source_updated) || mskToMs(a.time) || created, actual: a.is_actual == null ? null : +a.is_actual,
  };
}

// Строка базы → квартира в формате модуля подбора
function toFlat(r) {
  return { id: r.n, n: r.n, src: r.src, srcName: SRC_NAME[r.src] || '', url: r.url, city: r.city, addr: r.addr, rooms: r.rooms, price: r.price || 0,
    deposit: r.deposit || '', about: r.about || '', whom: '', lat: r.lat, lng: r.lng, metro: r.metro || '', date: new Date(r.created || r.updated || 0).toISOString(),
    cd: { district: r.district || '', totalArea: r.area, floor: r.floor, floors: r.floors, amen: [] } };
}

function createAds({ db, cfg, log = console.log, onNew = async () => {} }) {
  let lastReq = 0, running = false;
  // объявления, собранные до исправления разбора города: «Регион, Город» → «Город»
  {
    const rows = db.all("SELECT n, city FROM listings WHERE city LIKE '%,%'");
    if (rows.length) {
      const st = db.db.prepare('UPDATE listings SET city = ?, city_key = ? WHERE n = ?');
      db.tx(() => { for (const r of rows) { const c = normCity(r.city); if (c) st.run(c, cityKey(c), r.n); } });
      db.run('DELETE FROM cities');
      log(`города исправлены у ${rows.length} объявлений`);
    }
  }
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  async function get(method, params) {
    const wait = lastReq + GAP - Date.now(); if (wait > 0) await sleep(wait);
    lastReq = Date.now();
    const url = cfg.ADS_API + '/' + method + '?' + new URLSearchParams({ user: cfg.ADS_USER, token: cfg.ADS_TOKEN, format: 'json', ...params });
    const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'Marta/1.0' }, signal: AbortSignal.timeout(60000) });
    let d; try { d = await r.json(); } catch (e) { throw new Error('ads-api не ответил (HTTP ' + r.status + ')'); }
    if (+d.code !== 200) { const e = new Error('ads-api: ' + (d.error || 'код ' + d.code)); e.code = +d.code; throw e; }
    return d;
  }
  const ins = () => db.db.prepare(`INSERT INTO listings(ext_id, src, url, city, city_key, title, price, addr, metro, district, lat, lng, rooms, area, floor, floors, deposit, about, created, updated, actual, added)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(ext_id) DO UPDATE SET url=excluded.url, city=excluded.city, city_key=excluded.city_key, title=excluded.title, price=COALESCE(excluded.price, listings.price), addr=excluded.addr,
      metro=excluded.metro, district=excluded.district, lat=COALESCE(excluded.lat, listings.lat), lng=COALESCE(excluded.lng, listings.lng), rooms=excluded.rooms,
      area=excluded.area, floor=excluded.floor, floors=excluded.floors, deposit=excluded.deposit, about=excluded.about, updated=excluded.updated,
      actual=COALESCE(excluded.actual, listings.actual)
    RETURNING n, added`);

  // Новые и обновлённые объявления с прошлого раза. Новые (впервые увиденные) уходят в onNew — для рассылки
  async function sync() {
    if (running || !cfg.ADS_USER || !cfg.ADS_TOKEN) return; running = true;
    const fresh = [];
    try {
      let from = +db.meta('ads_last') || Date.now() - cfg.ADS_BACKFILL_DAYS * 864e5;
      const first = !db.meta('ads_last');
      let limit = 1000, got = 0, kept = 0;
      for (let i = 0; i < 200; i++) {
        let d;
        try {
          d = await get('api', { category_id: '2,3', nedvigimost_type: '2', person_type: '1', withphone: '0', source: '1,3,4,6', sort: 'asc', limit: String(limit), date1: toMsk(from) });
        } catch (e) { if (e.code === 400 && limit > 50) { limit = 50; continue; } throw e; }
        const list = Array.isArray(d.data) ? d.data : [];
        got += list.length;
        const now = Date.now(), st = ins();
        db.tx(() => {
          for (const a of list) {
            const x = parse(a); if (!x) continue; kept++;
            const r = st.get(x.ext_id, x.src, x.url, x.city, cityKey(x.city), x.title, x.price, x.addr, x.metro, x.district, x.lat, x.lng, x.rooms, x.area, x.floor, x.floors, x.deposit, x.about, x.created, x.updated, x.actual, now);
            if (!first && r && r.added === now) fresh.push(r.n);
          }
        });
        const lt = list.length ? mskToMs(list[list.length - 1].time) : null;
        if (lt) db.setMeta('ads_last', Math.max(lt - 60e3, from));   // минута запаса: ads-api отдаёт с задержкой
        if (!(list.length >= limit || list.length === 50) || !lt || lt <= from) break;
        from = lt;
      }
      // Снятые с публикации (проверка актуальности ads-api) — раз в час
      if (Date.now() - (+db.meta('ads_check') || 0) > 3600e3) {
        try {
          const ch = await get('apigetcheckfeed', { is_actual: '0', source_id: '1,3,4,6', limit: '1000', date1: toMsk(Date.now() - 2 * 864e5) });
          const st = db.db.prepare('UPDATE listings SET actual=0 WHERE ext_id=?');
          db.tx(() => { for (const x of (Array.isArray(ch.data) ? ch.data : [])) st.run(String(x.id)); });
        } catch (e) { /* не важно */ }
        db.setMeta('ads_check', Date.now());
        db.run('DELETE FROM listings WHERE updated < ?', Date.now() - 45 * 864e5);
      }
      db.setMeta('ads_stat', JSON.stringify({ at: Date.now(), got, kept, fresh: fresh.length, error: '' }));
      if (got) log(`ads-api: получено ${got}, подходит ${kept}, новых ${fresh.length}`);
    } catch (e) {
      db.setMeta('ads_stat', JSON.stringify({ at: Date.now(), error: e.message }));
      log('ads-api: ' + e.message);
    } finally { running = false; }
    if (fresh.length) await onNew(fresh).catch((e) => log('рассылка: ' + e.message));
  }

  // Квартиры города для подбора: актуальные, с ценой и комнатностью, обновлялись за MAX_AGE дней
  function flatsOf(city, ids) {
    const since = Date.now() - cfg.MAX_AGE_DAYS * 864e5;
    const rows = ids
      ? db.all(`SELECT * FROM listings WHERE n IN (${ids.map(() => '?').join(',')})`, ...ids)
      : db.all('SELECT * FROM listings WHERE city_key = ? AND updated > ? AND (actual IS NULL OR actual <> 0) AND price > 0 AND rooms <> \'\'', cityKey(city), since);
    return rows.map(toFlat);
  }
  return { sync, flatsOf, parse };
}
module.exports = { createAds, parse, toFlat, cityOf, normCity, cityKey, hasFee, SRC_NAME };
