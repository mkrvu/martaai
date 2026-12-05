'use strict';
// Марта: квартиры из CRM «Адреса», ИИ-подбор по правилам CRM (match.js), отправка квартир клиентам, настройки и журнал для админа.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEF_CRM = 'https://adresacrm.ru';
const SYNC_MIN = 5;              // раз в сколько минут забирать квартиры из CRM
const LOG_MAX = 300;             // сколько подборов хранить в журнале

module.exports = function setupMarta({ db, save, DATA_DIR, OPENAI_API, tg, send, body, storeMsg, bump }) {
  const S = db.settings.marta = Object.assign({ crmUrl: DEF_CRM, crmToken: '', openaiKey: '', model: 'gpt-5.4-mini', dayLimit: 5, prompts: {} }, db.settings.marta || {});
  if (!db.settings.photoSecret) { db.settings.photoSecret = crypto.randomBytes(24).toString('hex'); save(); }
  db.matchLog = db.matchLog || [];
  db.aiUsage = db.aiUsage || {};
  db.matchDay = db.matchDay || {};

  // ---------- квартиры из CRM ----------
  const CRM_FILE = path.join(DATA_DIR, 'crm.json'), PH_DIR = path.join(DATA_DIR, 'photos');
  fs.mkdirSync(PH_DIR, { recursive: true, mode: 0o700 });
  let crm = { objects: [], stations: [], prompts: {}, at: null };
  try { crm = Object.assign(crm, JSON.parse(fs.readFileSync(CRM_FILE, 'utf8'))); } catch (e) { /* ещё не забирали */ }
  const sync = { at: crm.at, error: null, busy: false, next: 0 };
  const crmBase = () => String(S.crmUrl || DEF_CRM).trim().replace(/\/+$/, '');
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
      crm = { objects: o.objects, stations: st.stations || [], prompts: pr || {}, at: new Date().toISOString() };
      fs.writeFileSync(CRM_FILE + '.tmp', JSON.stringify(crm), { mode: 0o600 }); fs.renameSync(CRM_FILE + '.tmp', CRM_FILE);
      sync.at = crm.at; sync.error = null;
    } catch (e) { sync.error = e.name === 'TimeoutError' ? 'CRM не ответила за 30 секунд' : e.cause ? 'нет связи с CRM (' + (e.cause.code || e.cause.message) + ')' : e.message; }
    finally { sync.busy = false; }
  }
  setInterval(() => syncNow().catch(() => {}), SYNC_MIN * 60e3).unref();
  setTimeout(() => syncNow().catch(() => {}), 3000).unref();

  // ---------- подбор ----------
  const day = () => new Date(Date.now() + 3 * 36e5).toISOString().slice(0, 10);   // день по Москве
  const matcher = require('./match')({
    getSettings: () => ({ openaiKey: S.openaiKey, openaiBase: OPENAI_API, model: S.model || 'gpt-5.4-mini', geoApi: process.env.GEO_API || '',
      prompts: { loc: S.prompts.loc || crm.prompts.loc || null, comp: S.prompts.comp || crm.prompts.comp || null, flat: S.prompts.flat || crm.prompts.flat || null } }),
    getPool: () => crm.objects,
    getStations: () => crm.stations,
    onUsage: (u) => { const d = db.aiUsage[day()] = db.aiUsage[day()] || { calls: 0, in: 0, out: 0 }; d.calls++; d.in += u.prompt_tokens || 0; d.out += u.completion_tokens || 0; },
  });
  const sign = (f) => crypto.createHmac('sha256', db.settings.photoSecret).update(f).digest('hex').slice(0, 20);
  const photoUrl = (base, f) => `${base}/p/${f}?s=${sign(f)}`;
  const baseOf = (req) => (String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || req.headers['x-forwarded-host'] ? 'https' : 'http') + '://' + String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const short = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
  function card(o, base) {
    const d = o.cd || {};
    return { id: o.id, addr: o.addr, rooms: o.rooms, price: o.price, deposit: o.deposit || 0, ku: !!o.ku, area: d.totalArea || null, kitchen: d.kitchenArea || null,
      floor: d.floor ?? null, floors: d.floors ?? null, district: d.district || '', repair: d.repair || '', amen: Array.isArray(d.amen) ? d.amen : [],
      about: short(o.about, 1500), whom: short(o.whom, 300), created: o.created, updated: o.updated, lat: o.lat, lng: o.lng,
      photos: (o.photos || []).slice(0, 10).map((f) => photoUrl(base, f)) };
  }
  const usedToday = (uid) => (db.matchDay[uid] && db.matchDay[uid].d === day()) ? db.matchDay[uid].n : 0;

  // ---------- фото: подписанная ссылка, без входа (её открывает и Telegram) ----------
  async function photo(req, res, f) {
    const url = new URL(req.url, 'http://x');
    if (!/^[a-f0-9]{32}\.jpg$/.test(f) || url.searchParams.get('s') !== sign(f)) { res.writeHead(404); return res.end(); }
    const file = path.join(PH_DIR, f);
    try {
      if (!fs.existsSync(file)) {
        const r = await crmGet('/photo/' + f, true);
        if (!r.ok) { res.writeHead(404); return res.end(); }
        fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()), { mode: 0o600 });
      }
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=604800', 'x-content-type-options': 'nosniff' });
      fs.createReadStream(file).pipe(res);
    } catch (e) { res.writeHead(502); res.end(); }
  }

  // ---------- текст квартиры для клиента ----------
  const fmt = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const REP = { cosmetic: 'косметический ремонт', euro: 'евроремонт', design: 'дизайнерский ремонт', no: 'без ремонта' };
  function caption(o) {
    const d = o.cd || {}, l1 = [o.rooms, d.totalArea ? d.totalArea + ' м²' : '', d.floor != null ? `${d.floor}${d.floors ? '/' + d.floors : ''} эт.` : ''].filter(Boolean).join(', ');
    const lines = [`🏠 ${l1}`, `💰 ${fmt(o.price)} ₽/мес${o.ku ? ' (КУ включены)' : ''}${o.deposit ? ', залог ' + fmt(o.deposit) + ' ₽' : ''}`, `📍 ${o.addr}${d.district ? ' · ' + d.district + ' р-н' : ''}`];
    if (REP[d.repair]) lines.push('🛠 ' + REP[d.repair]);
    const ab = short(o.about, 600); if (ab) lines.push('', ab);
    return lines.join('\n').slice(0, 1000);
  }

  // ---------- обработчик ----------
  return {
    sync, syncNow, matcher, crmState: () => ({ count: crm.objects.length, at: sync.at, error: sync.error }),
    async handlePublic(req, res, p) {
      const m = p.match(/^\/p\/([a-f0-9]{32}\.jpg)$/); if (m) { await photo(req, res, m[1]); return true; }
      return false;
    },
    async handle(req, res, p, a) {
      // подбор: свободный текст запроса клиента
      if (p === '/api/match/limits') return send(res, 200, { left: a.user.role === 'admin' ? null : Math.max(0, (+S.dayLimit || 5) - usedToday(a.user.id)), max: +S.dayLimit || 5, count: crm.objects.length, ready: !!(S.openaiKey && crm.objects.length) }, req), true;
      if (p === '/api/match' && req.method === 'POST') {
        const b = await body(req), text = short(b.text, 2000), budget = +b.budget || null;
        if (!text) return send(res, 400, { error: 'Опишите запрос клиента' }, req), true;
        if (!S.openaiKey) return send(res, 400, { error: 'Подбор ещё не настроен: нет ключа OpenAI (админка → Марта)' }, req), true;
        if (!crm.objects.length) return send(res, 400, { error: sync.error ? 'Нет квартир из CRM: ' + sync.error : 'Квартиры из CRM ещё не загружены' }, req), true;
        const lim = a.user.role !== 'admin', max = +S.dayLimit || 5;
        const rg = matcher.rangeOf(text, budget);
        if (!rg || !rg.budget || !rg.rooms.length) return send(res, 400, { error: 'Укажите в запросе бюджет и комнатность (или кто будет жить) — без них подбор не запускается' }, req), true;
        if (lim && usedToday(a.user.id) >= max) return send(res, 429, { error: `Подбор — не больше ${max} в день. Завтра снова можно` }, req), true;
        const t0 = Date.now();
        let r;
        try { r = await matcher.run(text, { budget }); } catch (e) { console.error('подбор', e); r = { ok: false, error: 'Ошибка подбора: ' + e.message }; }
        const entry = { at: Date.now(), uid: a.user.id, who: a.user.name, text, ok: !!r.ok, n: r.ok ? r.items.length : 0, inRange: r.inRange || 0, ms: Date.now() - t0,
          tokens: r.ai ? (r.ai.prompt_tokens || 0) + (r.ai.completion_tokens || 0) : 0, error: r.ok ? (r.aiError || null) : r.error, notFound: r.notFound || [] };
        db.matchLog.unshift(entry); db.matchLog.length = Math.min(db.matchLog.length, LOG_MAX);
        if (r.ok && lim) { const u = db.matchDay[a.user.id]; db.matchDay[a.user.id] = { d: day(), n: (u && u.d === day() ? u.n : 0) + 1 }; }
        save();
        if (!r.ok) return send(res, 400, { error: r.error }, req), true;
        const by = new Map(crm.objects.map((o) => [o.id, o])), base = baseOf(req);
        const items = r.items.map((i) => by.get(i.id) && { ...i, flat: card(by.get(i.id), base) }).filter(Boolean);
        return send(res, 200, { ...r, items, left: lim ? Math.max(0, max - usedToday(a.user.id)) : null }, req), true;
      }
      // квартира клиенту в Telegram: альбом фото с подписью (или текст, если фото нет)
      const sm = p.match(/^\/api\/chats\/(-?\d+)\/listing$/);
      if (sm && req.method === 'POST') {
        const ch = (db.chats[a.user.id] || {})[sm[1]];
        if (!ch) return send(res, 404, { error: 'Чат не найден' }, req), true;
        const conn = db.connections[ch.conn];
        if (!conn || !conn.is_enabled || !conn.can_reply) return send(res, 400, { error: 'Бот не может отвечать от вашего имени. Проверьте: Настройки Telegram → Telegram для бизнеса → Чат-боты' }, req), true;
        const b = await body(req), o = crm.objects.find((x) => x.id === +b.id);
        if (!o) return send(res, 404, { error: 'Квартиры уже нет в базе CRM' }, req), true;
        const base = baseOf(req), ph = (o.photos || []).slice(0, 10).map((f) => photoUrl(base, f)), cap = caption(o);
        let sent;
        try {
          if (ph.length > 1) sent = await tg('sendMediaGroup', { business_connection_id: ch.conn, chat_id: ch.id, media: ph.map((u, i) => ({ type: 'photo', media: u, ...(i ? {} : { caption: cap }) })) });
          else if (ph.length === 1) sent = await tg('sendPhoto', { business_connection_id: ch.conn, chat_id: ch.id, photo: ph[0], caption: cap });
          else sent = await tg('sendMessage', { business_connection_id: ch.conn, chat_id: ch.id, text: cap });
        } catch (e) { return send(res, 400, { error: 'Telegram не отправил: ' + e.message }, req), true; }
        const ms = [].concat(sent).filter((m) => m && m.message_id);
        if (storeMsg) { ms.forEach((m) => storeMsg(ch, m, true)); if (bump) bump(a.user.id); save(); }
        return send(res, 200, { ok: true, ids: ms.map((m) => m.message_id) }, req), true;
      }
      if (a.user.role !== 'admin') return false;
      // ---- админ: контроль и настройки Марты ----
      if (p === '/api/admin/marta' && req.method === 'GET') {
        const days = Object.keys(db.aiUsage).sort().slice(-14).map((d) => ({ d, ...db.aiUsage[d] }));
        const eff = (st) => S.prompts[st] ? 'marta' : crm.prompts[st] ? 'crm' : 'default';
        return send(res, 200, {
          settings: { crmUrl: crmBase(), crmToken: S.crmToken ? '••••' + S.crmToken.slice(-4) : '', openaiKey: S.openaiKey ? '••••' + S.openaiKey.slice(-4) : '', model: S.model, dayLimit: +S.dayLimit || 5 },
          crm: { count: crm.objects.length, withPhotos: crm.objects.filter((o) => (o.photos || []).length).length, noPoint: crm.objects.filter((o) => o.lat == null).length, stations: crm.stations.length, at: sync.at, error: sync.error, busy: sync.busy },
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
        if (b.dayLimit != null) S.dayLimit = Math.max(1, Math.min(100, +b.dayLimit | 0 || 5));
        if (b.prompts && typeof b.prompts === 'object') for (const st of ['loc', 'comp', 'flat']) if (typeof b.prompts[st] === 'string') {
          const t = b.prompts[st].trim().slice(0, 8000);
          if (!t || t === matcher.DEF_PROMPTS[st] || t === crm.prompts[st]) delete S.prompts[st]; else S.prompts[st] = t;
        }
        save();
        if (b.crmToken || b.crmUrl) await syncNow();
        return send(res, 200, { ok: true }, req), true;
      }
      if (p === '/api/admin/marta/sync' && req.method === 'POST') { await syncNow(); return send(res, 200, { count: crm.objects.length, at: sync.at, error: sync.error }, req), true; }
      return false;
    },
  };
};
