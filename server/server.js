// Марта — сервер: вход через Telegram-бота, админка, приём событий бота (Secretary / Business).
// Без внешних зависимостей: Node.js 20+, данные в JSON-файле.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || '/var/lib/marta';
const STATIC_DIR = process.env.STATIC_DIR || path.join(__dirname, '..');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://mkrvu.github.io').split(',').map(s => s.trim()).filter(Boolean);
const SESSION_DAYS = 30;
const LOGIN_TTL = 10 * 60e3;
const TG_API = process.env.TG_API || 'https://api.telegram.org';
// карта (Photon) через туннель с зарубежного сервера: relay-georgia.sh с SERVICE=photon пишет в /etc/hosts «127.0.0.1 photon.komoot.io»
// и открывает туннель на порт 8445 — тогда ищем места через него (сертификат проверяется как обычно)
// то же для запасного поиска Nominatim (SERVICE=nominatim, порт 8446)
try { const h = fs.readFileSync('/etc/hosts', 'utf8');
  if (!process.env.GEO_API && /^\s*127\.0\.0\.1\s+photon\.komoot\.io\b/m.test(h)) process.env.GEO_API = 'https://photon.komoot.io:8445/api/';
  if (!process.env.NOM_API && /^\s*127\.0\.0\.1\s+nominatim\.openstreetmap\.org\b/m.test(h)) process.env.NOM_API = 'https://nominatim.openstreetmap.org:8446/'; } catch {}
// OpenAI через свой прокси на зарубежном сервере (ho.ge); можно переопределить переменной OPENAI_API
const OPENAI_API = (process.env.OPENAI_API || 'https://92-118-150-108.sslip.io').replace(/\/+$/, '').replace(/\/v1$/, '');

// состояние поиска мест на карте для /api/health
function geoHealth() {
  const g = MARTA && MARTA.geoStatus ? MARTA.geoStatus() : null, via = process.env.GEO_API ? (/photon\.komoot\.io:8445/.test(process.env.GEO_API) ? 'туннель' : 'свой адрес') : 'напрямую';
  if (!g) return via;
  const n = g.nominatim || {}, nv = process.env.NOM_API ? 'туннель' : 'напрямую';
  return 'Photon ' + via + (g.photonSkip ? ', не отвечает — ищу через Nominatim (' + nv + ')' + (n.lastOkAt ? ', работает' : n.lastErr ? ', тоже не отвечает: ' + n.lastErr : '') : g.lastOkAt && (!g.lastErrAt || g.lastOkAt > g.lastErrAt) ? ', работает' : g.lastErrAt ? ', не отвечает: ' + g.lastErr : ', ещё не искала');
}

/* ---------- хранилище ---------- */
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
let db = { users: [], sessions: {}, connections: {}, settings: {}, offset: 0, chats: {}, cver: {} };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) { /* первый запуск */ }
let saveT = null;
function save() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, DB_FILE);
  }, 200);
}
const norm = s => String(s || '').trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@/, '').toLowerCase();

// первичная настройка из окружения (только при первом запуске)
if (process.env.BOT_TOKEN && !db.settings.botToken) { db.settings.botToken = process.env.BOT_TOKEN.trim(); save(); }
if (process.env.ADMIN && !db.settings.admins) { db.settings.admins = process.env.ADMIN.split(',').map(norm).filter(Boolean); save(); }
db.settings.admins = db.settings.admins || [];
db.chats = db.chats || {}; db.cver = db.cver || {};
// уведомления (Web Push): подписки устройств риелтора, у каждой свои тумблеры msgs (сообщения клиентов) и marta (Марта)
const PUSH = require('./push');
db.push = db.push || {};
if (!db.settings.vapid) { db.settings.vapid = PUSH.makeVapid(); save(); }
const PUSH_SUBJECT = process.env.PUSH_SUBJECT || 'https://github.com/mkrvu/martaai';
// настройки списка чатов сотрудника, как в Telegram: закреплённые, без звука, папки. Id чата — как в приложении: 't<id>', 'wmb'
db.prefs = db.prefs || {};
const prefsOf = (uid) => (db.prefs[uid] = db.prefs[uid] || { pins: [], mute: [], folders: [] });
function notify(uid, kind, data) {
  const subs = db.push[uid]; if (!subs || !subs.length) return;
  if (data && data.chat != null && (prefsOf(uid).mute || []).includes('t' + data.chat)) return;   // чат без уведомлений
  for (const s of subs.filter((x) => x[kind])) PUSH.sendPush(s.sub, data, db.settings.vapid, PUSH_SUBJECT).then((code) => {
    if (code === 404 || code === 410) { db.push[uid] = (db.push[uid] || []).filter((x) => x !== s); save(); }
    else if (code && code >= 400) console.error('push', code, new URL(s.sub.endpoint).host);
  });
}
const PUSH_KIND = { photo: 'Фото', voice: 'Голосовое сообщение', circle: 'Видеосообщение', video: 'Видео', audio: 'Аудио', sticker: 'Стикер', file: 'Файл', geo: 'Геопозиция', contact: 'Контакт' };
let MARTA = null; // ИИ-подбор и квартиры из CRM — см. marta.js (подключается ниже, когда объявлены tg/send/body)

/* ---------- сессии ---------- */
function newSession(uid) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = { uid, exp: Date.now() + SESSION_DAYS * 864e5 };
  save();
  return token;
}
function auth(req) {
  const m = (req.headers.authorization || '').match(/^Bearer ([a-f0-9]{64})$/);
  if (!m) return null;
  const s = db.sessions[m[1]];
  if (!s || s.exp < Date.now()) { if (s) { delete db.sessions[m[1]]; save(); } return null; }
  const u = db.users.find(x => x.id === s.uid);
  if (!u || u.blocked) return null;
  return { user: u, token: m[1] };
}
const dropSessions = uid => { for (const t in db.sessions) if (db.sessions[t].uid === uid) delete db.sessions[t]; };

/* ---------- Telegram ---------- */
const tgState = { bot: null, error: null, polling: false };
const aiState = { ok: null, error: null };
async function checkAI() {
  try {
    const r = await fetch(OPENAI_API + '/v1/models', { signal: AbortSignal.timeout(10000) }), t = await r.text();
    // без ключа настоящий OpenAI отвечает 401 с JSON-ошибкой про API key
    const isAI = (r.status === 401 && /api key|bearer|invalid_request_error/i.test(t)) || (r.ok && /"data"/.test(t));
    aiState.ok = isAI; aiState.http = r.status; aiState.error = isAI ? null : 'ответ не похож на OpenAI (HTTP ' + r.status + ')';
  }
  catch (e) { aiState.ok = false; aiState.error = (e.cause && (e.cause.code || e.cause.message)) || e.message; }
}
setInterval(checkAI, 60e3).unref();
async function tg(method, body, token = db.settings.botToken) {
  const r = await fetch(`${TG_API}/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(65000),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(j.description || 'Telegram error');
  return j.result;
}
const connFor = u => Object.values(db.connections).find(c => c.user_id === u.id && c.is_enabled) || null;

// вход: сайт получает одноразовый код, человек открывает t.me/бот?start=login_<код> и жмёт «Запустить»
const logins = new Map(); // code -> { created, status: 'wait'|'ok'|'denied', token, uid }
setInterval(() => { const t = Date.now(); for (const [k, v] of logins) if (t - v.created > LOGIN_TTL) logins.delete(k); }, 60e3).unref();

function upsertUser(from) {
  let u = db.users.find(x => x.id === from.id);
  const username = (from.username || '').toLowerCase();
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || (username ? '@' + username : 'Без имени');
  if (!u) {
    u = { id: from.id, username, name, role: 'realtor', created: Date.now() };
    db.users.push(u);
  } else Object.assign(u, { username, name });
  if (db.settings.admins.includes(username) || db.settings.admins.includes(String(from.id))) u.role = 'admin';
  u.lastLogin = Date.now();
  return u;
}
async function onPrivateMessage(m) {
  const text = (m.text || '').trim(), from = m.from;
  if (!from || from.is_bot) return;
  const mm = text.match(/^\/start(?:@\w+)?\s+login_([A-Za-z0-9_-]{16,58})$/);
  if (mm) {
    const L = logins.get(mm[1]);
    if (!L || Date.now() - L.created > LOGIN_TTL || L.status !== 'wait')
      return tg('sendMessage', { chat_id: m.chat.id, text: 'Ссылка для входа устарела. Обновите страницу Марты и нажмите «Войти через Telegram» ещё раз.' });
    const known = db.users.find(x => x.id === from.id);
    if (known && known.blocked) {
      L.status = 'denied';
      return tg('sendMessage', { chat_id: m.chat.id, text: 'Доступ к Марте закрыт администратором.' });
    }
    const u = upsertUser(from);
    L.status = 'ok'; L.uid = u.id; L.token = newSession(u.id);
    save();
    return tg('sendMessage', { chat_id: m.chat.id, text: `✅ Вы вошли в Марту${u.role === 'admin' ? ' как администратор' : ''}. Вернитесь в браузер — страница откроется сама.` });
  }
  if (/^\/start/.test(text))
    return tg('sendMessage', { chat_id: m.chat.id, text: 'Привет! Я Марта — помогаю риэлторам подбирать квартиры и отправлять их клиентам.\n\nВойти в сервис: откройте сайт Марты и нажмите «Войти через Telegram».\n\nЧтобы я видела переписку с клиентами: Настройки → Telegram для бизнеса → Чат-боты → добавьте меня.' });
}
/* ---------- переписка риэлтора с клиентами (Telegram для бизнеса) ---------- */
const MAX_MSGS = 400;
const nameOf = x => [x.first_name, x.last_name].filter(Boolean).join(' ') || (x.username ? '@' + x.username : x.title || 'Без имени');
function kindOf(m) {
  if (m.photo) return ['photo', m.caption || ''];
  if (m.video_note) return ['circle', ''];
  if (m.video) return ['video', m.caption || ''];
  if (m.voice) return ['voice', ''];
  if (m.audio) return ['audio', [m.audio.performer, m.audio.title].filter(Boolean).join(', ') || m.audio.file_name || ''];
  if (m.sticker) return ['sticker', m.sticker.emoji || ''];
  if (m.document) return ['file', (m.document.file_name || '') + (m.caption ? ', ' + m.caption : '')];
  if (m.location || m.venue) return ['geo', ''];
  if (m.contact) return ['contact', nameOf(m.contact)];
  return ['text', m.text || m.caption || ''];
}
const CSENT = new Map();   // сессия → версия и отпечатки чатов, отданные ей последними
const bump = uid => { db.cver[uid] = (db.cver[uid] || 0) + 1; };
function chatOf(uid, chat, connId) {
  const all = db.chats[uid] = db.chats[uid] || {};
  const c = all[chat.id] = all[chat.id] || { id: chat.id, msgs: [], unread: 0 };
  c.conn = connId; c.name = nameOf(chat); c.username = chat.username || '';
  return c;
}
function storeMsg(c, m, out, key) {
  if (c.hid && c.hid.includes(m.message_id)) return null;   // риелтор удалил у себя
  const [k, text] = kindOf(m);
  const old = c.msgs.find(x => x.id === m.message_id);
  if (old) { old.text = text; old.k = k; if (key) old.key = key; return old; }
  const x = { id: m.message_id, o: out ? 1 : 0, k, text, d: (m.date || 0) * 1000 || Date.now() };
  if (key) x.key = key;
  if (m.photo && m.photo.length) { const ps = m.photo[m.photo.length - 1]; x.f = ps.file_id; if (ps.width && ps.height) { x.w = ps.width; x.h = ps.height } }   // фото, голосовые и видео показываем в чате (через /m/…)
  const md = m.voice || m.audio || m.video_note || m.video;
  if (md) { x.f = md.file_id; x.du = md.duration || 0; if (md.width && md.height) { x.w = md.width; x.h = md.height } x.fs = md.file_size || 0; if (m.audio && m.audio.mime_type) x.mt = m.audio.mime_type; }
  if (m.media_group_id) x.g = String(m.media_group_id);
  if (m.reply_to_message && m.reply_to_message.message_id) x.r = m.reply_to_message.message_id;   // ответ на сообщение — показываем цитату
  c.msgs.push(x);
  if (c.msgs.length > MAX_MSGS) c.msgs.splice(0, c.msgs.length - MAX_MSGS);
  c.last = x.d;
  if (!out) c.unread = (c.unread || 0) + 1; else c.unread = 0;
  return x;
}
const chatsFor = uid => Object.values(db.chats[uid] || {}).sort((a, b) => (b.last || 0) - (a.last || 0));

function onUpdate(u) {
  const bc = u.business_connection;
  if (bc) {
    const usr = bc.user || {};
    db.connections[bc.id] = Object.assign(db.connections[bc.id] || { msgs: 0 }, {
      id: bc.id, user_id: usr.id, username: usr.username || '', name: [usr.first_name, usr.last_name].filter(Boolean).join(' '),
      is_enabled: !!bc.is_enabled, can_reply: !!(bc.rights ? bc.rights.can_reply : bc.can_reply),
      can_del_own: !!(bc.rights && bc.rights.can_delete_sent_messages), can_del_all: !!(bc.rights && bc.rights.can_delete_all_messages), date: (bc.date || 0) * 1000, updated: Date.now(),
    });
    return save();
  }
  const bm = u.business_message || u.edited_business_message;
  if (bm && db.connections[bm.business_connection_id]) {
    const c = db.connections[bm.business_connection_id];
    if (!u.edited_business_message) c.msgs = (c.msgs || 0) + 1;
    c.lastMsg = Date.now();
    if (bm.chat && bm.chat.type === 'private') {
      const out = !!(bm.from && bm.from.id === c.user_id);
      const ch = chatOf(c.user_id, bm.chat, c.id), x = storeMsg(ch, bm, out);
      // переписка в Telegram (клиент или сам риелтор, не наш бот) — бот снова может писать в этот чат 24 часа
      if (!u.edited_business_message && !bm.sender_business_bot) ch.act = Math.max(ch.act || 0, (bm.date || 0) * 1000 || Date.now());
      if (x && u.edited_business_message) x.e = 1;
      bump(c.user_id);
      if (!out && !u.edited_business_message && x) {
        const t = x.k === 'text' ? x.text : (PUSH_KIND[x.k] || 'Сообщение') + (x.k !== 'contact' && x.text ? ': ' + x.text : '');
        notify(c.user_id, 'msgs', { title: ch.name || 'Клиент', body: String(t || '').slice(0, 180), chat: String(ch.id), tag: 'c' + ch.id });
      }
    }
    return save();
  }
  const dm = u.deleted_business_messages;
  if (dm && db.connections[dm.business_connection_id]) {
    const uid = db.connections[dm.business_connection_id].user_id, ch = (db.chats[uid] || {})[dm.chat.id];
    if (ch) { ch.msgs = ch.msgs.filter(x => !dm.message_ids.includes(x.id)); bump(uid); save(); }
    return;
  }
  if (u.message && u.message.chat && u.message.chat.type === 'private') onPrivateMessage(u.message).catch(e => console.error('reply', e.message));
}
async function poll() {
  if (tgState.polling) return;
  tgState.polling = true;
  while (db.settings.botToken) {
    try {
      const ups = await tg('getUpdates', { offset: db.offset || 0, timeout: 50,
        allowed_updates: ['message', 'business_connection', 'business_message', 'edited_business_message', 'deleted_business_messages'] });
      for (const u of ups) { db.offset = u.update_id + 1; try { onUpdate(u); } catch (e) { console.error(e); } }
      if (ups.length) save();
      tgState.error = null;
    } catch (e) {
      tgState.error = e.message;
      if (/Unauthorized|Not Found/i.test(e.message)) break;
      await new Promise(r => setTimeout(r, 5000));
    }
  }
  tgState.polling = false;
}
async function startBot() {
  if (!db.settings.botToken) { tgState.error = 'Токен бота не задан'; return; }
  try {
    tgState.bot = await tg('getMe');
    await tg('deleteWebhook', {});
    tgState.error = null;
    poll();
  } catch (e) {
    const c = e.cause && (e.cause.code || e.cause.message);
    tgState.error = /Unauthorized|Not Found/i.test(e.message) ? 'неверный токен бота (' + e.message + ')'
      : 'нет связи с api.telegram.org (' + e.message + (c ? ': ' + c : '') + ')';
    console.error('Бот не запустился:', tgState.error);
    setTimeout(startBot, 15e3);
  }
}

/* ---------- HTTP ---------- */
const hits = new Map(); // простое ограничение частоты запросов на вход
function tooMany(ip, max = 30) {
  const t = Date.now(), h = (hits.get(ip) || []).filter(x => t - x < 60e3);
  h.push(t); hits.set(ip, h);
  return h.length > max;
}
function send(res, code, obj, req) {
  const h = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
  const o = req && req.headers.origin;
  if (o && ORIGINS.includes(o)) Object.assign(h, { 'access-control-allow-origin': o, vary: 'Origin' });
  res.writeHead(code, h);
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((ok, bad) => {
    let s = '';
    req.on('data', d => { s += d; if (s.length > 1e5) { bad(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { bad(e); } });
  });
}
const pubUser = u => ({ id: u.id, login: u.username || 'id' + u.id, name: u.name, role: u.role, blocked: !!u.blocked, created: u.created, lastLogin: u.lastLogin, ava: MARTA && MARTA.userAvatarPath ? MARTA.userAvatarPath(u.id) : null });
const meOf = u => { const c = connFor(u); return { ...pubUser(u), telegram: c ? { connected: true, can_reply: c.can_reply, since: c.date } : { connected: false }, bot: tgState.bot ? '@' + tgState.bot.username : null }; };

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const f = path.normalize(path.join(STATIC_DIR, p));
  if (!f.startsWith(STATIC_DIR) || /\/(\.|server\/)/.test(f.slice(STATIC_DIR.length))) { res.writeHead(404); return res.end(); }
  fs.readFile(f, (e, d) => {
    if (e) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'x-content-type-options': 'nosniff' });
    res.end(d);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), p = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  // короткие адреса скриптов туннеля, чтобы набрать руками: curl -L <домен>/o | bash
  if (p === '/o' || p === '/t' || p === '/p' || p === '/n') {
    const sh = fs.readFileSync(path.join(__dirname, 'relay-georgia.sh'), 'utf8').replace('set -e\n', `set -e\nSERVICE=\${SERVICE:-${p === '/o' ? 'openai' : p === '/p' ? 'photon' : p === '/n' ? 'nominatim' : 'telegram'}}\n`);
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end(sh);
  }
  if (MARTA && await MARTA.handlePublic(req, res, p)) return;
  if (!p.startsWith('/api/')) return serveStatic(req, res);
  if (req.method === 'OPTIONS') {
    const o = req.headers.origin;
    res.writeHead(204, o && ORIGINS.includes(o) ? { 'access-control-allow-origin': o, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, DELETE', 'access-control-max-age': '600', vary: 'Origin' } : {});
    return res.end();
  }
  try {
    if (p === '/api/health') return send(res, 200, { ok: true, bot: tgState.bot ? '@' + tgState.bot.username : null, botError: tgState.error, crm: MARTA ? MARTA.crmState() : null, openai: aiState.ok ? 'доступен' : aiState.ok === false ? 'не работает: ' + aiState.error : 'проверяю', map: geoHealth(), tokenSet: !!db.settings.botToken, admins: db.settings.admins.length }, req);

    // ---- вход через бота ----
    if (p === '/api/auth/start' && req.method === 'POST') {
      if (tooMany(ip, 20)) return send(res, 429, { error: 'Слишком часто. Подождите минуту' }, req);
      if (!tgState.bot) return send(res, 503, { error: 'Бот не запущен на сервере: ' + (tgState.error || 'запускается') }, req);
      const code = crypto.randomBytes(18).toString('base64url');
      logins.set(code, { created: Date.now(), status: 'wait' });
      return send(res, 200, { code, bot: tgState.bot.username, url: `https://t.me/${tgState.bot.username}?start=login_${code}`, ttl: LOGIN_TTL }, req);
    }
    if (p === '/api/auth/poll') {
      if (tooMany(ip, 120)) return send(res, 429, { error: 'Слишком часто' }, req);
      const L = logins.get(url.searchParams.get('code') || '');
      if (!L || Date.now() - L.created > LOGIN_TTL) return send(res, 200, { status: 'expired' }, req);
      if (L.status !== 'ok') return send(res, 200, { status: L.status }, req);
      logins.delete(url.searchParams.get('code'));
      const u = db.users.find(x => x.id === L.uid);
      return send(res, 200, { status: 'ok', token: L.token, user: meOf(u) }, req);
    }

    const a = auth(req);
    if (!a) return send(res, 401, { error: 'Нужно войти' }, req);

    if (p === '/api/logout' && req.method === 'POST') { delete db.sessions[a.token]; save(); return send(res, 200, { ok: true }, req); }
    if (p === '/api/me') return send(res, 200, meOf(a.user), req);
    // уведомления этого устройства: ключ для подписки, текущие тумблеры, включение и выключение
    if (p === '/api/push' && req.method === 'GET') return send(res, 200, { key: db.settings.vapid.pub }, req);
    if (p === '/api/push' && req.method === 'POST') {
      const b = await body(req), sub = b.sub, list = db.push[a.user.id] = db.push[a.user.id] || [];
      const ep = sub && typeof sub.endpoint === 'string' && /^https:\/\//.test(sub.endpoint) ? sub.endpoint : (process.env.PUSH_ANY && sub && sub.endpoint) || null;
      if (!ep) return send(res, 400, { error: 'Нет подписки устройства' }, req);
      const i = list.findIndex((x) => x.sub.endpoint === ep);
      if (b.state) return send(res, 200, i < 0 ? { msgs: false, marta: false } : { msgs: !!list[i].msgs, marta: !!list[i].marta }, req);
      if (!sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') return send(res, 400, { error: 'Нет ключей подписки' }, req);
      const rec = { sub: { endpoint: ep, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }, msgs: !!b.msgs, marta: !!b.marta, at: Date.now() };
      if (i >= 0) list.splice(i, 1);
      if (rec.msgs || rec.marta) { list.push(rec); if (list.length > 10) list.splice(0, list.length - 10); }
      save();
      return send(res, 200, { msgs: rec.msgs, marta: rec.marta }, req);
    }
    if (MARTA && await MARTA.handle(req, res, p, a)) return;

    // ---- чаты риэлтора ----
    if (p === '/api/chats') {
      const v = db.cver[a.user.id] || 0;
      const qv = url.searchParams.get('v');
      if (qv === String(v)) return send(res, 200, { v, same: true }, req);
      const conn = connFor(a.user);
      // сообщения — только у чатов, которые изменились с версии, что уже есть у этой сессии (иначе на каждое новое сообщение — мегабайты)
      const prev = CSENT.get(a.token), delta = !!(prev && qv != null && String(prev.v) === qv), hs = new Map();
      const chats = chatsFor(a.user.id).map(c => {
        const msgs = c.msgs.slice(-200).map(x => x.f && MARTA ? { ...x, f: undefined, u: MARTA.mediaPath(a.user.id, c.id, x.id, x.k, x.mt) } : x);
        const h = crypto.createHash('sha1').update(JSON.stringify(msgs)).digest('base64').slice(0, 16); hs.set(String(c.id), h);
        return { id: c.id, name: c.name, username: c.username, unread: c.unread || 0, last: c.last || 0, stale: !!c.stale, pk: MARTA ? MARTA.pickInfo(a.user.id, c.id) : null, ava: MARTA ? MARTA.avatarPath(a.user.id, c.id) : null,
          ...(delta && prev.h.get(String(c.id)) === h ? { keep: 1 } : { msgs }) };
      });
      CSENT.delete(a.token); CSENT.set(a.token, { v, h: hs }); if (CSENT.size > 3000) CSENT.delete(CSENT.keys().next().value);
      return send(res, 200, { v, connected: !!conn, can_reply: !!(conn && conn.can_reply), chats }, req);
    }
    // правка и удаление сообщения: edit — только наши (текст или подпись к фото/видео); del — у себя или у обоих
    const em = p.match(/^\/api\/chats\/(-?\d+)\/msg$/);
    if (em && req.method === 'POST') {
      const ch = (db.chats[a.user.id] || {})[em[1]];
      if (!ch) return send(res, 404, { error: 'Чат не найден' }, req);
      const b = await body(req), ids = (Array.isArray(b.ids) ? b.ids : [b.id]).map(Number).filter(Number.isFinite).slice(0, 100);
      const ms = ids.map((i) => ch.msgs.find((x) => x.id === i)).filter(Boolean);
      if (!ms.length) return send(res, 404, { error: 'Сообщение не найдено, обновите чат' }, req);
      const conn = db.connections[ch.conn];
      const tgErr = (e) => /not enough rights|BUSINESS_PEER|can't be deleted|CHAT_ADMIN|forbidden/i.test(e.message)
        ? 'У бота нет права. Telegram → Настройки → Telegram для бизнеса → Чат-боты → разрешите боту ' + (b.act === 'edit' ? 'управлять сообщениями' : 'удалять сообщения')
        : /can't be edited|MESSAGE_EDIT_TIME/i.test(e.message) ? 'Telegram больше не даёт изменить это сообщение (прошло больше 48 часов)'
        : /not modified/i.test(e.message) ? 'Текст не изменился' : 'Telegram не принял: ' + e.message;
      if (b.act === 'edit') {
        const x = ms[0], text = String(b.text || '').trim().slice(0, x.k === 'text' ? 4096 : 1024);
        if (!x.o) return send(res, 400, { error: 'Сообщения клиента изменить нельзя' }, req);
        if (!['text', 'photo', 'video'].includes(x.k)) return send(res, 400, { error: 'Это сообщение изменить нельзя' }, req);
        if (!text && x.k === 'text') return send(res, 400, { error: 'Пустое сообщение' }, req);
        if (!conn || !conn.is_enabled) return send(res, 400, { error: 'Бот отключён от вашего Telegram' }, req);
        try {
          const m = await tg(x.k === 'text' ? 'editMessageText' : 'editMessageCaption', { business_connection_id: ch.conn, chat_id: ch.id, message_id: x.id, ...(x.k === 'text' ? { text } : { caption: text }) });
          if (m && m.message_id) storeMsg(ch, m, true); else x.text = text;
        } catch (e) { return send(res, 400, { error: tgErr(e) }, req); }
        x.e = 1; bump(a.user.id); save();
        return send(res, 200, { msg: x }, req);
      }
      if (b.act === 'del') {
        const got = new Set(ms.map((x) => x.id));
        if (b.all) {
          if (!conn || !conn.is_enabled) return send(res, 400, { error: 'Бот отключён от вашего Telegram' }, req);
          try { await tg('deleteBusinessMessages', { business_connection_id: ch.conn, message_ids: [...got] }); }
          catch (e) { return send(res, 400, { error: tgErr(e) }, req); }
        } else {
          ch.hid = [...(ch.hid || []), ...got].slice(-1000);   // у себя: и при повторном приходе (правка) не вернётся
        }
        ch.msgs = ch.msgs.filter((x) => !got.has(x.id)); bump(a.user.id); save();
        return send(res, 200, { ok: true, ids: [...got] }, req);
      }
      return send(res, 400, { error: 'Неизвестное действие' }, req);
    }
    if (p === '/api/prefs') {
      const P = prefsOf(a.user.id);
      if (req.method === 'POST') {
        const b = await body(req), ids = (v) => Array.isArray(v) ? [...new Set(v.map(String).filter((x) => /^(t-?\d+|wmb)$/.test(x)))].slice(0, 500) : null;
        if (ids(b.pins)) P.pins = ids(b.pins).slice(0, 50);
        if (ids(b.mute)) P.mute = ids(b.mute);
        if (Array.isArray(b.folders)) P.folders = b.folders.slice(0, 20).map((f, i) => ({ id: String(f.id || 'f' + Date.now() + i).slice(0, 24), name: String(f.name || '').trim().slice(0, 24) || 'Папка', chats: ids(f.chats) || [] }));
        save();
      }
      return send(res, 200, { prefs: P }, req);
    }
    // удалить чат у себя (как в Telegram): переписка, подборка, очередь и заметки по клиенту. Напишет клиент — чат появится снова
    const dl = p.match(/^\/api\/chats\/(-?\d+)\/delete$/);
    if (dl && req.method === 'POST') {
      const uid = a.user.id, id = dl[1];
      if (!(db.chats[uid] || {})[id]) return send(res, 404, { error: 'Чат не найден' }, req);
      delete db.chats[uid][id];
      for (const k of ['picks', 'queues', 'clients']) if (db[k] && db[k][uid]) delete db[k][uid][id];
      const P = prefsOf(uid), t = 't' + id; P.pins = P.pins.filter((x) => x !== t); P.mute = P.mute.filter((x) => x !== t); for (const f of P.folders) f.chats = f.chats.filter((x) => x !== t);
      bump(uid); save();
      return send(res, 200, { ok: true }, req);
    }
    const cm = p.match(/^\/api\/chats\/(-?\d+)\/(send|read)$/);
    if (cm && req.method === 'POST') {
      const ch = (db.chats[a.user.id] || {})[cm[1]];
      if (!ch) return send(res, 404, { error: 'Чат не найден' }, req);
      if (cm[2] === 'read') {
        if (ch.unread) {
          ch.unread = 0; bump(a.user.id); save();
          // риелтор открыл чат в Марте: отмечаем сообщения клиента прочитанными и в Telegram (клиент увидит две галочки)
          const li = [...ch.msgs].reverse().find((x) => !x.o);
          if (li && ch.conn) tg('readBusinessMessage', { business_connection_id: ch.conn, chat_id: ch.id, message_id: li.id }).catch((e) => console.error('прочитано в Telegram:', e.message));
        }
        return send(res, 200, { ok: true }, req);
      }
      const b = await body(req), text = String(b.text || '').trim().slice(0, 4096), key = String(b.key || '').slice(0, 40);
      if (!text) return send(res, 400, { error: 'Пустое сообщение' }, req);
      const conn = db.connections[ch.conn];
      if (!conn || !conn.is_enabled) return send(res, 400, { error: 'Бот отключён от вашего Telegram. Подключите его снова в настройках Telegram для бизнеса' }, req);
      if (!conn.can_reply) return send(res, 400, { error: 'У бота нет права отвечать. Включите его: Настройки → Telegram для бизнеса → Чат-боты' }, req);
      let m;
      // ответ на сообщение клиента: в Telegram придёт как ответ с цитатой (если исходное удалено — просто текстом)
      const rid = +b.reply, rp = rid && ch.msgs.some((x) => x.id === rid) ? { reply_parameters: { message_id: rid, allow_sending_without_reply: true } } : {};
      try { m = await tg('sendMessage', { business_connection_id: ch.conn, chat_id: ch.id, text, ...rp }); }
      catch (e) { return send(res, 400, { error: 'Telegram не отправил: ' + e.message }, req); }
      const x = storeMsg(ch, m, true, key); bump(a.user.id); save();
      return send(res, 200, { msg: x }, req);
    }

    // ---- админ ----
    if (a.user.role !== 'admin') return send(res, 403, { error: 'Только для администратора' }, req);

    if (p === '/api/admin/state') {
      return send(res, 200, {
        users: db.users.map(u => ({ ...pubUser(u), telegram: !!connFor(u) })).sort((x, y) => (y.lastLogin || 0) - (x.lastLogin || 0)),
        connections: Object.values(db.connections).sort((x, y) => (y.updated || 0) - (x.updated || 0)).map(c => ({
          ...c, account: db.users.some(u => u.id === c.user_id) })),
        bot: { set: !!db.settings.botToken, username: tgState.bot ? tgState.bot.username : null, error: tgState.error, polling: tgState.polling },
      }, req);
    }
    const um = p.match(/^\/api\/admin\/users\/(\d+)(?:\/(block|unblock|admin|realtor))?$/);
    if (um) {
      const u = db.users.find(x => x.id === +um[1]);
      if (!u) return send(res, 404, { error: 'Нет такого пользователя' }, req);
      if (u.id === a.user.id) return send(res, 400, { error: 'Нельзя менять собственный доступ' }, req);
      if (req.method === 'DELETE') { db.users = db.users.filter(x => x !== u); dropSessions(u.id); save(); return send(res, 200, { ok: true }, req); }
      if (req.method === 'POST') {
        if (um[2] === 'block') { u.blocked = true; dropSessions(u.id); }
        if (um[2] === 'unblock') u.blocked = false;
        if (um[2] === 'admin') u.role = 'admin';
        if (um[2] === 'realtor') u.role = 'realtor';
        save();
        return send(res, 200, { user: pubUser(u) }, req);
      }
    }
    if (p === '/api/admin/bot' && req.method === 'POST') {
      const b = await body(req), token = String(b.token || '').trim();
      if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) return send(res, 400, { error: 'Это не похоже на токен бота из @BotFather' }, req);
      let me;
      try { me = await tg('getMe', {}, token); } catch (e) { return send(res, 400, { error: 'Telegram не принял токен: ' + e.message }, req); }
      db.settings.botToken = token; db.offset = 0; save();
      tgState.bot = me; tgState.error = null;
      tg('deleteWebhook', {}).catch(() => {}).finally(poll);
      return send(res, 200, { bot: me.username }, req);
    }
    return send(res, 404, { error: 'Не найдено' }, req);
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: 'Ошибка сервера' }, req);
  }
});
try { MARTA = require('./marta')({ db, save, DATA_DIR, OPENAI_API, TG_API, tg, send, body, storeMsg, bump, notify }); } catch (e) { console.error('Марта (подбор) не запустилась:', e.message); }
server.listen(PORT, '127.0.0.1', () => { console.log('Марта слушает 127.0.0.1:' + PORT); startBot(); checkAI(); });
