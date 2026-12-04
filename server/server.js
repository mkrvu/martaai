// Марта — сервер: вход риэлторов, админка, приём событий Telegram-бота (режим Secretary / Business).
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

/* ---------- хранилище ---------- */
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
let db = { users: [], sessions: {}, connections: {}, settings: {}, offset: 0 };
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

/* ---------- пароли и сессии ---------- */
function hashPass(pass, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(pass, salt, 64).toString('hex') };
}
function checkPass(u, pass) {
  const h = crypto.scryptSync(pass, u.salt, 64);
  return crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex'));
}
const normLogin = s => String(s || '').trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@/, '').toLowerCase();
const validLogin = s => /^[a-z][a-z0-9_]{3,31}$/.test(s);

// первый админ — из переменной окружения при первом запуске
if (!db.users.some(u => u.role === 'admin') && process.env.ADMIN_PASSWORD) {
  const login = normLogin(process.env.ADMIN_LOGIN || 'admin');
  db.users.push({ login, name: 'Администратор', role: 'admin', ...hashPass(process.env.ADMIN_PASSWORD), created: Date.now() });
  save();
  console.log('Создан администратор:', login);
}

function newSession(login) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = { login, exp: Date.now() + SESSION_DAYS * 864e5 };
  save();
  return token;
}
function auth(req) {
  const m = (req.headers.authorization || '').match(/^Bearer ([a-f0-9]{64})$/);
  if (!m) return null;
  const s = db.sessions[m[1]];
  if (!s || s.exp < Date.now()) { if (s) { delete db.sessions[m[1]]; save(); } return null; }
  const u = db.users.find(x => x.login === s.login);
  return u ? { user: u, token: m[1] } : null;
}

/* ---------- Telegram ---------- */
const tgState = { bot: null, error: null, polling: false };
async function tg(method, body, token = db.settings.botToken) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(65000),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(j.description || 'Telegram error');
  return j.result;
}
function connFor(login) {
  return Object.values(db.connections).find(c => (c.username || '').toLowerCase() === login && c.is_enabled) || null;
}
function onUpdate(u) {
  const bc = u.business_connection;
  if (bc) {
    const usr = bc.user || {};
    db.connections[bc.id] = Object.assign(db.connections[bc.id] || { msgs: 0 }, {
      id: bc.id, user_id: usr.id, username: usr.username || '', name: [usr.first_name, usr.last_name].filter(Boolean).join(' '),
      is_enabled: !!bc.is_enabled, can_reply: !!(bc.rights ? bc.rights.can_reply : bc.can_reply), date: (bc.date || 0) * 1000, updated: Date.now(),
    });
    return save();
  }
  const m = u.business_message || u.edited_business_message;
  if (m && db.connections[m.business_connection_id]) {
    const c = db.connections[m.business_connection_id];
    if (!u.edited_business_message) c.msgs = (c.msgs || 0) + 1;
    c.lastMsg = Date.now();
    return save();
  }
}
async function poll() {
  if (tgState.polling) return;
  tgState.polling = true;
  while (db.settings.botToken) {
    try {
      const ups = await tg('getUpdates', { offset: db.offset || 0, timeout: 50,
        allowed_updates: ['business_connection', 'business_message', 'edited_business_message', 'deleted_business_messages'] });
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
  if (!db.settings.botToken) return;
  try {
    tgState.bot = await tg('getMe');
    await tg('deleteWebhook', {});
    tgState.error = null;
    poll();
  } catch (e) { tgState.error = e.message; }
}

/* ---------- HTTP ---------- */
const fails = new Map(); // защита от перебора паролей
function limited(ip) {
  const f = fails.get(ip);
  return f && f.n >= 8 && Date.now() - f.t < 15 * 60e3;
}
function fail(ip) { const f = fails.get(ip) || { n: 0, t: 0 }; f.n++; f.t = Date.now(); fails.set(ip, f); }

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
const pubUser = u => ({ login: u.login, name: u.name, role: u.role, created: u.created });
const meOf = u => { const c = connFor(u.login); return { ...pubUser(u), telegram: c ? { connected: true, can_reply: c.can_reply, name: c.name, since: c.date } : { connected: false }, bot: tgState.bot ? '@' + tgState.bot.username : null }; };

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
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

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), p = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (!p.startsWith('/api/')) return serveStatic(req, res);
  if (req.method === 'OPTIONS') {
    const o = req.headers.origin;
    res.writeHead(204, o && ORIGINS.includes(o) ? { 'access-control-allow-origin': o, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, DELETE', 'access-control-max-age': '600', vary: 'Origin' } : {});
    return res.end();
  }
  try {
    if (p === '/api/health') return send(res, 200, { ok: true }, req);

    if (p === '/api/login' && req.method === 'POST') {
      if (limited(ip)) return send(res, 429, { error: 'Слишком много попыток. Подождите 15 минут' }, req);
      const b = await body(req), login = normLogin(b.login), u = db.users.find(x => x.login === login);
      if (!u || !b.password || !checkPass(u, String(b.password))) { fail(ip); return send(res, 401, { error: 'Неверный ник или пароль' }, req); }
      fails.delete(ip);
      return send(res, 200, { token: newSession(u.login), user: meOf(u) }, req);
    }

    const a = auth(req);
    if (!a) return send(res, 401, { error: 'Нужно войти' }, req);

    if (p === '/api/logout' && req.method === 'POST') { delete db.sessions[a.token]; save(); return send(res, 200, { ok: true }, req); }
    if (p === '/api/me') return send(res, 200, meOf(a.user), req);
    if (p === '/api/password' && req.method === 'POST') {
      const b = await body(req);
      if (!checkPass(a.user, String(b.old || ''))) return send(res, 400, { error: 'Текущий пароль неверный' }, req);
      if (String(b.password || '').length < 8) return send(res, 400, { error: 'Пароль — минимум 8 символов' }, req);
      Object.assign(a.user, hashPass(String(b.password))); save();
      return send(res, 200, { ok: true }, req);
    }

    // ---- админ ----
    if (a.user.role !== 'admin') return send(res, 403, { error: 'Только для администратора' }, req);

    if (p === '/api/admin/state') {
      return send(res, 200, {
        users: db.users.map(u => ({ ...pubUser(u), telegram: !!connFor(u.login) })),
        connections: Object.values(db.connections).sort((x, y) => (y.updated || 0) - (x.updated || 0)).map(c => ({
          ...c, account: (db.users.find(u => u.login === (c.username || '').toLowerCase()) || {}).login || null })),
        bot: { set: !!db.settings.botToken, username: tgState.bot ? tgState.bot.username : null, error: tgState.error, polling: tgState.polling },
      }, req);
    }
    if (p === '/api/admin/users' && req.method === 'POST') {
      const b = await body(req), login = normLogin(b.login), pass = String(b.password || '');
      if (!validLogin(login)) return send(res, 400, { error: 'Ник Telegram: латиница, цифры и _, от 4 до 32 символов' }, req);
      if (pass.length < 8) return send(res, 400, { error: 'Пароль — минимум 8 символов' }, req);
      let u = db.users.find(x => x.login === login);
      if (u && u.role === 'admin' && u !== a.user) return send(res, 400, { error: 'Этот ник занят администратором' }, req);
      if (u) Object.assign(u, hashPass(pass), b.name ? { name: String(b.name).slice(0, 60) } : {});
      else db.users.push(u = { login, name: String(b.name || '').slice(0, 60) || '@' + login, role: 'realtor', ...hashPass(pass), created: Date.now() });
      for (const t in db.sessions) if (db.sessions[t].login === login && t !== a.token) delete db.sessions[t]; // новый пароль — выйти со старых устройств
      save();
      return send(res, 200, { user: pubUser(u) }, req);
    }
    const dm = p.match(/^\/api\/admin\/users\/([a-z0-9_]+)$/);
    if (dm && req.method === 'DELETE') {
      const u = db.users.find(x => x.login === dm[1]);
      if (!u) return send(res, 404, { error: 'Нет такого пользователя' }, req);
      if (u.role === 'admin') return send(res, 400, { error: 'Администратора удалить нельзя' }, req);
      db.users = db.users.filter(x => x !== u);
      for (const t in db.sessions) if (db.sessions[t].login === u.login) delete db.sessions[t];
      save();
      return send(res, 200, { ok: true }, req);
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
}).listen(PORT, '127.0.0.1', () => { console.log('Марта слушает 127.0.0.1:' + PORT); startBot(); });
