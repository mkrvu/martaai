'use strict';
// Марта: квартиры из CRM «Адреса», ИИ-подбор по правилам CRM (match.js), отправка квартир клиентам, настройки и журнал для админа.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { webmToOgg } = require('./ogg');
const { thumbAsync } = require('./thumb');
const wm = require('./wm');
const UALS = new AsyncLocalStorage();   // чей подбор сейчас идёт — чтобы считать расходы ИИ по сотрудникам

const DEF_CRM = 'https://adresacrm.ru';
const SYNC_MIN = 5;              // раз в сколько минут забирать квартиры из CRM
const LOG_MAX = 300;             // сколько подборов хранить в журнале
const Q_RETRY = +process.env.MARTA_Q_RETRY || 15000;   // пауза перед повтором шага отправки квартиры
const WATCH_MIN = +process.env.MARTA_WATCH_MIN || 30;            // не чаще чем раз в столько минут Марта проверяет новые квартиры для клиентов на сопровождении
const NOTES_MAX = 100;           // сколько комментариев Марте хранить на клиента

module.exports = function setupMarta({ db, save, DATA_DIR, OPENAI_API, TG_API, tg, send, body, storeMsg, bump, notify }) {
  const S = db.settings.marta = Object.assign({ crmUrl: DEF_CRM, crmToken: '', openaiKey: '', model: 'gpt-5.4-mini', priceIn: 0.75, priceOut: 4.5, usdRub: 80, dayTok: 2000, userTok: {}, prompts: {} }, db.settings.marta || {});
  if (!db.settings.photoSecret) { db.settings.photoSecret = crypto.randomBytes(24).toString('hex'); save(); }
  db.matchLog = db.matchLog || [];
  db.aiUsage = db.aiUsage || {};
  db.aiDay = db.aiDay || {};      // токены сотрудника за сегодня (день по Москве): db.aiDay[uid] = { d, t }
  db.aiUser = db.aiUser || {};     // расход ИИ по сотрудникам: db.aiUser[uid][YYYY-MM] = { calls, in, out, runs, w }
  db.picks = db.picks || {};       // последний подбор в каждом чате: db.picks[uid][chatId] = { at, text, res, sent: [] }
  db.clients = db.clients || {};   // клиент в чате: db.clients[uid][chatId] = { req, watch, notes: [{ at, k: 'req'|'note', text }] }
  const clientOf = (uid, chatId) => { const u = db.clients[uid] = db.clients[uid] || {}; return u[chatId] = u[chatId] || { req: '', watch: false, notes: [] }; };
  // комментарии риелтора о клиенте («не предлагать ЖК Арт-Сити») — в каждом подборе и в Слежке, отдельно от требований
  const cmtOf = (cl) => { const cm = (cl && cl.cmt) || []; return cm.length ? short('Комментарии риелтора о клиенте, учитывать обязательно: ' + cm.map((x) => x.text.replace(/[.\s]+$/, '')).join('; '), 1200) : ''; };
  const RUN = new Map();           // подборы, которые идут сейчас: 'uid:chatId' → { at, text }

  // ---------- квартиры из CRM ----------
  const CRM_FILE = path.join(DATA_DIR, 'crm.json'), PH_DIR = path.join(DATA_DIR, 'photos');
  fs.mkdirSync(PH_DIR, { recursive: true, mode: 0o700 });
  let crm = { objects: [], stations: [], prompts: {}, at: null };
  try { crm = Object.assign(crm, JSON.parse(fs.readFileSync(CRM_FILE, 'utf8'))); } catch (e) { /* ещё не забирали */ }
  const sync = { at: crm.at, error: null, busy: false, next: 0 };
  const watchNew = new Set(); let watchAt = Date.now(), watchBusy = false;
  const crmBase = () => String(S.crmUrl || DEF_CRM).trim().replace(/\/+$/, '');
  const RINFO = new Map();   // «Информация для риелторов»: id → { at, info }, только в памяти, на 10 минут
  async function crmGet(p, raw) {
    const r = await fetch(crmBase() + '/marta-api/v1' + p, { headers: { authorization: 'Bearer ' + S.crmToken }, signal: AbortSignal.timeout(30000) });
    if (r.status === 401) throw new Error('CRM не приняла ключ — скопируйте его заново в CRM: Интеграции и настройки → Марта (мессенджер)');
    if (r.status === 404 && !raw) throw new Error('В CRM нет API для Марты — обновите CRM');
    if (!r.ok) throw new Error('CRM ответила ' + r.status);
    return raw ? r : r.json();
  }
  async function syncNow() {
    if (sync.busy) return;
    if (!S.crmToken) { sync.error = 'Не задан ключ CRM'; return; }
    sync.busy = true;
    try {
      const [o, st, pr] = await Promise.all([crmGet('/objects'), crmGet('/stations').catch(() => ({ stations: crm.stations })), crmGet('/prompts').catch(() => crm.prompts)]);
      // точки, найденные Мартой по адресу, переносим на свежие данные
      const old = new Map(crm.objects.map((x) => [x.id, x]));
      for (const x of o.objects) { const p = old.get(x.id); if (x.lat == null && p && p.lat != null && p.addr === x.addr) { x.lat = p.lat; x.lng = p.lng; } }
      if (old.size) for (const x of o.objects) if (!old.has(x.id)) watchNew.add(x.id);
      crm = { objects: o.objects, errors: o.errors || [], stations: st.stations || [], prompts: pr || {}, at: new Date().toISOString() };
      fs.writeFileSync(CRM_FILE + '.tmp', JSON.stringify(crm), { mode: 0o600 }); fs.renameSync(CRM_FILE + '.tmp', CRM_FILE);
      sync.at = crm.at; sync.error = null;
    } catch (e) { sync.error = e.name === 'TimeoutError' ? 'CRM не ответила за 30 секунд' : e.cause ? 'нет связи с CRM (' + (e.cause.code || e.cause.message) + ')' : e.message; }
    finally { sync.busy = false; if (watchNew.size) setTimeout(() => watchTick().catch(() => {}), 1000).unref(); }
  }
  setInterval(() => syncNow().catch(() => {}), SYNC_MIN * 60e3).unref();
  setTimeout(() => syncNow().catch(() => {}), 3000).unref();

  // ---------- подбор ----------
  const mon = (uid) => { const m = day().slice(0, 7), u = db.aiUser[uid] = db.aiUser[uid] || {}; const x = u[m] = u[m] || { calls: 0, in: 0, out: 0, runs: 0, w: 0 }; x.off = x.off || 0; x.sent = x.sent || 0; x.scr = x.scr || 0; return x; };
  // экранное время: страница открыта и видна — раз в минуту пинг, засчитываем не больше минуты между пингами (несколько вкладок не удваивают)
  const lastPing = new Map();
  const day = () => new Date(Date.now() + 3 * 36e5).toISOString().slice(0, 10);   // день по Москве
  // дневной лимит токенов: у сотрудника свой (userTok) или общий (dayTok); 0 — без лимита. Обнуляется в 23:00 по Москве
  const tokDay = () => new Date(Date.now() + 4 * 36e5).toISOString().slice(0, 10);   // «день» лимита начинается в 23:00 МСК
  if (!S.statBf) {
    for (const [uid, all] of Object.entries(db.picks || {})) for (const pk of Object.values(all)) {
      const ids = new Set(((pk.res && pk.res.ok && pk.res.items) || []).map((x) => x.id)); if (!ids.size) continue;
      const x = mon(uid); x.off += ids.size; x.sent += (pk.sent || []).filter((id) => ids.has(id)).length;
    }
    S.statBf = 1; save();
  }
  const tokToday = (uid) => { const d = tokDay(), x = db.aiDay[uid]; return x && x.d === d ? x : (db.aiDay[uid] = { d, t: 0 }); };
  // токен платформы = 1000 токенов OpenAI (входящие и исходящие вместе). Лимиты — в токенах платформы
  const PT = 1000;
  if (!S.tokPlat) { S.dayTok = 2000; for (const k of Object.keys(S.userTok || {})) S.userTok[k] = Math.max(1, Math.round(S.userTok[k] / PT)); S.tokPlat = 1; save(); }
  const tokLimit = (uid) => { const v = S.userTok && S.userTok[uid]; return v != null ? +v : +S.dayTok || 0; };
  const tokState = (uid) => { const lim = tokLimit(uid), used = Math.round(tokToday(uid).t / PT); return { used, limit: lim, over: !!lim && tokToday(uid).t >= lim * PT, reset: Date.parse(tokDay() + 'T00:00:00+04:00') + 864e5 }; };
  const OVER_TEXT = 'Дневной лимит токенов исчерпан. Подбор снова заработает в 23:00 по Москве или после того, как администратор увеличит лимит';
  // подбор — эталонный код CRM (marta-podbor/core.js как есть, через переходник podbor.js);
  // старый match.js остаётся только для «не предлагать …» в комментарии риелтора (исключение из уже собранной подборки)
  const mOpts = {
    getSettings: () => ({ openaiKey: S.openaiKey, openaiBase: OPENAI_API, model: S.model || 'gpt-5.4-mini', geoApi: process.env.GEO_API || '',
      prompts: { loc: S.prompts.loc || crm.prompts.loc || null, comp: S.prompts.comp || crm.prompts.comp || null, flat: S.prompts.flat || crm.prompts.flat || null } }),
    getPool: () => crm.objects,
    getStations: () => crm.stations,
    onUsage: (u) => { const d = db.aiUsage[day()] = db.aiUsage[day()] || { calls: 0, in: 0, out: 0 }; d.calls++; d.in += u.prompt_tokens || 0; d.out += u.completion_tokens || 0;
      const st = UALS.getStore(); if (st) { const x = mon(st.uid); x.calls++; x.in += u.prompt_tokens || 0; x.out += u.completion_tokens || 0; tokToday(st.uid).t += (u.prompt_tokens || 0) + (u.completion_tokens || 0); } },
  };
  const oldMatch = require('./match')(mOpts);
  const matcher = Object.assign(require('./podbor')({ ...mOpts, exclude: (t, ids, pool) => oldMatch.excluded(t, ids, { pool }) }), { excluded: (...a) => oldMatch.excluded(...a) });
  const sign = (f) => crypto.createHmac('sha256', db.settings.photoSecret).update(f).digest('hex').slice(0, 20);
  const photoUrl = (base, f) => `${base}/p/${f}?s=${sign(f)}`;
  const baseOf = (req) => (String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || req.headers['x-forwarded-host'] ? 'https' : 'http') + '://' + String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const short = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
  // ---------- Метро: сколько минут пешком (как в Кейби) ----------
  // Для дома берём до 3 ближайших станций не дальше 2,5 км по прямой и строим пеший маршрут (бесплатный OSRM,
  // запросы по одному с паузой — так просят его правила). «У метро» — не дальше 25 минут пешком.
  // Пока маршрут не посчитан или сервис недоступен — оценка по прямой (×1,3 на петляние улиц, 75 м в минуту).
  const ROUTE = process.env.MARTA_ROUTING || 'https://routing.openstreetmap.de/routed-foot/route/v1/driving/';
  const W_STRAIGHT = 2500, W_MAX = 25, W_PAUSE = +process.env.MARTA_ROUTE_PAUSE || 1500, WALKS = [5, 10, 15, 20, 25];
  const BUNDLED_ST = require('./marta-podbor/stations').map((x) => ({ name: x.name, lat: +x.lat, lng: +x.lng }));
  const stationsList = () => { const st = (crm.stations || []).filter((x) => x && x.name && Number.isFinite(+x.lat) && Number.isFinite(+x.lng) && +x.lat).map((x) => ({ name: String(x.name), lat: +x.lat, lng: +x.lng })); return st.length ? st : BUNDLED_ST; };
  const hav = (a, b) => { const r = Math.PI / 180, dLa = (b[0] - a[0]) * r, dLo = (b[1] - a[1]) * r, x = Math.sin(dLa / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLo / 2) ** 2; return 12742000 * Math.asin(Math.sqrt(x)); };
  const llOf = (o) => { const la = +o.lat, lo = +o.lng; return Number.isFinite(la) && Number.isFinite(lo) && la && lo ? [la, lo] : null; };
  const wKey = (ll) => ll[0].toFixed(5) + ',' + ll[1].toFixed(5);
  const wEst = (d) => Math.max(1, Math.ceil(d * 1.3 / 75));
  db.walk = db.walk || {};   // координаты дома → { at, st: { станция: минут }, e: 1 — оценка, маршрут не построился }
  // минуты пешком до станции: посчитанный маршрут или оценка; names — только эти станции (иначе любая)
  function walkList(o, names) {
    const ll = llOf(o); if (!ll) return [];
    const st = stationsList().filter((x) => !names || names.includes(x.name)), w = db.walk[wKey(ll)];
    return st.map((x) => { const d = hav(ll, [x.lat, x.lng]); if (d > W_STRAIGHT) return null; const m = w && w.st && w.st[x.name] != null ? w.st[x.name] : wEst(d); return { n: x.name, m, a: !w || !!w.e || w.st[x.name] == null }; })
      .filter((x) => x && x.m <= W_MAX).sort((a, b) => a.m - b.m);
  }
  const walkNear = (o) => walkList(o)[0] || null;
  let wBusy = false, wFail = 0, wDown = 0;
  async function routeMin(ll, s) {
    const r = await fetch(`${ROUTE}${ll[1]},${ll[0]};${s.lng},${s.lat}?overview=false`, { headers: { 'user-agent': 'MartaAI/1.0' }, signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    if (j.code !== 'Ok' || !j.routes || !j.routes.length) throw new Error('маршрут: ' + j.code);
    return Math.max(1, Math.ceil(j.routes[0].duration / 60));
  }
  async function walkTick() {
    if (wBusy || !crm.objects.length) return; wBusy = true; let n = 0;
    try {
      const st = stationsList(), sig = st.map((x) => x.name + x.lat.toFixed(4) + x.lng.toFixed(4)).join('|');
      if (db.walkSig !== sig) { db.walk = {}; db.walkSig = sig; }   // станции поменялись — считаем заново
      for (const o of crm.objects) {
        const ll = llOf(o); if (!ll) continue;
        const k = wKey(ll), old = db.walk[k];
        if (old && !(old.e && Date.now() - old.at > 864e5)) continue;   // оценку пробуем уточнить раз в сутки
        const near = st.map((x) => ({ x, d: hav(ll, [x.lat, x.lng]) })).sort((a, b) => a.d - b.d).filter((y, i) => i < 3 && y.d <= W_STRAIGHT);
        const out = {}; let e = 0;
        for (const { x, d } of near) {
          if (Date.now() < wDown) { out[x.name] = wEst(d); e = 1; continue; }
          try { out[x.name] = await routeMin(ll, x); wFail = 0; } catch (er) { out[x.name] = wEst(d); e = 1; if (++wFail >= 5) { wDown = Date.now() + 3600e3; console.error('метро: сервис маршрутов не отвечает, час считаю по прямой:', er.message); } }
          await sleep(W_PAUSE);
        }
        db.walk[k] = { at: Date.now(), st: out, ...(e ? { e: 1 } : {}) };
        if (++n % 20 === 0) save();
      }
    } finally { wBusy = false; if (n) save(); }
  }
  setInterval(() => walkTick().catch((e) => console.error('метро:', e.message)), 60000).unref();
  setTimeout(() => walkTick().catch((e) => console.error('метро:', e.message)), 15000).unref();

  // ---------- новизна: сколько суток назад размещено объявление ----------
  // Кейби и наши объекты: 100% первые сутки, дальше −20% в сутки, не ниже 20%.
  // Собственники (Авито, ЦИАН, Яндекс, Юла): 100 / 70 / 45 / 30, с 5-х суток 20%.
  // В общий процент идёт с весом FRESH_W; отбор квартир по совпадению от новизны не зависит
  const FRESH_W = 2 / 3;   // вес новизны в общем проценте — в полтора раза меньше остальных: старое объявление теряет не больше ~15 пунктов
  const FRESH_OWN = [100, 80, 60, 40, 20], FRESH_SOBY = [100, 70, 45, 30, 20];
  function freshOf(f, now = Date.now()) {
    const t = Date.parse((f && (f.created || f.updated)) || 0); if (!t) return null;
    const d = Math.max(0, Math.floor((now - t) / 864e5)), tbl = ['av', 'ci', 'ya', 'yu', 'ads'].includes(f.src) ? FRESH_SOBY : FRESH_OWN;
    return { pct: tbl[Math.min(d, tbl.length - 1)], d };
  }
  const freshWhy = (d) => 'размещено ' + (d === 0 ? 'меньше суток назад' : d === 1 ? 'вчера' : d + ' ' + (d % 10 === 1 && d % 100 !== 11 ? 'день' : d % 10 >= 2 && d % 10 <= 4 && (d % 100 < 10 || d % 100 >= 20) ? 'дня' : 'дней') + ' назад');
  // подборка для телефона: новизна считается на момент показа, общий процент — взвешенное среднее четырёх
  function withFresh(pk) {
    if (!pk || !pk.res || !pk.res.ok || !Array.isArray(pk.res.items)) return pk;
    const by = new Map(crm.objects.map((o) => [o.id, o])), now = Date.now();
    const items = pk.res.items.map((x) => {
      const o = by.get(x.id), fr = freshOf(o ? { src: o.src || 'crm', created: o.created, updated: o.updated } : x.flat, now); if (!fr) return x;
      const p = x.parts || {}, three = ['loc', 'comp', 'flat'].every((k) => typeof p[k] === 'number');
      return { ...x, parts: x.parts ? { ...p, fresh: fr.pct } : null, fresh: fr.pct, whys: { ...(x.whys || {}), fresh: freshWhy(fr.d) },
        score: three ? Math.round((p.loc + p.comp + p.flat + FRESH_W * fr.pct) / (3 + FRESH_W)) : x.score };
    });
    return { ...pk, res: { ...pk.res, items } };
  }
  function card(o, base) {
    const d = o.cd || {};
    return { id: o.id, addr: o.addr, rooms: o.rooms, price: o.price, deposit: o.deposit || 0, ku: !!(o.ku || d.utilIncluded), area: d.totalArea || null, kitchen: d.kitchenArea || null,
      floor: d.floor ?? null, floors: d.floors ?? null, district: d.district || '', repair: d.repair || '', amen: Array.isArray(d.amen) ? d.amen : [],
      about: short(o.about, 1500), whom: short(o.whom, 300), src: o.src || 'crm', metro: o.metro || '', walk: walkNear(o), created: o.created, updated: o.updated, lat: o.lat, lng: o.lng,
      photos: (o.photos || []).slice(0, 30).map((f) => photoUrl(base, f) + '&w=1') };
  }

  // ---------- фото: подписанная ссылка, без входа (её открывает и Telegram) ----------
  // фото из CRM — один раз скачиваем и храним у себя
  const PH_RUN = new Map();   // одно и то же фото не качаем дважды одновременно
  function photoFile(f) {
    const file = path.join(PH_DIR, f);
    if (fs.existsSync(file)) return Promise.resolve(file);
    if (PH_RUN.has(f)) return PH_RUN.get(f);
    const run = (async () => {
      const r = await crmGet('/photo/' + f, true);
      if (!r.ok) return null;
      fs.writeFileSync(file + '.tmp', Buffer.from(await r.arrayBuffer()), { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
      return file;
    })().finally(() => PH_RUN.delete(f));
    PH_RUN.set(f, run); return run;
  }
  // уменьшенная копия (до 1080 px, в 5–15 раз легче): t-<имя>; не JPEG или уже маленькое — пометка .none, отдаём оригинал
  const TH_RUN = new Map();
  function thumbFile(f, small) {
    const t = path.join(PH_DIR, (small ? 's-' : 't-') + f), key = (small ? 's:' : '') + f;
    if (fs.existsSync(t)) return Promise.resolve(t);
    if (fs.existsSync(t + '.none')) return Promise.resolve(null);
    if (TH_RUN.has(key)) return TH_RUN.get(key);
    const run = (async () => {
      const src = await photoFile(f); if (!src) return null;
      const out = await thumbAsync(fs.readFileSync(src), small ? 360 : 1080, small ? 72 : 78);
      if (!out) { fs.writeFileSync(t + '.none', ''); return null; }
      fs.writeFileSync(t + '.tmp', out, { mode: 0o600 }); fs.renameSync(t + '.tmp', t); return t;
    })().catch(() => null).finally(() => TH_RUN.delete(key));
    TH_RUN.set(key, run); return run;
  }
  // как только подборка готова — заранее забираем фото из CRM (сначала первые фото всех квартир, потом остальные),
  // чтобы у риелтора подборка открывалась сразу, а не ждала CRM на каждом фото
  const PF_Q = [], PF_SET = new Set(); let pfRun = 0;
  function prefetch(ids) {
    const by = new Map(crm.objects.map((o) => [o.id, o])), lists = ids.map((id) => (by.get(id) || {}).photos || []);
    // 10 — столько плиток в коллаже; первое фото — крупная копия, остальные — ещё и маленькая (360 px) для плиток
    const done = (f, k) => fs.existsSync(path.join(PH_DIR, 't-' + f + '.none')) || (fs.existsSync(path.join(PH_DIR, 't-' + f)) && (!k || fs.existsSync(path.join(PH_DIR, 's-' + f)) || fs.existsSync(path.join(PH_DIR, 's-' + f + '.none'))));
    for (let k = 0; k < 10; k++) for (const ph of lists) { const f = ph[k]; if (f && !PF_SET.has(f) && !done(f, k)) { PF_SET.add(f); PF_Q.push([f, k]); } }
    while (pfRun < 4 && PF_Q.length) { pfRun++; (async () => { while (PF_Q.length) { const [f, k] = PF_Q.shift(); try { await photoFile(f); await thumbFile(f); if (k) await thumbFile(f, true); } catch {} PF_SET.delete(f); } })().finally(() => pfRun--); }
  }
  // ---------- водяной знак площадки ----------
  // Фото с Авито, ЦИАН, Яндекса и Юлы клиенту уходят только очищенными от знака (wm.js). Чистим один раз на квартиру,
  // в фоне, как только она попала в подборку: w-<фото> — очищенная копия до 2560 px, wm-<id>.json — итог по квартире.
  // Не удалось очистить фото — оно клиенту не уходит; не осталось ни одного — квартира не уходит, очередь идёт дальше
  const WM = { av: 'avito', ci: 'cian', ya: 'yandex', yu: 'youla', ads: 'avito' }, WMN = { avito: 'Авито', cian: 'ЦИАН', yandex: 'Яндекс', youla: 'Юла' };
  const wmOf = (o) => (o && WM[o.src]) || null;
  const wmRes = (id) => { try { return JSON.parse(fs.readFileSync(path.join(PH_DIR, 'wm-' + id + '.json'), 'utf8')); } catch { return null; } };
  const wmPlatAt = (pl) => { try { return fs.statSync(wm.cachePath(PH_DIR, pl)).mtimeMs; } catch { return 0; } };
  // итог ещё годится: те же фото, и с тех пор площадка не «выучила» знак заново (тогда пробуем непочищенные ещё раз)
  const wmFresh = (o, r) => { const want = (o.photos || []).slice(0, 30); if (!r || r.v !== wm.WM_V || r.ov !== wm.OUT_V || r.files.length !== want.length || want.some((f, i) => r.files[i] !== f)) return false;
    return r.ok.every((x, i) => x !== 1 || fs.existsSync(path.join(PH_DIR, 'w-' + want[i]))) && (r.ok.every((x) => x === 1) || wmPlatAt(wmOf(o)) <= r.at); };
  const WM_RUN = new Map();
  function wmClean(o) {
    const pl = wmOf(o); if (!pl) return Promise.resolve(null);
    const r0 = wmRes(o.id); if (wmFresh(o, r0)) return Promise.resolve(r0);
    if (WM_RUN.has(o.id)) return WM_RUN.get(o.id);
    const run = (async () => {
      const want = (o.photos || []).slice(0, 30), bufs = [];
      for (const f of want) bufs.push(await photoBuf(f));
      const have = want.map((f, i) => bufs[i] ? i : -1).filter((i) => i >= 0);
      let out = have.length ? await wm.cleanAsync(have.map((i) => bufs[i]), pl, PH_DIR, o.id) : [];
      if (out && out.error) { console.error('водяной знак:', o.id, out.error); out = await wm.cleanAsync(have.map((i) => bufs[i]), pl, PH_DIR, o.id); }   // поток упал — ещё раз
      if (!out || out.error) throw new Error('очистка фото не удалась' + (out && out.error ? ': ' + out.error : ''));
      const ok = want.map(() => 'фото не загрузилось из CRM');
      const rs = want.map(() => null), hw = want.map(() => '');
      have.forEach((i, k) => { const x = out[k]; if (x) { rs[i] = x.resid == null ? null : x.resid; hw[i] = x.how || ''; } });
      have.forEach((i, k) => { const x = out[k]; if (x && x.buf) { const t = path.join(PH_DIR, 'w-' + want[i]); fs.writeFileSync(t + '.tmp', Buffer.from(x.buf), { mode: 0o600 }); fs.renameSync(t + '.tmp', t); ok[i] = 1; } else ok[i] = (x && x.why) || 'не очищено'; });
      const r = { files: want, ok, rs, hw, at: Date.now(), pl, v: wm.WM_V, ov: wm.OUT_V };
      fs.writeFileSync(path.join(PH_DIR, 'wm-' + o.id + '.json'), JSON.stringify(r), { mode: 0o600 });
      if (ok.some((x) => x !== 1)) console.log('водяной знак: квартира', o.id, WMN[pl], 'очищено', ok.filter((x) => x === 1).length, 'из', want.length);
      return r;
    })().finally(() => WM_RUN.delete(o.id));
    WM_RUN.set(o.id, run); return run;
  }
  // только чтение: итоги очистки для ежедневной проверки. Доступ по ключу из админки (Bearer), без входа и без данных клиентов
  const REV_HIT = []; 
  function reviewWm(req, res) {
    const now = Date.now(); while (REV_HIT.length && now - REV_HIT[0] > 60000) REV_HIT.shift();
    if (REV_HIT.length >= 20) return send(res, 429, { error: 'Слишком часто' }, req); REV_HIT.push(now);
    const h = db.settings.reviewKeyH, m = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/);
    const got = m ? crypto.createHash('sha256').update(m[1]).digest() : null;
    if (!h || !got || !crypto.timingSafeEqual(got, Buffer.from(h, 'hex'))) return send(res, 401, { error: 'Нужен ключ' }, req);
    db.settings.reviewSeenAt = now; save();
    // ?since=<мс> — все квартиры, очищенные с этого времени (до 300 на площадку), иначе последние 15
    const since = +new URL(req.url, 'http://x').searchParams.get('since') || 0;
    const b = baseOf(req), plats = {};
    for (const pl of ['avito', 'cian', 'yandex', 'youla']) {
      const all = crm.objects.filter((o) => wmOf(o) === pl && (o.photos || []).length), done = all.map((o) => [o, wmRes(o.id)]).filter(([, r]) => r);
      const why = {}; let n = 0, okN = 0;
      for (const [, r] of done) r.ok.forEach((x) => { n++; if (x === 1) okN++; else why[x] = (why[x] || 0) + 1; });
      plats[pl] = { flats: all.length, checked: done.length, photos: n, cleaned: okN, why, learned: wm.hasCache(PH_DIR, pl), queued: WMQ.length,
        list: done.filter(([, r]) => !since || r.at >= since).sort((x, y) => y[1].at - x[1].at).slice(0, since ? 300 : 15).map(([o, r]) => ({ id: o.id, at: r.at, v: r.v, ov: r.ov,
          photos: r.files.map((f, i) => ({ orig: photoUrl(b, f) + '&w=1', clean: r.ok[i] === 1 ? photoUrl(b, 'w-' + f) : null, why: r.ok[i] === 1 ? '' : r.ok[i], resid: r.rs ? r.rs[i] : null, how: r.hw ? r.hw[i] : '' })) })) };
    }
    send(res, 200, { at: now, wmV: wm.WM_V, outV: wm.OUT_V, diag: { ...WM_DIAG, busy: wmBusy, queued: WMQ.length }, plats }, req);
  }
  // фоном, по одной квартире: очистка — секунды процессора на квартиру
  const WMQ = []; let wmBusy = false; const WM_DIAG = { up: Date.now(), done: 0, err: null, requeued: null };
  function wmPrefetch(ids) {
    const by = new Map(crm.objects.map((o) => [o.id, o]));
    for (const id of ids) { const o = by.get(id); if (wmOf(o) && (o.photos || []).length && !WMQ.includes(id) && !wmFresh(o, wmRes(id))) WMQ.push(id); }
    if (wmBusy) return; wmBusy = true;
    (async () => { while (WMQ.length) { const id = WMQ.shift(), o = crm.objects.find((x) => x.id === id); if (o) try { await wmClean(o); WM_DIAG.done++; } catch (e) { WM_DIAG.err = { at: Date.now(), id: o.id, msg: String(e.message).slice(0, 200) }; console.error('водяной знак:', e.message); } } })().finally(() => { wmBusy = false; });
  }
  // после смены версии очистки (OUT_V) уже проверенные квартиры пересчитываем сразу, а не когда их снова предложат:
  // иначе в итогах долго висят старые отказы
  setTimeout(() => { try { const ids = crm.objects.filter((o) => { const r = wmOf(o) && wmRes(o.id); return r && (r.v !== wm.WM_V || r.ov !== wm.OUT_V); }).map((o) => o.id); WM_DIAG.requeued = ids.length; wmPrefetch(ids); } catch (e) { console.error('водяной знак: пересчёт', e.message); } }, 60000).unref();

  // ---------- бот «Антизнак»: риелтор присылает квартиру или фото клиента — получает фото без водяных знаков ----------
  // Чат только внутри Марты. db.wmb[uid] — последние 40 запросов: { id, at, k: 'flat'|'photo', fid, chat, title, st, files, n, why }
  db.wmb = db.wmb || {};
  const WMB_MAX = 40, WMB_PL = ['avito', 'cian', 'yandex', 'youla'];
  for (const L of Object.values(db.wmb)) for (const it of L) if (it.st === 'run') { it.st = 'err'; it.why = 'Сервер перезапускался — пришлите ещё раз'; }
  const wmbList = (uid) => (db.wmb[uid] = db.wmb[uid] || []);
  const flatTitle = (o) => { const c = card(o, ''); return [c.rooms, c.area ? c.area + ' м²' : '', c.addr].filter(Boolean).join(', '); };
  async function tgBuf(fileId) {
    const fi = await tg('getFile', { file_id: fileId });
    const r = await fetch(`${TG_API}/file/bot${db.settings.botToken}/${fi.file_path}`, { signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error('фото не скачалось из Telegram');
    return Buffer.from(await r.arrayBuffer());
  }
  async function wmbRun(uid, it) {
    try {
      if (it.k === 'flat') {
        const o = crm.objects.find((x) => x.id === it.fid); if (!o) throw new Error('Квартиры уже нет в базе');
        const want = (o.photos || []).slice(0, 30); if (!want.length) throw new Error('У квартиры нет фото');
        if (!wmOf(o)) { for (const f of want) await photoFile(f); it.files = want.filter((f) => fs.existsSync(path.join(PH_DIR, f))); it.n = want.length; it.why = 'Знака нет: квартира не с площадки, фото как есть'; }
        else { const r = await wmClean(o); it.files = r.files.filter((f, i) => r.ok[i] === 1).map((f) => 'w-' + f); it.n = want.length;
          if (it.files.length < it.n) it.why = it.files.length ? `Не получилось очистить ${it.n - it.files.length} из ${it.n} — их не показываю` : 'Знак убрать не получилось ни на одном фото'; }
      } else {
        const ch = (db.chats[uid] || {})[it.chat]; if (!ch) throw new Error('Чат не найден');
        const ms = it.ids.map((id) => ch.msgs.find((x) => x.id === id)).filter((x) => x && x.f && (x.k === 'photo' || x.w));
        if (!ms.length) throw new Error('В сообщении нет фото');
        const bufs = []; for (const m of ms) bufs.push(await tgBuf(m.f));
        // площадка неизвестна: пробуем знаки, которые Марта уже знает, берём ту, где очистилось больше всего фото
        let best = null;
        for (const pl of WMB_PL) {
          if (!wm.hasCache(PH_DIR, pl) && bufs.length < 3) continue;
          const out = await wm.cleanAsync(bufs, pl, PH_DIR, null); if (!out || out.error) continue;
          const n = out.filter((x) => x && x.buf).length; if (n && (!best || n > best.n)) best = { pl, out, n };
        }
        it.n = bufs.length; it.files = [];
        if (best) { best.out.forEach((x, i) => { if (!x || !x.buf) return; const f = `wb-${uid}-${it.id}-${i}.jpg`; fs.writeFileSync(path.join(PH_DIR, f), Buffer.from(x.buf), { mode: 0o600 }); it.files.push(f); });
          it.pl = WMN[best.pl]; if (best.n < it.n) it.why = `Знак ${WMN[best.pl]} убран с ${best.n} из ${it.n} фото, остальные не показываю`; }
        else it.why = 'Знакомого водяного знака не нашла. Если он там есть, пришлите квартиру из Базы — по ней я учусь';
      }
      it.st = 'ok';
    } catch (e) { it.st = 'err'; it.why = e.message || 'Не получилось'; }
    it.done = Date.now(); bump && bump(uid); save();
  }
  function wmbAdd(uid, x) {
    const L = wmbList(uid), it = { id: (L.length ? L[L.length - 1].id : 0) + 1, at: Date.now(), st: 'run', files: [], ...x };
    L.push(it); if (L.length > WMB_MAX) { for (const old of L.splice(0, L.length - WMB_MAX)) for (const f of old.files || []) if (f.startsWith('wb-')) try { fs.unlinkSync(path.join(PH_DIR, f)); } catch {} }
    save(); wmbRun(uid, it); return it;
  }
  const wmbPub = (it, base) => ({ id: it.id, at: it.at, k: it.k, fid: it.fid, title: it.title, st: it.st, n: it.n || 0, why: it.why || '', done: it.done || 0,
    photos: (it.files || []).map((f) => photoUrl(base, f)) });

  // Telegram сам по ссылке фото не скачивает (наш сервер ему недоступен) — загружаем файлы
  async function tgForm(method, fields, files) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    for (const [k, f] of Object.entries(files)) { const o = Buffer.isBuffer(f) ? { buf: f, type: 'image/jpeg', name: k + '.jpg' } : f; fd.append(k, new Blob([o.buf], { type: o.type }), o.name); }
    const r = await fetch(`${TG_API}/bot${db.settings.botToken}/${method}`, { method: 'POST', body: fd, signal: AbortSignal.timeout(120000) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.description || 'HTTP ' + r.status);
    return j.result;
  }
  // приложение открыто с другого адреса (GitHub Pages): чтобы «Сохранить все фото» и «Переслать» могли скачать фото
  // в файл, браузеру нужен этот заголовок. Ссылки на фото и так подписаны, входа они не дают
  const PH_CORS = { 'access-control-allow-origin': '*' };
  async function photo(req, res, f) {
    const url = new URL(req.url, 'http://x');
    if (f.startsWith('w-') || f.startsWith('wb-')) {   // очищенная от знака копия (для проверки в админке и для бота «Антизнак»)
      const file = path.join(PH_DIR, f);
      if (url.searchParams.get('s') !== sign(f) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', ...PH_CORS });
      return fs.createReadStream(file).pipe(res);
    }
    if (!/^(?:[a-f0-9]{32}|kb-\d+-\d+|ad-\d+-\d+)\.jpg$/.test(f) || url.searchParams.get('s') !== sign(f)) { res.writeHead(404); return res.end(); }
    const file = path.join(PH_DIR, f);
    try {
      if (!await photoFile(f)) { res.writeHead(404); return res.end(); }
      // ?w=1 — лёгкая копия для подборки (оригинал уходит клиенту в Telegram)
      const w = url.searchParams.get('w'), t = w ? await thumbFile(f, w === 's') : null;
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=604800', 'x-content-type-options': 'nosniff', ...PH_CORS });
      fs.createReadStream(t || file).pipe(res);
    } catch (e) { res.writeHead(502); res.end(); }
  }

  // ---------- текст квартиры для клиента ----------
  const fmt = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const REP = { cosmetic: 'косметический ремонт', euro: 'евроремонт', design: 'дизайнерский ремонт', no: 'без ремонта' };
  // Текст квартиры для клиента — по шаблону агентства, только то, что известно (без описания):
  // Однокомнатная / ЖК … / Ул … / 30000 +ку / залог 15000 / 5 этаж / 52м² / мебель… / Комиссия 80% / Приволжский район
  const ROOMW = { 'Комната': 'Комната', 'Студия': 'Студия', '1к': 'Однокомнатная', '2к': 'Двухкомнатная', '3к': 'Трёхкомнатная', '4к': 'Четырёхкомнатная', '5к': 'Пятикомнатная',
    'Евро2к': 'Евродвушка', 'Евро3к': 'Евротрёшка', 'Евро4к': 'Евро четырёхкомнатная', 'Дом': 'Дом', 'Таунхаус': 'Таунхаус' };
  const AMW = { HasFurniture: 'мебель', HasKitchenFurniture: 'кухонная мебель', HasFridge: 'холодильник', HasWasher: 'стиральная машина', HasDishwasher: 'посудомоечная машина',
    HasTv: 'телевизор', HasConditioner: 'кондиционер', HasInternet: 'интернет', HasBathtub: 'ванна', HasShower: 'душевая кабина', ChildrenAllowed: 'можно с детьми', PetsAllowed: 'можно с животными' };
  const clean = (t) => String(t || '').replace(/[·•—–]/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const cap1 = (t) => t ? t[0].toUpperCase() + t.slice(1) : t;
  function caption(o) {
    const d = o.cd || {}, L = [];
    L.push(ROOMW[o.rooms] || clean(o.rooms));
    const jk = String(o.addr || '').match(/ЖК\s*[«"]?([^,»"]+)[»"]?/i); if (jk) L.push('ЖК ' + clean(jk[1]));
    const addr = clean(String(o.addr || '').replace(/^(Россия,\s*)?(Республика Татарстан( \(Татарстан\))?,\s*)?((г\.?\s*)?Казань,\s*)?/i, '').replace(/,?\s*ЖК\s*[«"]?[^,»"]+[»"]?/i, '').replace(/^,\s*/, '')).replace(/\s*,\s*/g, ' ');
    if (addr) L.push(cap1(addr));
    if (o.price) L.push(Math.round(o.price) + (o.ku || d.utilIncluded ? ' ку включены' : ' +ку'));
    if (o.deposit) L.push('залог ' + Math.round(o.deposit));
    if (d.floor != null && d.floor !== '') L.push(d.floor + ' этаж');
    if (d.totalArea) L.push(String(d.totalArea).replace('.', ',') + 'м²');
    const am = (Array.isArray(d.amen) ? d.amen : []).map((k) => AMW[k]).filter(Boolean); if (am.length) L.push(cap1(am.join(', ')));
    if (d.clientFee != null && d.clientFee !== '' && +d.clientFee >= 0) L.push('Комиссия ' + (+d.clientFee) + '%');
    if (d.district) L.push(clean(d.district).replace(/\s*(р-н|район)$/i, '') + ' район');
    return L.filter(Boolean).join('\n').slice(0, 1000);
  }

  // ---------- откуда брать квартиры: наши, Кейби, объявления собственников (Авито, ЦИАН, Яндекс, Юла) ----------
  // как фильтр «Откуда показывать объекты» в CRM. Наши и Кейби — все; объявления собственников — не старше age часов (по умолчанию 5 суток)
  const SRCS = ['crm', 'kb', 'av', 'ci', 'ya', 'yu'], SOBY = new Set(['av', 'ci', 'ya', 'yu', 'ads']), AGES = [6, 12, 24, 48, 72, 120, 168, 336, 720];
  const srcKey = (o) => SRCS.includes(o.src || 'crm') ? (o.src || 'crm') : SOBY.has(o.src) ? 'av' : 'crm';
  const DEF_F = { src: SRCS.slice(), age: 120 };
  const normF = (f) => { if (!f || typeof f !== 'object') return { ...DEF_F, src: DEF_F.src.slice() };
    const src = Array.isArray(f.src) ? SRCS.filter((k) => f.src.includes(k)) : DEF_F.src.slice();
    const names = new Set(stationsList().map((x) => x.name)), ms = Array.isArray(f.ms) ? [...new Set(f.ms.map(String))].filter((x) => names.has(x)).slice(0, 30) : [];
    return { src, age: f.age === 0 || AGES.includes(+f.age) ? +f.age : DEF_F.age, mw: WALKS.includes(+f.mw) ? +f.mw : 0, ms }; };
  const ageH = (o) => { const t = Date.parse(o.created || o.updated || 0); return t ? (Date.now() - t) / 36e5 : Infinity; };
  // mw — не дальше стольких минут пешком до метро (до выбранных станций, если они отмечены, иначе до любой)
  const fPass = (f) => { const on = new Set(f.src); return (o) => { const k = srcKey(o); if (!on.has(k)) return false; if (SOBY.has(o.src) && f.age && ageH(o) > f.age) return false;
    if (f.mw) { const w = walkList(o, f.ms && f.ms.length ? f.ms : null)[0]; if (!w || w.m > f.mw) return false; } return true; }; };
  const poolOf = (f, list) => (list || crm.objects).filter(fPass(f));
  // почему пусто: если без ограничения по метро квартиры есть — дело в метро
  const emptyPoolMsg = (f) => f.mw && poolOf({ ...f, mw: 0 }).length
    ? `Нет квартир не дальше ${f.mw} минут пешком до ${f.ms.length ? (f.ms.length === 1 ? 'метро ' + f.ms[0] : 'выбранных станций') : 'метро'} — увеличьте время или выберите другие станции`
    : 'В выбранных источниках нет квартир — включите больше источников или увеличьте срок публикации';
  // сколько квартир у каждого источника: всего и для каждого «не позднее N часов»
  let srcCnt = null, srcCntAt = 0;
  function srcCounts() {
    if (srcCnt && Date.now() - srcCntAt < 60e3 && srcCnt.v === crm.at) return srcCnt;
    const by = Object.fromEntries(SRCS.map((k) => [k, { all: 0, a: AGES.map(() => 0) }]));
    for (const o of crm.objects) { const x = by[srcKey(o)], h = ageH(o); x.all++; AGES.forEach((g, i) => { if (h <= g) x.a[i]++; }); }
    srcCnt = { v: crm.at, by }; srcCntAt = Date.now(); return srcCnt;
  }

  // ---------- подбор: журнал, лимит, карточки квартир ----------
  async function runMatch(a, text, budget, base, onProgress, opt = {}) {
    const t0 = Date.now(); const mu = mon(a.user.id); mu.runs++; if (opt.watch) mu.w++;
    let r;
    try { r = await UALS.run({ uid: a.user.id }, () => matcher.run(text, { budget, onProgress, pool: opt.pool, note: opt.note })); } catch (e) { console.error('подбор', e); r = { ok: false, error: 'Ошибка подбора: ' + e.message }; }
    const entry = { at: Date.now(), uid: a.user.id, who: a.user.name + (opt.watch ? ' · слежение' : ''), text, ok: !!r.ok, n: r.ok ? r.items.length : 0, inRange: r.inRange || 0, ms: Date.now() - t0,
      tokens: r.ai ? (r.ai.prompt_tokens || 0) + (r.ai.completion_tokens || 0) : 0, error: r.ok ? (r.aiError || null) : r.error, notFound: r.notFound || [] };
    db.matchLog.unshift(entry); db.matchLog.length = Math.min(db.matchLog.length, LOG_MAX);
    save();
    if (!r.ok) return { ok: false, error: r.error };
    const by = new Map(crm.objects.map((o) => [o.id, o]));
    // в подборку — все подходящие, без ограничения числа
    const all = r.items.filter((i) => by.has(i.id)).sort((x, y) => y.score - x.score);
    const items = all.map((i) => ({ ...i, flat: card(by.get(i.id), base) }));
    return { ok: true, total: all.length, range: r.range, inRange: r.inRange, evaluated: r.evaluated, items, places: r.places, notFound: r.notFound, who: r.who, wish: r.wish, ms: r.ms };
  }

  // квартиры копятся в подборке клиента: новые добавляются, уже найденные остаются вместе с решениями по ним
  // reset: «сделать подборку заново» — квартиры без решения убираем, история (отправленные и отклонённые) остаётся
  function mergePick(uid, chat, out, text, base, watch, reset) {
    const u = db.picks[uid] = db.picks[uid] || {}, old = u[chat], now = Date.now();
    if (!out.ok) { if (watch) return 0; u[chat] = old ? { ...old, err: out.error, errAt: now } : { at: now, text, res: out, sent: [], err: out.error, errAt: now }; return 0; }
    let prev = old && old.res && old.res.ok ? old.res.items : [];
    if (reset && old) { const dec = old.dec || {}, sent = old.sent || []; prev = prev.filter((x) => dec[x.id] || sent.includes(x.id)); }
    const by = new Map(prev.map((x) => [x.id, x]));
    const had = new Set(by.keys());
    for (const it of out.items) by.set(it.id, { ...it, added: (by.get(it.id) || {}).added || now });
    const keep = old ? { sent: old.sent || [], seen: old.seen || 0, dec: old.dec || {}, base: old.base } : { sent: [], seen: 0, dec: {} };
    const items = [...by.values()].sort((x, y) => y.score - x.score);
    const fresh = items.filter((x) => !had.has(x.id));
    mon(uid).off += fresh.length;   // предложено Мартой (каждая квартира клиенту — один раз)
    try { const ids = items.filter((x) => !keep.dec[x.id] && !keep.sent.includes(x.id)).slice(0, 60).map((x) => x.id); prefetch(ids); wmPrefetch(ids); } catch (e) { console.error('фото заранее:', e.message); }
    if (watch) u[chat] = { ...old, ...keep, res: { ...old.res, items }, wat: now, wn: fresh.length, ver: (old.ver || 0) + 1 };
    else u[chat] = { ...keep, at: now, text, base: base || keep.base, res: { ...out, items, found: out.items.length, fresh: fresh.length }, err: null, wat: old && old.wat, ver: ((old && old.ver) || 0) + 1 };
    return fresh.length;
  }
  // «Появились новые квартиры: N» — пока риелтор не заходил в подборку, новые суммируются в одно сообщение (оно переезжает вниз)
  function newNote(cl, pk, n) {
    const last = [...cl.notes].reverse().find((x) => x.k === 'new');
    if (last && (pk.seen || 0) < last.at) { n += last.n || 0; cl.notes = cl.notes.filter((x) => x !== last); }
    cl.notes.push({ at: Date.now(), k: 'new', n, text: 'Появились новые квартиры для клиента: ' + n });
    if (cl.notes.length > NOTES_MAX) cl.notes.splice(0, cl.notes.length - NOTES_MAX);
  }
  const note = (cl, k, text) => { cl.notes.push({ at: Date.now(), k, text: short(text, 1000) }); if (cl.notes.length > NOTES_MAX) cl.notes.splice(0, cl.notes.length - NOTES_MAX); };
  // слежение: новые квартиры из CRM проверяются по требованиям клиентов, с которыми Марта работает
  async function watchTick() {
    if (watchBusy || !watchNew.size || Date.now() - watchAt < WATCH_MIN * 60e3 || !S.openaiKey) return;
    watchBusy = true; watchAt = Date.now();
    const ids = new Set(watchNew); watchNew.clear();
    try {
      const pool = crm.objects.filter((o) => ids.has(o.id));
      if (!pool.length) return;
      for (const [uid, all] of Object.entries(db.clients)) for (const [chat, cl] of Object.entries(all)) {
        const pk = (db.picks[uid] || {})[chat], user = (db.users || []).find((x) => String(x.id) === String(uid));
        if (!cl.watch || !cl.req || !pk || !pk.res || !pk.res.ok || !user || user.blocked || tokState(uid).over || RUN.has(uid + ':' + chat) || !(db.chats[uid] || {})[chat]) continue;
        const own = poolOf(normF(cl.f), pool); if (!own.length) continue;
        const out = await runMatch({ user: { id: user.id, name: user.name, role: user.role } }, cl.req, null, pk.base || '', null, { watch: true, pool: own, note: cmtOf(cl) });
        if (out.ok) { const n = mergePick(uid, chat, out, cl.req, pk.base, true); if (n) { newNote(cl, pk, n); bump && bump(uid); } save(); }
      }
    } catch (e) { console.error('слежение:', e.message); } finally { watchBusy = false; }
  }
  setInterval(() => watchTick().catch(() => {}), 60e3).unref();
  // Слежка: после включения (подбор или вручную) работает минимум 48 часов, дальше выключается, когда с клиентом
  // 24 часа не было переписки (ни его, ни риелтора). Напишет клиент или риелтор — Марта включает её снова сама.
  const WATCH_GRACE = +process.env.MARTA_WATCH_GRACE_MS || 48 * 3600e3, WATCH_IDLE = +process.env.MARTA_WATCH_IDLE_MS || 24 * 3600e3;
  const OFF_TEXT = 'Выключила Слежку: с клиентом 24 часа не было переписки. Если он напишет, включу снова сама. Если клиент ещё актуален — можно включить вручную';
  const watchOn = (cl) => { cl.watch = true; cl.won = Date.now(); cl.idleOff = false; };
  const talkAt = (ch) => Math.max(ch.last || 0, ...(ch.msgs || []).slice(-50).map((x) => x.d || 0));
  function watchOff() {
    const now = Date.now();
    for (const [uid, all] of Object.entries(db.clients)) {
      let any = false;
      for (const [cid, cl] of Object.entries(all)) {
        const ch = (db.chats[uid] || {})[cid]; if (!ch) continue;
        const talk = talkAt(ch);
        if (cl.watch) {
          if (!cl.won) cl.won = now;   // включённые до этого правила — отсчёт 48 часов с сейчас
          if (now - cl.won >= WATCH_GRACE && talk && now - talk >= WATCH_IDLE) { cl.watch = false; cl.idleOff = talk; note(cl, 'off', OFF_TEXT); any = true; }
        } else if (cl.idleOff && talk > cl.idleOff) { watchOn(cl); note(cl, 'w', 'С клиентом снова есть переписка — включила Слежку'); any = true; }
      }
      if (any) { bump && bump(uid); save(); }
    }
  }
  setInterval(() => { try { watchOff(); } catch (e) { console.error('слежка, выключение:', e.message); } }, 60e3).unref(); setTimeout(watchOff, 5000).unref();
  // ---------- уборка подборок ----------
  // настройки риелтора (в чате с Мартой): объявления собственников старше oldDays дней убираются из «Новое»
  const ucfg = (uid) => { db.ucfg = db.ucfg || {}; const c = db.ucfg[uid] = db.ucfg[uid] || {}; if (c.oldDays == null) c.oldDays = 5; return c; };
  function sweepOld(onlyUid) {
    const by = new Map(crm.objects.map((o) => [o.id, o])); let n = 0;
    for (const [uid, all] of Object.entries(db.picks || {})) {
      if (onlyUid != null && String(uid) !== String(onlyUid)) continue;
      const days = +ucfg(uid).oldDays || 0; if (!days) continue;
      const q = db.queues[uid] || {};
      for (const [chat, pk] of Object.entries(all)) {
        if (!pk || !pk.res || !pk.res.ok) continue;
        const dec = pk.dec || {}, sent = pk.sent || [], qq = q[chat];
        const old = (x) => { if (dec[x.id] || sent.includes(x.id) || (qq && (qq.items.includes(x.id) || (qq.cur && qq.cur.id === x.id)))) return false;
          const o = by.get(x.id), f = x.flat || {}, src = (o && o.src) || f.src;
          if (!SOBY.has(src)) return false;
          const t = Date.parse((o && (o.created || o.updated)) || f.created || f.updated || 0); return !!t && Date.now() - t > days * 864e5; };
        const keep = pk.res.items.filter((x) => !old(x));
        if (keep.length !== pk.res.items.length) { n += pk.res.items.length - keep.length; pk.res = { ...pk.res, items: keep }; pk.ver = (pk.ver || 0) + 1; bump && bump(uid); }
      }
    }
    if (n) save(); return n;
  }
  // подборка удаляется, если с клиентом не переписывались pickTtlH часов (настройка админа, по умолчанию 48; 0 — не удалять)
  const lastTalk = (uid, chat) => { const ch = (db.chats[uid] || {})[chat], pk = (db.picks[uid] || {})[chat]; let t = (pk && pk.at) || 0;
    for (const x of (ch && ch.msgs) || []) if (x.d) t = Math.max(t, x.d < 1e12 ? x.d * 1000 : x.d); return t; };   // d в мс (старые записи — в секундах)
  function sweepIdle() {
    const h = S.pickTtlH == null ? 48 : +S.pickTtlH; if (!h) return 0; let n = 0;
    for (const [uid, all] of Object.entries(db.picks || {})) for (const chat of Object.keys(all)) {
      const t = lastTalk(uid, chat); if (!t || Date.now() - t <= h * 36e5) continue;
      if (RUN.has(uid + ':' + chat)) continue;
      const q = (db.queues[uid] || {})[chat]; if (q && (q.cur || q.items.length)) continue;   // идёт отправка — не трогаем
      delete all[chat]; n++;
      const cl = (db.clients[uid] || {})[chat]; if (cl) { cl.watch = false; note(cl, 'off', 'Подборка удалена: с клиентом не было переписки больше ' + h + ' ч. Запустите подбор заново, если клиент вернётся'); }
      bump && bump(uid);
    }
    if (n) { save(); console.log('Удалено подборок без переписки:', n); } return n;
  }
  setInterval(() => { try { sweepOld(); sweepIdle(); } catch (e) { console.error('уборка подборок:', e.message); } }, 10 * 60e3).unref();
  setTimeout(() => { try { sweepOld(); sweepIdle(); } catch (e) { console.error('уборка подборок:', e.message); } }, 20e3).unref();

  // кратко для списка чатов: сколько квартир без решения, следит ли Марта, версия подборки
  function pickInfo(uid, chat) {
    const pk = (db.picks[uid] || {})[chat], cl = (db.clients[uid] || {})[chat];
    if (!pk && !cl) return null;
    const dec = (pk && pk.dec) || {}, sent = new Set((pk && pk.sent) || []), q = new Set(((db.queues[uid] || {})[chat] || { items: [] }).items);
    const n = pk && pk.res && pk.res.ok ? pk.res.items.filter((x) => !dec[x.id] && !sent.has(x.id) && !q.has(x.id)).length : 0;
    return { n, w: !!(cl && cl.watch), v: ((pk && pk.ver) || 0) + '.' + (cl ? cl.notes.length : 0) + (cl && cl.watch ? 'w' : '') };
  }

  // ---------- отправка квартиры клиенту ----------
  // фото — обычными фотографиями, альбомами по 10; описание — отдельным сообщением после них
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  // фото квартиры с повтором: CRM иногда не успевает забрать фото с площадки; битые и пустые файлы не берём
  async function photoBuf(f) {
    for (let t = 0; t < 3; t++) {
      try {
        const file = await photoFile(f);
        if (file) { const b = fs.readFileSync(file); if (b.length > 1500) return b; fs.unlinkSync(file); }
      } catch (e) { /* ещё раз */ }
      if (t < 2) await sleep(1000 * (t + 1));
    }
    return null;
  }
  // квартира уходит по шагам: альбомы фото (по 10), затем описание. Каждый шаг проверяется по ответу Telegram
  // и запоминается в cur — при сбое досылается ровно то, что не дошло, и следующая квартира не начнётся раньше
  // пересылка квартиры, отправленной не из подборки: те же фото (по file_id Telegram) и описание, без «Переслано от»
  async function sendCopy(uid, chatId, cur) {
    const ch = (db.chats[uid] || {})[chatId]; if (!ch) throw new Error('чат не найден');
    const to = { business_connection_id: ch.conn, chat_id: ch.id }, ph = cur.fw.photos || [], n = Math.ceil(ph.length / 10);
    const keep = (ms) => { if (storeMsg) ms.filter((m) => m && m.message_id).forEach((m) => storeMsg(ch, m, true)); bump && bump(uid); };
    for (let k = cur.parts || 0; k < n; k++) {
      const part = ph.slice(k * 10, k * 10 + 10);
      const res = part.length > 1 ? await tg('sendMediaGroup', { ...to, media: part.map((f) => ({ type: 'photo', media: f })) }) : [await tg('sendPhoto', { ...to, photo: part[0] })];
      if (!Array.isArray(res) || res.length !== part.length || res.some((m) => !m || !m.photo)) throw new Error('Telegram принял не все фото');
      keep(res); cur.parts = k + 1; save();
    }
    if (cur.fw.text && !cur.cap) {
      const m = await tg('sendMessage', { ...to, text: cur.fw.text });
      if (!m || !m.message_id) throw new Error('Telegram не принял описание');
      keep([m]); cur.cap = true; save();
    }
  }
  // клиенту — копия до 2560 px, q90 (h-<имя>): столько Telegram хранит у фото. Раньше уходила 1080 px q78 —
  // после пережатия Telegram выглядело мыльно. Оригиналы из CRM бывают в 5–15 раз тяжелее (альбом грузился минутами),
  // поэтому не их; если оригинал и так меньше копии — уходит он
  const HD_RUN = new Map();
  function hdFile(f) {
    const t = path.join(PH_DIR, 'h-' + f);
    if (fs.existsSync(t)) return Promise.resolve(t);
    if (fs.existsSync(t + '.none')) return Promise.resolve(null);
    if (HD_RUN.has(f)) return HD_RUN.get(f);
    const run = (async () => {
      const src = await photoFile(f); if (!src) return null;
      const out = await thumbAsync(fs.readFileSync(src), 2560, 90);
      if (!out) { fs.writeFileSync(t + '.none', ''); return null; }
      fs.writeFileSync(t + '.tmp', out, { mode: 0o600 }); fs.renameSync(t + '.tmp', t); return t;
    })().catch(() => null).finally(() => HD_RUN.delete(f));
    HD_RUN.set(f, run); return run;
  }
  async function sendBuf(f) {
    const b = await photoBuf(f); if (!b) return null;
    try { const t = await hdFile(f); if (t) { const tb = fs.readFileSync(t); if (tb.length > 1500) return tb; } } catch (e) { /* оригинал */ }
    if (b.length <= 9.5 * 1048576) return b;
    try { const t = await thumbFile(f); if (t) return fs.readFileSync(t); } catch (e) {}
    return b;
  }
  const wmBuf = (f) => { try { const b = fs.readFileSync(path.join(PH_DIR, 'w-' + f)); return b.length > 1500 ? b : null; } catch { return null; } };   // только очищенная копия, без запасного оригинала
  async function sendListing(uid, chatId, cur) {
    if (cur.fw) return sendCopy(uid, chatId, cur);
    const ch = (db.chats[uid] || {})[chatId], o = crm.objects.find((x) => x.id === cur.id);
    if (!ch || !o) throw new Error(!ch ? 'чат не найден' : 'квартиры уже нет в базе CRM');
    const to = { business_connection_id: ch.conn, chat_id: String(ch.id) };
    const keep = (ms) => { if (storeMsg) ms.filter((m) => m && m.message_id).forEach((m) => { const x = storeMsg(ch, m, true); if (x && cur.id != null) x.lid = cur.id; }); bump && bump(uid); };
    if (!cur.files) {
      // фото забираем из CRM по 4 сразу (по одному — минуты на квартиру)
      const want = (o.photos || []).slice(0, 30), ok = new Set(); let k = 0;
      await Promise.all([0, 1, 2, 3].map(async () => { while (k < want.length) { const f = want[k++]; if (await photoBuf(f)) ok.add(f); } }));
      let got = want.filter((f) => ok.has(f));
      if (want.length && !got.length) { const e = new Error('не загрузились фото из CRM'); e.noPhotos = true; throw e; }
      const pl = wmOf(o);
      if (pl && got.length) {
        // клиенту — только очищенные от знака площадки; не очистилось ни одно — квартиру пропускаем
        let r; try { r = await wmClean(o); } catch (er) { const e = new Error(er.message); e.wm = true; throw e; }
        got = want.filter((f, i) => r.ok[i] === 1);
        if (!got.length) { const e = new Error(`не удалось убрать водяной знак ${WMN[pl]} с фото`); e.wm = true; throw e; }
        cur.wm = 1;
      }
      cur.files = got; cur.parts = 0; save();
    }
    const n = Math.ceil(cur.files.length / 10);
    for (let k = cur.parts; k < n; k++) {
      const names = cur.files.slice(k * 10, k * 10 + 10), part = [];
      for (const f of names) { const b = cur.wm ? wmBuf(f) : await sendBuf(f); if (!b) throw new Error('фото пропало из кэша, повторю'); part.push(b); }
      const files = Object.fromEntries(part.map((b, i) => ['p' + i, b]));
      let res;
      if (part.length > 1) {
        res = await tgForm('sendMediaGroup', { ...to, media: part.map((_, i) => ({ type: 'photo', media: 'attach://p' + i })) }, files);
        if (!Array.isArray(res) || res.length !== part.length || res.some((m) => !m || !m.photo)) throw new Error('Telegram принял не все фото альбома');
      } else {
        res = [await tgForm('sendPhoto', { ...to, photo: 'attach://p0' }, files)];
        if (!res[0] || !res[0].photo) throw new Error('Telegram не принял фото');
      }
      keep(res); cur.parts = k + 1; save();
    }
    if (!cur.cap) {
      const m = await tg('sendMessage', { business_connection_id: ch.conn, chat_id: ch.id, text: caption(o) });
      if (!m || !m.message_id || !m.text) throw new Error('Telegram не принял описание');
      keep([m]); cur.cap = true; save();
    }
    const pk = (db.picks[uid] || {})[chatId];
    if (pk) { if (!pk.sent.includes(cur.id)) { pk.sent.push(cur.id); if (pk.res && pk.res.ok && pk.res.items.some((x) => x.id === cur.id)) mon(uid).sent++; } decide(pk, cur.id, 'sent'); }
    if (bump) bump(uid);
  }
  // решение по квартире в подборке клиента: q — в очереди, sent — отправлена, rej — отклонена (с причиной)
  const decide = (pk, id, st, why) => { pk.ver = (pk.ver || 0) + 1; pk.dec = pk.dec || {}; pk.dec[id] = { s: st, at: Date.now(), ...(why ? { r: String(why).slice(0, 80) } : {}) }; };
  db.queues = db.queues || {};
  const queueOf = (uid, chatId) => { const u = db.queues[uid] = db.queues[uid] || {}; return u[chatId] = u[chatId] || { items: [], next: 0 }; };
  // in — сколько мс до следующей отправки: таймер на телефоне считается от его часов (часы сервера и телефона расходятся)
  const qState = (uid, chatId) => { const q = (db.queues[uid] || {})[chatId]; return q ? { items: q.items.map((x) => typeof x === 'object' ? { fw: 1 } : x), next: q.next, in: Math.max(0, (q.next || 0) - Date.now()), sending: q.cur ? (q.cur.id != null ? q.cur.id : 'fw') : null, paused: !!q.paused, error: q.error || null, ...(isStale((db.chats[uid] || {})[chatId]) ? { stale: 1 } : {}) } : { items: [], next: 0, in: 0 }; };
  const gap = () => process.env.MARTA_Q_GAP ? +process.env.MARTA_Q_GAP : (25 + Math.floor(Math.random() * 41)) * 1000;   // MARTA_Q_GAP — только для проверок
  // чаты отправляются независимо: пока у одного клиента уходят фото, другие не ждут
  const qBusy = new Set();
  async function qOne(uid, chatId, q) {
    const cur = q.cur; bump && bump(uid);
    try { await sendListing(uid, chatId, cur); q.cur = null; q.error = null; q.next = Date.now() + gap(); }
    catch (e) {
      cur.tries = (cur.tries || 0) + 1; console.error('очередь квартир:', cur.id, e.message);
      const started = (cur.parts || 0) > 0 || cur.cap;
      if (e.wm && !started) {
        // фото со знаком площадки клиенту нельзя: квартиру пропускаем сразу, следующие в очереди уходят как обычно
        const pk = (db.picks[uid] || {})[chatId]; if (pk && pk.dec) { delete pk.dec[cur.id]; pk.ver = (pk.ver || 0) + 1; }
        q.error = 'Квартира не отправлена: ' + e.message + '. Она вернулась в «Новое», остальные отправляются дальше'; q.cur = null; q.next = Date.now() + 3000;
      } else if (cur.tries < 4) { q.next = Date.now() + Q_RETRY * cur.tries; }
      else if (!started) {
        // ничего не ушло — перепутать нечего: квартира возвращается в «Новое», очередь идёт дальше
        const pk = (db.picks[uid] || {})[chatId]; if (pk && pk.dec) { delete pk.dec[cur.id]; pk.ver = (pk.ver || 0) + 1; }
        q.error = 'Квартира не отправлена: ' + e.message + '. Она вернулась в «Новое»'; q.cur = null; q.next = Date.now() + 5000;
      } else {
        // часть уже у клиента — дальше не идём, пока риелтор не решит: дослать или отменить
        q.paused = true; q.error = 'Квартира дошла не целиком (' + e.message + '). Очередь остановлена, чтобы фото и описания не перепутались';
      }
    }
    bump && bump(uid); save();
  }
  // ---------- 24 часа без переписки ----------
  // Telegram даёт боту писать в чат, только если в нём была переписка за последние 24 часа (клиент или сам риелтор
  // написали в Telegram). Иначе отправка висит и падает — Марта предупреждает в чате клиента, выключает Слежку,
  // очередь ждёт. Как только в чате появляется сообщение — всё снова работает, Слежка включается обратно.
  const DAY_MS = +process.env.MARTA_STALE_MS || 24 * 3600e3;
  const STALE_TXT = 'У этого чата не было сообщений в течение 24 часов. Чтобы продолжить работу с этим клиентом, напишите ему любое сообщение в Telegram, тогда я снова буду видеть чат. Слежку пока отключила.';
  const actOf = (ch) => ch.act || Math.max(0, ...(ch.msgs || []).filter((x) => !x.o).map((x) => x.d || 0));
  const isStale = (ch) => !!ch && !!ch.stale;
  const STALE_ERR = 'В этом чате не было сообщений больше 24 часов — Telegram не даёт боту писать клиенту. Напишите клиенту любое сообщение в Telegram, и отправка заработает';
  function staleTick() {
    const now = Date.now();
    for (const [uid, chats] of Object.entries(db.chats || {})) for (const [cid, ch] of Object.entries(chats)) {
      const act = actOf(ch); if (!act) continue;
      const cl = (db.clients[uid] || {})[cid], pk = (db.picks[uid] || {})[cid], ours = !!(cl && (cl.req || cl.watch)) || !!pk;
      if (!ch.stale && now - act > DAY_MS) {
        ch.stale = now;
        if (ours) { const c2 = clientOf(uid, cid); note(c2, 'stale', STALE_TXT); }
        bump && bump(+uid || uid); save();
      } else if (ch.stale && now - act <= DAY_MS) {
        ch.stale = 0;
        if (cl && cl.staleOff) { cl.staleOff = false; if (!cl.watch) { watchOn(cl); note(cl, 'w', 'В чате снова есть переписка — я снова вижу чат и включила Слежку'); } }
        const q = (db.queues[uid] || {})[cid]; if (q) q.next = Math.min(q.next || 0, now + 5000);
        bump && bump(+uid || uid); save(); qTick();
      }
    }
  }
  setInterval(() => { try { staleTick(); } catch (e) { console.error('24 часа:', e.message); } }, 30000).unref();
  setTimeout(() => { try { staleTick(); } catch (e) { console.error('24 часа:', e.message); } }, 5000).unref();
  async function qTick() {
    for (const [uid, all] of Object.entries(db.queues)) for (const [chatId, q] of Object.entries(all)) {
      const key = uid + ':' + chatId;
      if (qBusy.has(key) || q.paused || Date.now() < q.next || isStale((db.chats[uid] || {})[chatId])) continue;
      if (!q.cur) { if (!q.items.length) continue; const it = q.items.shift(); q.cur = typeof it === 'object' ? { fw: it.fw, id: null, tries: 0 } : { id: it, tries: 0 }; save(); }
      qBusy.add(key);
      qOne(uid, chatId, q).catch((e) => console.error('очередь квартир:', e.message)).finally(() => qBusy.delete(key));
    }
  }
  setInterval(() => qTick().catch(() => {}), 1000).unref();

  // ---------- фото из переписки Telegram (через бота), по подписанной ссылке ----------
  const msign = (k) => crypto.createHmac('sha256', db.settings.photoSecret).update('m:' + k).digest('hex').slice(0, 20);
  const EXT = { voice: 'ogg', circle: 'mp4', video: 'mp4', audio: 'mp3', photo: 'jpg' };
  const CT = { jpg: 'image/jpeg', ogg: 'audio/ogg', mp4: 'video/mp4', mp3: 'audio/mpeg', m4a: 'audio/mp4' };
  const extOf = (k, mt) => k === 'audio' && /mp4|m4a|aac/.test(mt || '') ? 'm4a' : k === 'audio' && /ogg|opus/.test(mt || '') ? 'ogg' : EXT[k] || 'jpg';
  const mediaPath = (uid, chatId, msgId, k, mt) => { const e = extOf(k, mt); return `/m/${uid}/${chatId}/${msgId}.${e}?s=${msign(uid + '/' + chatId + '/' + msgId)}`; };
  const TG_MAX = 20 * 1024 * 1024;   // больше бот скачать не может
  async function media(req, res, uid, chatId, msgId, ext) {
    const url = new URL(req.url, 'http://x');
    if (url.searchParams.get('s') !== msign(uid + '/' + chatId + '/' + msgId)) { res.writeHead(404); return res.end(); }
    const ch = (db.chats[uid] || {})[chatId], m = ch && ch.msgs.find((x) => String(x.id) === msgId);
    if (!m || !m.f) { res.writeHead(404); return res.end(); }
    if (m.fs > TG_MAX) { res.writeHead(413); return res.end(); }
    const file = path.join(PH_DIR, 'tg-' + crypto.createHash('sha1').update(m.f).digest('hex') + '.' + ext);
    try {
      if (!fs.existsSync(file)) {
        const fi = await tg('getFile', { file_id: m.f });
        const r = await fetch(`${TG_API}/file/bot${db.settings.botToken}/${fi.file_path}`, { signal: AbortSignal.timeout(120000) });
        if (!r.ok) { res.writeHead(404); return res.end(); }
        fs.writeFileSync(file + '.tmp', Buffer.from(await r.arrayBuffer()), { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
      }
      // перемотка аудио и видео (а Safari без этого видео не играет)
      const size = fs.statSync(file).size, rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      const head = { 'content-type': CT[ext] || 'application/octet-stream', 'cache-control': 'private, max-age=604800', 'accept-ranges': 'bytes' };
      if (rg) {
        let a = rg[1] === '' ? size - +rg[2] : +rg[1], b = rg[1] !== '' && rg[2] !== '' ? +rg[2] : size - 1;
        if (!(a >= 0 && a <= b && b < size)) { res.writeHead(416, { 'content-range': 'bytes */' + size }); return res.end(); }
        res.writeHead(206, { ...head, 'content-range': `bytes ${a}-${b}/${size}`, 'content-length': b - a + 1 });
        return fs.createReadStream(file, { start: a, end: b }).pipe(res);
      }
      res.writeHead(200, { ...head, 'content-length': size });
      fs.createReadStream(file).pipe(res);
    } catch (e) { res.writeHead(/too big/i.test(e.message) ? 413 : 502); res.end(); }
  }
  // аватарка клиента: фото профиля из Telegram (если клиент его не скрыл настройками приватности), кеш на сутки
  const avatarPath = (uid, chatId) => +chatId > 0 ? `/a/${uid}/${chatId}.jpg?s=${msign('a/' + uid + '/' + chatId)}` : null;
  const AV_NONE = new Map(), AV_RUN = new Map(), AV_TTL = 864e5;
  async function avFetch(chatId, file) {
    const r = await tg('getUserProfilePhotos', { user_id: +chatId, limit: 1 });
    const sz = r && r.photos && r.photos[0];
    if (!sz || !sz.length) return false;
    const pick = sz.filter((x) => x.width >= 160).sort((a, b) => a.width - b.width)[0] || sz[sz.length - 1];
    const fi = await tg('getFile', { file_id: pick.file_id });
    const d = await fetch(`${TG_API}/file/bot${db.settings.botToken}/${fi.file_path}`, { signal: AbortSignal.timeout(30000) });
    if (!d.ok) throw new Error('download ' + d.status);
    fs.writeFileSync(file + '.tmp', Buffer.from(await d.arrayBuffer()), { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
    return true;
  }
  // аватарка сотрудника — его фото профиля в Telegram (он входил через бота, так что бот его видит)
  const userAvatarPath = (uid) => `/u/${uid}.jpg?s=${msign('u/' + uid)}`;
  async function userAvatar(req, res, uid) {
    const url = new URL(req.url, 'http://x');
    if (url.searchParams.get('s') !== msign('u/' + uid) || !(db.users || []).some((x) => String(x.id) === String(uid))) { res.writeHead(404); return res.end(); }
    const file = path.join(PH_DIR, 'uav-' + uid + '.jpg'), key = 'u' + uid;
    let st = null; try { st = fs.statSync(file); } catch {}
    if (!(st && Date.now() - st.mtimeMs < AV_TTL) && !(AV_NONE.get(key) > Date.now())) {
      if (!AV_RUN.has(key)) AV_RUN.set(key, avFetch(uid, file).catch(() => null).finally(() => AV_RUN.delete(key)));
      const ok = await AV_RUN.get(key);
      if (ok === false) { AV_NONE.set(key, Date.now() + 6 * 36e5); try { fs.unlinkSync(file); } catch {} st = null; }
      else try { st = fs.statSync(file); } catch {}
    }
    if (!st) { res.writeHead(404, { 'cache-control': 'private, max-age=3600' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': st.size, 'cache-control': 'private, max-age=86400' });
    fs.createReadStream(file).pipe(res);
  }
  async function avatar(req, res, uid, chatId) {
    const url = new URL(req.url, 'http://x');
    if (url.searchParams.get('s') !== msign('a/' + uid + '/' + chatId) || !(db.chats[uid] || {})[chatId]) { res.writeHead(404); return res.end(); }
    const file = path.join(PH_DIR, 'av-' + chatId + '.jpg');
    let st = null; try { st = fs.statSync(file); } catch {}
    const fresh = st && Date.now() - st.mtimeMs < AV_TTL;
    if (!fresh && !(AV_NONE.get(chatId) > Date.now())) {
      if (!AV_RUN.has(chatId)) AV_RUN.set(chatId, avFetch(chatId, file).catch(() => null).finally(() => AV_RUN.delete(chatId)));
      const ok = await AV_RUN.get(chatId);
      if (ok === false) { AV_NONE.set(chatId, Date.now() + 6 * 36e5); try { fs.unlinkSync(file); } catch {} st = null; }
      else try { st = fs.statSync(file); } catch {}
    }
    if (!st) { res.writeHead(404, { 'cache-control': 'private, max-age=3600' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': st.size, 'cache-control': 'private, max-age=86400' });
    fs.createReadStream(file).pipe(res);
  }

  // голосовое от риелтора: из браузера приходит WebM/Opus (Chrome, Firefox) или MP4 (Safari)
  const rawBody = (req, max) => new Promise((ok, bad) => { const parts = []; let n = 0;
    req.on('data', (d) => { n += d.length; if (n > max) { bad(new Error('слишком большой файл')); req.destroy(); } else parts.push(d); });
    req.on('end', () => ok(Buffer.concat(parts))); req.on('error', bad); });
  async function sendVoice(uid, chatId, buf, type, du, key) {
    const ch = (db.chats[uid] || {})[chatId]; if (!ch) throw new Error('Чат не найден');
    let file, dur = du;
    if (/webm/.test(type)) { const r = webmToOgg(buf); file = { buf: r.ogg, type: 'audio/ogg', name: 'voice.ogg' }; dur = r.duration; }
    else if (/ogg/.test(type)) file = { buf, type: 'audio/ogg', name: 'voice.ogg' };
    else if (/mp4|m4a|aac/.test(type)) file = { buf, type: 'audio/mp4', name: 'voice.m4a' };
    else throw new Error('Неизвестный формат записи');
    const m = await tgForm('sendVoice', { business_connection_id: ch.conn, chat_id: String(ch.id), voice: 'attach://v', ...(dur ? { duration: String(Math.round(dur)) } : {}) }, { v: file });
    if (!m || !m.message_id) throw new Error('Telegram не принял голосовое');
    const x = storeMsg ? storeMsg(ch, m, true, key) : null; bump && bump(uid); save();
    return x;
  }

  // файл от риелтора: фото — как фото, видео mp4 — как видео, остальное — документом (лимит Telegram для ботов — 50 МБ)
  async function sendFile(uid, chatId, buf, type, name, key) {
    const ch = (db.chats[uid] || {})[chatId]; if (!ch) throw new Error('Чат не найден');
    const nm = String(name || 'file').replace(/[\r\n"\\/]/g, '_').slice(0, 120) || 'file';
    const isPh = /^image\/(jpeg|png|webp)$/.test(type) && buf.length <= 10 * 1024 * 1024, isVid = /^video\/mp4$/.test(type);
    const [method, field] = isPh ? ['sendPhoto', 'photo'] : isVid ? ['sendVideo', 'video'] : ['sendDocument', 'document'];
    const m = await tgForm(method, { business_connection_id: ch.conn, chat_id: String(ch.id), [field]: 'attach://f', ...(isVid ? { supports_streaming: 'true' } : {}) }, { f: { buf, type: type || 'application/octet-stream', name: nm } });
    if (!m || !m.message_id) throw new Error('Telegram не принял файл');
    const x = storeMsg ? storeMsg(ch, m, true, key) : null; bump && bump(uid); save();
    return x;
  }

  // альбом от риелтора: до 10 фото одним сообщением-галереей (как в Telegram), подпись — у первого фото
  async function sendAlbum(uid, chatId, files, caption, key) {
    const ch = (db.chats[uid] || {})[chatId]; if (!ch) throw new Error('Чат не найден');
    const to = { business_connection_id: ch.conn, chat_id: String(ch.id) }, cap = String(caption || '').slice(0, 1024);
    let res;
    if (files.length === 1) res = [await tgForm('sendPhoto', { ...to, photo: 'attach://p0', ...(cap ? { caption: cap } : {}) }, { p0: { buf: files[0].buf, type: files[0].type, name: 'p0.jpg' } })];
    else res = await tgForm('sendMediaGroup', { ...to, media: files.map((_, i) => ({ type: 'photo', media: 'attach://p' + i, ...(i === 0 && cap ? { caption: cap } : {}) })) },
      Object.fromEntries(files.map((f, i) => ['p' + i, { buf: f.buf, type: f.type, name: 'p' + i + '.jpg' }])));
    if (!Array.isArray(res) || !res.length || !res[0].message_id) throw new Error('Telegram не принял фото');
    const out = res.map((m, i) => storeMsg ? storeMsg(ch, m, true, key ? key + '-' + i : undefined) : null);
    bump && bump(uid); save();
    return out;
  }

  // ---------- обработчик ----------
  return {
    sync, syncNow, matcher, mediaPath, avatarPath, userAvatarPath, pickInfo, crmState: () => ({ count: crm.objects.length, at: sync.at, error: sync.error }), geoStatus: () => (matcher.geoStatus ? matcher.geoStatus() : null),
    async handlePublic(req, res, p) {
      const mm = p.match(/^\/m\/(\d+)\/(-?\d+)\/(\d+)\.(jpg|ogg|mp4|mp3|m4a)$/); if (mm) { await media(req, res, mm[1], mm[2], mm[3], mm[4]); return true; }
      const av = p.match(/^\/a\/(\d+)\/(\d+)\.jpg$/); if (av) { await avatar(req, res, av[1], av[2]); return true; }
      const ua = p.match(/^\/u\/(\d+)\.jpg$/); if (ua) { await userAvatar(req, res, ua[1]); return true; }
      if (p === '/api/review/wm' && req.method === 'GET') { reviewWm(req, res); return true; }
      const m = p.match(/^\/p\/((?:w-)?(?:[a-f0-9]{32}|kb-\d+-\d+|ad-\d+-\d+)\.jpg|wb-\d+-\d+-\d+\.jpg)$/); if (m) { await photo(req, res, m[1]); return true; }
      return false;
    },
    async handle(req, res, p, a) {
      if (p === '/api/wmb') {
        if (req.method === 'GET') return send(res, 200, { items: wmbList(a.user.id).map((it) => wmbPub(it, baseOf(req))) }, req), true;
        const b = await body(req), L = wmbList(a.user.id);
        if (L.filter((x) => x.st === 'run').length >= 3) return send(res, 429, { error: 'Уже чищу три запроса, подождите минуту' }, req), true;
        let it;
        if (b.flat != null) { const o = crm.objects.find((x) => x.id === +b.flat); if (!o) return send(res, 404, { error: 'Квартиры уже нет в базе' }, req), true;
          it = wmbAdd(a.user.id, { k: 'flat', fid: o.id, title: flatTitle(o) }); }
        else if (b.chat != null && Array.isArray(b.ids)) { const ch = (db.chats[a.user.id] || {})[String(b.chat)]; if (!ch) return send(res, 404, { error: 'Чат не найден' }, req), true;
          it = wmbAdd(a.user.id, { k: 'photo', chat: String(b.chat), ids: b.ids.map(Number).slice(0, 30), title: `${Math.min(b.ids.length, 30)} фото от клиента ${ch.name}` }); }
        else return send(res, 400, { error: 'Пришлите квартиру или фото' }, req), true;
        bump && bump(a.user.id);
        return send(res, 200, { item: wmbPub(it, baseOf(req)) }, req), true;
      }
      // подбор: свободный текст запроса клиента
      if (p === '/api/match/limits') return send(res, 200, { left: null, count: crm.objects.length, ready: !!(S.openaiKey && crm.objects.length), src: srcCounts().by, ages: AGES, def: DEF_F, walks: WALKS, stations: stationsList() }, req), true;
      if (p === '/api/ping' && req.method === 'POST') {
        const now = Date.now(), last = lastPing.get(a.user.id) || 0;
        if (now - last >= 50e3) { mon(a.user.id).scr += Math.min(60, Math.round((now - last) / 1000)); lastPing.set(a.user.id, now); save(); }
        return send(res, 200, { ok: true }, req), true;
      }
      if (p === '/api/tokens') return send(res, 200, tokState(a.user.id), req), true;
      if (p === '/api/me/cfg') {
        const c = ucfg(a.user.id);
        if (req.method === 'POST') { const b = await body(req); if (b.oldDays != null) { const v = +b.oldDays; if (!(v >= 0 && v <= 365)) return send(res, 400, { error: 'От 0 до 365 дней' }, req), true; c.oldDays = Math.round(v); }
          save(); const n = sweepOld(a.user.id); return send(res, 200, { cfg: c, removed: n }, req), true; }
        return send(res, 200, { cfg: c }, req), true;
      }
      if (p === '/api/match' && req.method === 'POST') {
        const b = await body(req), text = short(b.text, 2000), budget = +b.budget || null;
        if (!text) return send(res, 400, { error: 'Опишите запрос клиента' }, req), true;
        if (tokState(a.user.id).over) return send(res, 429, { error: OVER_TEXT }, req), true;
        if (!S.openaiKey) return send(res, 400, { error: 'Подбор ещё не настроен: нет ключа OpenAI (админка → Марта)' }, req), true;
        if (!crm.objects.length) return send(res, 400, { error: sync.error ? 'Нет квартир из CRM: ' + sync.error : 'Квартиры из CRM ещё не загружены' }, req), true;
        const rg = matcher.rangeOf(text, budget);
        if (!rg || !rg.budget || !rg.rooms.length) return send(res, 400, { error: 'Укажите в запросе бюджет и комнатность (или кто будет жить) — без них подбор не запускается' }, req), true;
        const chat = b.chat != null && /^-?\d+$/.test(String(b.chat)) ? String(b.chat) : null, base = baseOf(req);
        if (chat) {
          if (!(db.chats[a.user.id] || {})[chat]) return send(res, 404, { error: 'Чат не найден' }, req), true;
          const key = a.user.id + ':' + chat;
          if (RUN.has(key)) return send(res, 409, { error: 'Марта уже подбирает квартиры для этого клиента' }, req), true;
          const run = { at: Date.now(), text, n: crm.objects.length, p: 0 }; RUN.set(key, run);
          // подбор идёт на сервере: риелтор может выйти из чата и вернуться
          const cl = clientOf(a.user.id, chat); cl.req = text; watchOn(cl); if (!b.quiet) note(cl, 'req', text);
          if (b.f) cl.f = normF(b.f);
          const pool = poolOf(normF(cl.f)); run.n = pool.length;
          if (!pool.length) { RUN.delete(key); return send(res, 400, { error: emptyPoolMsg(normF(cl.f)) }, req), true; }
          runMatch(a, text, budget, base, (f) => { run.p = f; }, { note: cmtOf(cl), pool }).then((out) => {
            mergePick(a.user.id, chat, out, text, base, false, !!b.reset); bump && bump(a.user.id); save();
            if (out.ok && notify) { const n = out.items.length, ch = db.chats[a.user.id][chat], w = n % 10 === 1 && n % 100 !== 11 ? 'квартира' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'квартиры' : 'квартир';
              notify(a.user.id, 'marta', { title: 'Марта' + (ch && ch.name ? ': ' + ch.name : ''), body: 'Подборка готова: ' + n + ' ' + w, chat: String(chat), tag: 'p' + chat }); }
          })
            .finally(() => RUN.delete(key));
          return send(res, 202, { running: true }, req), true;
        }
        const pool = poolOf(normF(b.f));
        if (!pool.length) return send(res, 400, { error: emptyPoolMsg(normF(b.f)) }, req), true;
        const out = await runMatch(a, text, budget, base, null, { pool });
        return send(res, out.ok ? 200 : 400, out.ok ? out : { error: out.error }, req), true;
      }
      // последний подбор в чате и идёт ли сейчас новый
      // ---- База: все квартиры из CRM — коротко для списка и карты, целиком — по одной ----
      // кому из клиентов риелтор уже отправил квартиру: по истории подборок и по самой переписке (пересланные из чата тоже)
      const sentTo = (uid) => { const m = new Map(), add = (id, chat) => { if (!m.has(id)) m.set(id, new Set()); m.get(id).add(String(chat)); };
        for (const [chat, pk] of Object.entries(db.picks[uid] || {})) for (const id of pk.sent || []) add(id, chat);
        for (const [chat, ch] of Object.entries(db.chats[uid] || {})) for (const x of ch.msgs || []) if (x.lid != null) add(x.lid, chat);
        return m; };
      const sentN = (uid) => { const o = {}; for (const [id, set] of sentTo(uid)) o[id] = set.size; return o; };
      if (p === '/api/base' && req.method === 'GET') {
        const v = String(crm.at || ''), b = baseOf(req);
        if (new URL(req.url, 'http://x').searchParams.get('v') === v) return send(res, 200, { v, same: true, sent: sentN(a.user.id) }, req), true;
        const items = crm.objects.map((o) => { const d = o.cd || {}; return { id: o.id, rooms: o.rooms || '', price: o.price || 0, area: d.totalArea || null, floor: d.floor ?? null, floors: d.floors ?? null,
          addr: short(o.addr, 160), district: d.district || '', metro: short(o.metro, 60), lat: o.lat ?? null, lng: o.lng ?? null, src: srcKey(o), t: o.updated || o.created || null, c: o.created || o.updated || null, so: SOBY.has(o.src) ? 1 : 0,
          ph: o.photos && o.photos[0] ? photoUrl(b, o.photos[0]) + '&w=s' : '', n: (o.photos || []).length }; });
        return send(res, 200, { v, items, sent: sentN(a.user.id) }, req), true;
      }
      // «Информация для риелторов» (закрытое поле объявления Кейби: контакт риелтора, комиссия, пометки) — только для показа
      // риелтору в карточке. Запрашиваем у CRM при открытии карточки и нигде не храним: ни в квартире, ни в подборке,
      // ни в базе. Поэтому в отправку клиенту и в запросы к ИИ оно попасть не может
      const ri = p.match(/^\/api\/base\/(-?\d+)\/rinfo$/);
      if (ri && req.method === 'GET') {
        const id = +ri[1], o = crm.objects.find((x) => x.id === id);
        if (!o || o.src !== 'kb') return send(res, 200, { info: '' }, req), true;
        const c = RINFO.get(id);
        if (c && Date.now() - c.at < 10 * 60e3) return send(res, 200, { info: c.info }, req), true;
        let info = '';
        try { const j = await crmGet('/realtor-info/' + id); info = String((j && j.info) || '').slice(0, 4000); } catch (e) { return send(res, 200, { info: '', error: 'CRM не ответила' }, req), true; }   // ошибку не запоминаем
        RINFO.set(id, { at: Date.now(), info }); if (RINFO.size > 2000) RINFO.delete(RINFO.keys().next().value);
        return send(res, 200, { info }, req), true;
      }
      const bo = p.match(/^\/api\/base\/(-?\d+)$/);
      if (bo && req.method === 'GET') {
        const o = crm.objects.find((x) => x.id === +bo[1]);
        if (!o) return send(res, 404, { error: 'Квартиры уже нет в базе' }, req), true;
        const to = sentTo(a.user.id).get(o.id) || new Set(), chats = db.chats[a.user.id] || {};
        const inQ = Object.entries(db.queues[a.user.id] || {}).filter(([, q]) => q.items.includes(o.id) || (q.cur && q.cur.id === o.id)).map(([k]) => k);
        return send(res, 200, { flat: card(o, baseOf(req)), sent: [...to].filter((k) => chats[k]).map((k) => ({ chat: k, name: chats[k].name || '' })), queued: inQ }, req), true;
      }
      // переслать квартиру из Базы выбранным клиентам: в историю их подборки и в очередь отправки (фото, затем описание)
      const bs = p.match(/^\/api\/base\/(-?\d+)\/send$/);
      if (bs && req.method === 'POST') {
        const id = +bs[1], o = crm.objects.find((x) => x.id === id), b = await body(req);
        if (!o) return send(res, 404, { error: 'Квартиры уже нет в базе' }, req), true;
        const done = [], skip = [], was = sentTo(a.user.id).get(id) || new Set(), u = db.picks[a.user.id] = db.picks[a.user.id] || {};
        for (const t of (Array.isArray(b.to) ? b.to : []).map(String).slice(0, 50)) {
          const ch = (db.chats[a.user.id] || {})[t], conn = ch && db.connections[ch.conn];
          if (!ch) continue;
          if (!conn || !conn.is_enabled || !conn.can_reply) { skip.push(ch.name + ': бот не может отвечать'); continue; }
          if (isStale(ch)) { skip.push(ch.name + ': не было переписки 24 часа — напишите клиенту в Telegram'); continue; }
          if (was.has(t)) { skip.push(ch.name + ': уже отправлена'); continue; }
          const q = queueOf(a.user.id, t);
          if (q.items.includes(id) || (q.cur && q.cur.id === id)) { skip.push(ch.name + ': уже в очереди'); continue; }
          let pk = u[t];
          if (!pk || !pk.res || !pk.res.ok) pk = u[t] = { at: Date.now(), text: '', res: { ok: true, items: [] }, sent: [], seen: Date.now(), dec: {}, ver: (pk && pk.ver) || 0, ...(pk && pk.wat ? { wat: pk.wat } : {}) };
          if (!pk.res.items.some((x) => x.id === id)) pk.res = { ...pk.res, items: [...pk.res.items, { id, score: null, parts: null, whys: {}, flat: card(o, baseOf(req)), added: Date.now(), base: 1 }] };
          q.items.push(id); decide(pk, id, 'q'); done.push(ch.name);
        }
        if (done.length) bump && bump(a.user.id);
        save(); qTick();
        return send(res, 200, { done, skip }, req), true;
      }
      // лёгкая проверка очереди (раз в несколько секунд, пока она идёт): состояние и версия подборки — саму подборку
      // телефон перезапрашивает, только если она изменилась
      const qm = p.match(/^\/api\/chats\/(-?\d+)\/queue$/);
      if (qm && req.method === 'GET') {
        const pk = (db.picks[a.user.id] || {})[qm[1]] || null;
        return send(res, 200, { queue: qState(a.user.id, qm[1]), ver: pk ? pk.ver || 0 : 0 }, req), true;
      }
      const pm = p.match(/^\/api\/chats\/(-?\d+)\/pick$/);
      if (pm && req.method === 'GET') {
        const run = RUN.get(a.user.id + ':' + pm[1]) || null, pk = (db.picks[a.user.id] || {})[pm[1]] || null;
        const cl = (db.clients[a.user.id] || {})[pm[1]] || null;
        return send(res, 200, { running: run, last: withFresh(pk), queue: qState(a.user.id, pm[1]), client: cl }, req), true;
      }
      const vm = p.match(/^\/api\/chats\/(-?\d+)\/voice$/);
      if (vm && req.method === 'POST') {
        const ch = (db.chats[a.user.id] || {})[vm[1]], conn = ch && db.connections[ch.conn];
        if (!ch) return send(res, 404, { error: 'Чат не найден' }, req), true;
        if (!conn || !conn.is_enabled || !conn.can_reply) return send(res, 400, { error: 'Бот не может отвечать от вашего имени. Проверьте: Настройки Telegram → Telegram для бизнеса → Чат-боты' }, req), true;
        const u = new URL(req.url, 'http://x');
        try {
          const buf = await rawBody(req, 15 * 1024 * 1024);
          if (buf.length < 200) return send(res, 400, { error: 'Голосовое пустое' }, req), true;
          const x = await sendVoice(a.user.id, vm[1], buf, String(req.headers['content-type'] || ''), +u.searchParams.get('du') || 0, String(u.searchParams.get('key') || '').slice(0, 40));
          return send(res, 200, { msg: x && { ...x, f: undefined, u: mediaPath(a.user.id, vm[1], x.id, x.k) } }, req), true;
        } catch (e) { return send(res, 400, { error: 'Голосовое не отправилось: ' + e.message }, req), true; }
      }
      const al = p.match(/^\/api\/chats\/(-?\d+)\/album$/);
      if (al && req.method === 'POST') {
        const ch = (db.chats[a.user.id] || {})[al[1]], conn = ch && db.connections[ch.conn];
        if (!ch) return send(res, 404, { error: 'Чат не найден' }, req), true;
        if (!conn || !conn.is_enabled || !conn.can_reply) return send(res, 400, { error: 'Бот не может отвечать от вашего имени. Проверьте: Настройки Telegram → Telegram для бизнеса → Чат-боты' }, req), true;
        const u = new URL(req.url, 'http://x');
        try {
          // тело — фото подряд, размеры в ?sz=…, все JPEG до 10 МБ (Telegram больше фото не берёт)
          const sz = String(u.searchParams.get('sz') || '').split(',').map(Number).filter((n) => n > 0);
          if (!sz.length || sz.length > 10 || sz.some((n) => n > 10 * 1024 * 1024)) return send(res, 400, { error: 'В альбоме от 1 до 10 фото, каждое до 10 МБ' }, req), true;
          const buf = await rawBody(req, 60 * 1024 * 1024);
          if (buf.length !== sz.reduce((x, y) => x + y, 0)) return send(res, 400, { error: 'Фото дошли не целиком, попробуйте ещё раз' }, req), true;
          let o = 0; const files = sz.map((n) => { const b = buf.subarray(o, o + n); o += n; return { buf: Buffer.from(b), type: 'image/jpeg' }; });
          const xs = await sendAlbum(a.user.id, al[1], files, String(u.searchParams.get('cap') || ''), String(u.searchParams.get('key') || '').slice(0, 40));
          return send(res, 200, { msgs: xs.map((x) => x && { ...x, f: undefined, u: x.f ? mediaPath(a.user.id, al[1], x.id, x.k, x.mt) : undefined }) }, req), true;
        } catch (e) { return send(res, /слишком/.test(e.message) ? 413 : 400, { error: /слишком/.test(e.message) ? 'Фото слишком большие' : 'Фото не отправились: ' + e.message }, req), true; }
      }
      const fl = p.match(/^\/api\/chats\/(-?\d+)\/file$/);
      if (fl && req.method === 'POST') {
        const ch = (db.chats[a.user.id] || {})[fl[1]], conn = ch && db.connections[ch.conn];
        if (!ch) return send(res, 404, { error: 'Чат не найден' }, req), true;
        if (!conn || !conn.is_enabled || !conn.can_reply) return send(res, 400, { error: 'Бот не может отвечать от вашего имени. Проверьте: Настройки Telegram → Telegram для бизнеса → Чат-боты' }, req), true;
        const u = new URL(req.url, 'http://x');
        try {
          const buf = await rawBody(req, 50 * 1024 * 1024);
          if (!buf.length) return send(res, 400, { error: 'Файл пустой' }, req), true;
          const x = await sendFile(a.user.id, fl[1], buf, String(req.headers['content-type'] || '').split(';')[0].trim(), String(u.searchParams.get('name') || ''), String(u.searchParams.get('key') || '').slice(0, 40));
          return send(res, 200, { msg: x && { ...x, f: undefined, u: x.f ? mediaPath(a.user.id, fl[1], x.id, x.k, x.mt) : undefined } }, req), true;
        } catch (e) { return send(res, /слишком/.test(e.message) ? 413 : 400, { error: /слишком/.test(e.message) ? 'Файл больше 50 МБ — Telegram не даёт ботам отправлять такие' : 'Файл не отправился: ' + e.message }, req), true; }
      }
      // комментарий Марте (клиент его не видит) и слежение за новыми квартирами
      const cn = p.match(/^\/api\/chats\/(-?\d+)\/(note|watch)$/);
      if (cn && req.method === 'POST') {
        if (!(db.chats[a.user.id] || {})[cn[1]]) return send(res, 404, { error: 'Чат не найден' }, req), true;
        const b = await body(req), cl = clientOf(a.user.id, cn[1]);
        let removed = null;
        if (cn[2] === 'note') {
          const t = short(b.text, 1000); if (!t) return send(res, 400, { error: 'Пустой комментарий' }, req), true;
          note(cl, 'note', t); cl.cmt = [...(cl.cmt || []), { at: Date.now(), text: t }].slice(-30);
          // уже подобранные квартиры, которые комментарий исключает (ЖК, район), — убираем из «Нового» сразу
          const pk = (db.picks[a.user.id] || {})[cn[1]];
          if (pk && pk.res && pk.res.ok && pk.res.items.length && S.openaiKey && !tokState(a.user.id).over) {
            const open = pk.res.items.filter((x) => !(pk.dec || {})[x.id] && !(pk.sent || []).includes(x.id)).map((x) => x.id);
            try {
              const ex = await UALS.run({ uid: a.user.id }, () => matcher.excluded(t, open));
              if (ex.ids.length) { const off = new Set(ex.ids); pk.res = { ...pk.res, items: pk.res.items.filter((x) => !off.has(x.id)) }; pk.ver = (pk.ver || 0) + 1; }
              removed = { n: ex.ids.length, places: ex.places };
            } catch (e) { console.error('комментарий → подборка:', e.message); }
          }
        }
        else if (cl.watch !== !!b.on) {
          if (b.on) watchOn(cl); else { cl.watch = false; cl.idleOff = false; }
          note(cl, 'w', cl.watch ? 'Включила Слежку. Буду добавлять в подборку подходящие новые квартиры' : 'Выключила Слежку. Новые квартиры больше не добавляю, требования клиента сохранила');
        }
        bump && bump(a.user.id); save();
        return send(res, 200, { client: cl, removed }, req), true;
      }
      const ps = p.match(/^\/api\/chats\/(-?\d+)\/pick\/seen$/);
      // избранное подборки: риелтор откладывает квартиры (клиенту не уходят), потом отправляет все разом или по одной
      const pf = p.match(/^\/api\/chats\/(-?\d+)\/pick\/(fav|favsend)$/);
      if (pf && req.method === 'POST') {
        const b = await body(req), pk = (db.picks[a.user.id] || {})[pf[1]];
        if (!pk || !pk.res || !pk.res.ok) return send(res, 404, { error: 'Подборки нет' }, req), true;
        const dec = pk.dec = pk.dec || {}, sent = pk.sent || [];
        if (pf[2] === 'fav') {
          const id = +b.id;
          if (!pk.res.items.some((x) => x.id === id)) return send(res, 404, { error: 'Квартиры нет в подборке' }, req), true;
          if (b.on) { if (sent.includes(id) || (dec[id] && dec[id].s !== 'fav' && dec[id].s !== 'rej')) return send(res, 400, { error: 'Квартира уже отправлена или в очереди' }, req), true; decide(pk, id, 'fav'); }
          else if (dec[id] && dec[id].s === 'fav') { delete dec[id]; pk.ver = (pk.ver || 0) + 1; }
          bump && bump(a.user.id); save();
          return send(res, 200, { ok: true, dec, queue: qState(a.user.id, pf[1]) }, req), true;
        }
        // «Отправить все»: избранные в очередь — в том порядке, в каком их добавляли
        const ch = (db.chats[a.user.id] || {})[pf[1]], conn = ch && db.connections[ch.conn];
        if (!ch) return send(res, 404, { error: 'Чат не найден' }, req), true;
        if (isStale(ch)) return send(res, 400, { error: STALE_ERR }, req), true;
        if (!conn || !conn.is_enabled || !conn.can_reply) return send(res, 400, { error: 'Бот не может отвечать от вашего имени. Проверьте: Настройки Telegram → Telegram для бизнеса → Чат-боты' }, req), true;
        const q = queueOf(a.user.id, pf[1]), has = new Set(crm.objects.map((o) => o.id));
        const ids = Object.entries(dec).filter(([, v]) => v.s === 'fav').sort((x, y) => x[1].at - y[1].at).map(([k]) => +k).filter((id) => has.has(id) && !sent.includes(id));
        for (const id of ids) if (!q.items.includes(id) && !(q.cur && q.cur.id === id)) { q.items.push(id); decide(pk, id, 'q'); }
        bump && bump(a.user.id); save(); qTick();
        return send(res, 200, { ok: true, n: ids.length, dec, queue: qState(a.user.id, pf[1]) }, req), true;
      }
      const pr = p.match(/^\/api\/chats\/(-?\d+)\/pick\/reject$/);
      if (pr && req.method === 'POST') {
        const b = await body(req), pk = (db.picks[a.user.id] || {})[pr[1]], id = +b.id;
        if (!pk) return send(res, 404, { error: 'Подборки нет' }, req), true;
        const q = queueOf(a.user.id, pr[1]); q.items = q.items.filter((x) => x !== id);
        decide(pk, id, 'rej', b.r || ''); bump && bump(a.user.id); save();
        return send(res, 200, { ok: true, dec: pk.dec, queue: qState(a.user.id, pr[1]) }, req), true;
      }
      if (ps && req.method === 'POST') { const pk = (db.picks[a.user.id] || {})[ps[1]]; if (pk) { pk.seen = Date.now(); save(); } return send(res, 200, { ok: true }, req), true; }
      // квартира клиенту: в очередь (одна раз в 25–65 с, чтобы квартиры не смешивались и не выглядели рассылкой)
      // переслать квартиру из переписки в другие чаты: тем же порядком (фото, затем описание), через очередь получателя
      const fm = p.match(/^\/api\/chats\/(-?\d+)\/forward$/);
      if (fm && req.method === 'POST') {
        const src = (db.chats[a.user.id] || {})[fm[1]], b = await body(req);
        if (!src) return send(res, 404, { error: 'Чат не найден' }, req), true;
        const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number), msgs = ids.map((i) => src.msgs.find((x) => x.id === i)).filter(Boolean);
        if (!msgs.length || msgs.length !== ids.length) return send(res, 400, { error: 'Не нашла эти сообщения, обновите страницу' }, req), true;
        const lid = (msgs.find((x) => x.lid != null) || {}).lid, flat = lid != null && crm.objects.some((o) => o.id === lid);
        const fw = { photos: msgs.filter((x) => x.k === 'photo' && x.f).map((x) => x.f).slice(0, 30), text: (msgs.filter((x) => x.k === 'text' && x.text).pop() || {}).text || '' };
        if (!flat && !fw.photos.length && !fw.text) return send(res, 400, { error: 'Нечего пересылать' }, req), true;
        const done = [], skip = [];
        for (const t of (Array.isArray(b.to) ? b.to : []).map(String).slice(0, 50)) {
          const ch = (db.chats[a.user.id] || {})[t], conn = ch && db.connections[ch.conn];
          if (!ch || t === fm[1]) continue;
          if (!conn || !conn.is_enabled || !conn.can_reply) { skip.push(ch.name + ': бот не может отвечать'); continue; }
          if (isStale(ch)) { skip.push(ch.name + ': не было переписки 24 часа — напишите клиенту в Telegram'); continue; }
          const q = queueOf(a.user.id, t), pk = (db.picks[a.user.id] || {})[t];
          if (flat) {
            if (pk && pk.sent.includes(lid)) { skip.push(ch.name + ': уже отправлена'); continue; }
            if (!q.items.includes(lid) && !(q.cur && q.cur.id === lid)) { q.items.push(lid); if (pk) decide(pk, lid, 'q'); }
          } else q.items.push({ fw });
          done.push(ch.name); bump && bump(a.user.id);
        }
        save(); qTick();
        return send(res, 200, { done, skip }, req), true;
      }
      const sm = p.match(/^\/api\/chats\/(-?\d+)\/(listing|queue)$/);
      if (sm && req.method === 'POST') {
        const ch = (db.chats[a.user.id] || {})[sm[1]];
        if (!ch) return send(res, 404, { error: 'Чат не найден' }, req), true;
        const b = await body(req), q = queueOf(a.user.id, sm[1]);
        if (sm[2] === 'queue') {
          const pq = (db.picks[a.user.id] || {})[sm[1]];
          if (b.act === 'cancel') { if (pq) q.items.filter((x) => typeof x === 'number').forEach((x) => decide(pq, x, 'rej', 'убрано из очереди')); q.items = []; if (q.paused && q.cur) { if (pq && q.cur.id != null) decide(pq, q.cur.id, 'rej', 'отправка отменена'); q.cur = null; } q.paused = false; q.error = null; }
          if (b.act === 'now' || b.act === 'retry') { q.next = 0; if (q.paused) { q.paused = false; q.error = null; if (q.cur) q.cur.tries = 0; } }
          if (b.act === 'remove') { const id = +b.id; if (q.items.includes(id)) { q.items = q.items.filter((x) => x !== id); if (pq) decide(pq, id, 'rej', 'убрано из очереди'); bump && bump(a.user.id); } }
          save(); qTick(); return send(res, 200, { queue: qState(a.user.id, sm[1]), dec: (pq && pq.dec) || {} }, req), true;
        }
        const conn = db.connections[ch.conn];
        if (sm[2] === 'listing' && isStale(ch)) return send(res, 400, { error: STALE_ERR }, req), true;
        if (!conn || !conn.is_enabled || !conn.can_reply) return send(res, 400, { error: 'Бот не может отвечать от вашего имени. Проверьте: Настройки Telegram → Telegram для бизнеса → Чат-боты' }, req), true;
        const id = +b.id;
        if (!crm.objects.some((x) => x.id === id)) return send(res, 404, { error: 'Квартиры уже нет в базе CRM' }, req), true;
        let pk = (db.picks[a.user.id] || {})[sm[1]];
        if (pk && pk.sent.includes(id)) return send(res, 400, { error: 'Эта квартира уже отправлена клиенту' }, req), true;
        // из разовой подборки: квартира попадает в историю основной подборки клиента (в «Новое» — нет, она уже решена)
        if (b.inc && typeof b.inc === 'object') {
          const u = db.picks[a.user.id] = db.picks[a.user.id] || {};
          if (!pk || !pk.res || !pk.res.ok) pk = u[sm[1]] = { at: Date.now(), text: '', res: { ok: true, items: [] }, sent: [], seen: Date.now(), dec: {}, ver: (pk && pk.ver) || 0, ...(pk && pk.wat ? { wat: pk.wat } : {}) };
          if (!pk.res.items.some((x) => x.id === id)) {
            const o = crm.objects.find((x) => x.id === id), num = (v) => Math.max(0, Math.min(100, Math.round(+v) || 0));
            const pt = b.inc.parts || {}, wh = b.inc.whys || {};
            pk.res = { ...pk.res, items: [...pk.res.items, { id, score: num(b.inc.score), parts: { loc: num(pt.loc), comp: num(pt.comp), flat: num(pt.flat) },
              whys: Object.fromEntries(['loc', 'comp', 'flat'].filter((k) => wh[k]).map((k) => [k, short(wh[k], 300)])), flat: card(o, baseOf(req)), added: Date.now(), inc: 1 }] };
          }
        }
        if (!q.items.includes(id) && !(q.cur && q.cur.id === id)) { q.items.push(id); if (pk) decide(pk, id, 'q'); bump && bump(a.user.id); }
        save(); qTick();
        return send(res, 200, { queue: qState(a.user.id, sm[1]) }, req), true;
      }
      if (a.user.role !== 'admin') return false;
      // ---- админ: контроль и настройки Марты ----
      if (p === '/api/admin/marta' && req.method === 'GET') {
        const days = Object.keys(db.aiUsage).sort().slice(-14).map((d) => ({ d, ...db.aiUsage[d] }));
        const eff = (st) => S.prompts[st] ? 'marta' : crm.prompts[st] ? 'crm' : 'default';
        return send(res, 200, {
          settings: { crmUrl: crmBase(), crmToken: S.crmToken ? '••••' + S.crmToken.slice(-4) : '', openaiKey: S.openaiKey ? '••••' + S.openaiKey.slice(-4) : '', model: S.model, priceIn: +S.priceIn, priceOut: +S.priceOut, usdRub: +S.usdRub, dayTok: +S.dayTok || 0, pickTtlH: S.pickTtlH == null ? 48 : +S.pickTtlH, userTok: S.userTok || {} },
          tokToday: Object.fromEntries((db.users || []).map((u) => [u.id, tokState(u.id)])),
          spend: Object.entries(Object.assign(Object.fromEntries((db.users || []).map((u) => [u.id, {}])), db.aiUser)).map(([uid, m]) => { const u = (db.users || []).find((x) => String(x.id) === String(uid)); return { uid, name: u ? u.name : 'Удалённый сотрудник', login: u ? u.login : '', months: m }; }),
          crm: { count: crm.objects.length, withPhotos: crm.objects.filter((o) => (o.photos || []).length).length, bySrc: crm.objects.reduce((a, o) => { const k = o.src || 'crm'; a[k] = (a[k] || 0) + 1; return a; }, {}), warn: crm.errors || [], noPoint: crm.objects.filter((o) => o.lat == null).length, stations: crm.stations.length, at: sync.at, error: sync.error, busy: sync.busy },
          geo: matcher.geoStatus ? matcher.geoStatus() : null,
          usage: days, log: db.matchLog.slice(0, 60),
          prompts: Object.fromEntries(['loc', 'comp', 'flat'].map((st) => [st, { text: S.prompts[st] || crm.prompts[st] || matcher.DEF_PROMPTS[st], src: eff(st) }])),
        }, req), true;
      }
      if (p === '/api/admin/marta' && req.method === 'POST') {
        const b = await body(req);
        if (typeof b.crmUrl === 'string') { const u = b.crmUrl.trim().replace(/\/+$/, ''); if (u && !/^https?:\/\/[\w.-]+(:\d+)?$/.test(u)) return send(res, 400, { error: 'Адрес CRM — например https://adresacrm.ru' }, req), true; S.crmUrl = u || DEF_CRM; }
        if (typeof b.crmToken === 'string' && b.crmToken.trim()) { const t = b.crmToken.trim(); if (!/^[a-f0-9]{32,128}$/i.test(t)) return send(res, 400, { error: 'Ключ CRM — длинная строка из цифр и букв a–f, скопируйте её из CRM целиком' }, req), true; S.crmToken = t; }
        if (typeof b.openaiKey === 'string' && b.openaiKey.trim()) { const k = b.openaiKey.trim(); if (!/^sk-[\w-]{20,}$/.test(k)) return send(res, 400, { error: 'Ключ OpenAI начинается с sk-' }, req), true; S.openaiKey = k; }
        if (typeof b.model === 'string' && b.model.trim()) S.model = b.model.trim().slice(0, 60);
        for (const k of ['priceIn', 'priceOut', 'usdRub']) if (b[k] != null && b[k] !== '') { const v = +String(b[k]).replace(',', '.'); if (!(v >= 0 && v < 100000)) return send(res, 400, { error: 'Цена и курс — числа, например 0.75 и 80' }, req), true; S[k] = v; }
        if (b.dayTok != null) { const v = b.dayTok === '' ? 0 : +String(b.dayTok).replace(/\s/g, ''); if (!(v >= 0 && v < 1e10)) return send(res, 400, { error: 'Лимит — число токенов платформы, например 2000, или 0 без лимита' }, req), true; S.dayTok = Math.round(v); }
        if (b.pickTtlH != null) { const v = b.pickTtlH === '' ? 0 : +String(b.pickTtlH).replace(/\s/g, ''); if (!(v >= 0 && v <= 24 * 365)) return send(res, 400, { error: 'Часы — число, например 48, или 0, чтобы не удалять' }, req), true; S.pickTtlH = Math.round(v); try { sweepIdle(); } catch (e) {} }
        if (b.userTok && typeof b.userTok === 'object') for (const [uid, x] of Object.entries(b.userTok)) {
          if (!/^\d+$/.test(uid)) continue; S.userTok = S.userTok || {};
          if (x == null || x === '') delete S.userTok[uid];
          else { const v = +String(x).replace(/\s/g, ''); if (!(v >= 0 && v < 1e10)) return send(res, 400, { error: 'Лимит — число токенов платформы, например 2000, или 0 без лимита' }, req), true; S.userTok[uid] = Math.round(v); }
        }
        if (b.prompts && typeof b.prompts === 'object') for (const st of ['loc', 'comp', 'flat']) if (typeof b.prompts[st] === 'string') {
          const t = b.prompts[st].trim().slice(0, 8000);
          if (!t || t === matcher.DEF_PROMPTS[st] || t === crm.prompts[st]) delete S.prompts[st]; else S.prompts[st] = t;
        }
        save();
        if (b.crmToken || b.crmUrl) await syncNow();
        return send(res, 200, { ok: true }, req), true;
      }
      // ---- админ: проверка очистки водяных знаков, «до/после» на настоящих квартирах из базы ----
      if (p === '/api/admin/wm' && req.method === 'GET') {
        const b = baseOf(req), plats = {};
        for (const pl of ['avito', 'cian', 'yandex', 'youla']) {
          const all = crm.objects.filter((o) => wmOf(o) === pl && (o.photos || []).length), done = all.map((o) => [o, wmRes(o.id)]).filter(([, r]) => r);
          const flats = done.sort((x, y) => y[1].at - x[1].at).slice(0, 8).map(([o, r]) => ({ id: o.id, addr: short(o.addr, 80), src: o.src,
            photos: r.files.slice(0, 12).map((f, i) => ({ orig: photoUrl(b, f) + '&w=1', clean: r.ok[i] === 1 ? photoUrl(b, 'w-' + f) : null, why: r.ok[i] === 1 ? '' : r.ok[i] })) }));
          plats[pl] = { name: WMN[pl], flats: all.length, checked: done.length, sendable: done.filter(([, r]) => r.ok.some((x) => x === 1)).length, learned: wm.hasCache(PH_DIR, pl), running: WMQ.length, list: flats };
        }
        return send(res, 200, { plats }, req), true;
      }
      if (p === '/api/admin/wm' && req.method === 'POST') {
        const bd = await body(req), pl = String(bd.pl || '');
        if (!WMN[pl]) return send(res, 400, { error: 'Нет такой площадки' }, req), true;
        // сначала квартиры, где фото больше — по ним площадка «выучит» знак
        const ids = crm.objects.filter((o) => wmOf(o) === pl && (o.photos || []).length).sort((a, b) => (b.photos || []).length - (a.photos || []).length).slice(0, Math.min(10, +bd.n || 5)).map((o) => o.id);
        prefetch(ids); wmPrefetch(ids);
        return send(res, 200, { ok: true, n: ids.length }, req), true;
      }
      // ключ для ежедневной проверки очистки (Claude): хранится только хэш, сам ключ показывается один раз
      if (p === '/api/admin/wm/key' && req.method === 'POST') {
        const bd = await body(req);
        if (bd.off) { delete db.settings.reviewKeyH; save(); return send(res, 200, { ok: true }, req), true; }
        const key = 'mrv_' + crypto.randomBytes(24).toString('hex');
        db.settings.reviewKeyH = crypto.createHash('sha256').update(key).digest('hex'); db.settings.reviewKeyAt = Date.now(); save();
        return send(res, 200, { key }, req), true;
      }
      if (p === '/api/admin/wm/key' && req.method === 'GET') return send(res, 200, { on: !!db.settings.reviewKeyH, at: db.settings.reviewKeyAt || 0, seen: db.settings.reviewSeenAt || 0 }, req), true;
      if (p === '/api/admin/marta/sync' && req.method === 'POST') { await syncNow(); return send(res, 200, { count: crm.objects.length, at: sync.at, error: sync.error }, req), true; }
      return false;
    },
  };
};
