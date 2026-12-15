'use strict';
// База — SQLite в одном файле (встроенный node:sqlite, Node.js 22.13+). Хранится на сервере в РФ (Timeweb).
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    CREATE TABLE IF NOT EXISTS listings (
      n INTEGER PRIMARY KEY AUTOINCREMENT,
      ext_id TEXT UNIQUE NOT NULL, src TEXT, url TEXT, city TEXT, city_key TEXT, title TEXT, price INTEGER, addr TEXT, metro TEXT, district TEXT,
      lat REAL, lng REAL, rooms TEXT, area REAL, floor INTEGER, floors INTEGER, deposit TEXT, about TEXT,
      created INTEGER, updated INTEGER, actual INTEGER, added INTEGER
    );
    CREATE INDEX IF NOT EXISTS listings_city ON listings(city_key, updated);
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, username TEXT, first_name TEXT, consent_at INTEGER, free_used INTEGER DEFAULT 0,
      paid_until INTEGER DEFAULT 0, end_notified INTEGER DEFAULT 0, state TEXT DEFAULT '', pending TEXT DEFAULT '',
      city TEXT DEFAULT '', created_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS searches (
      user_id INTEGER PRIMARY KEY, city TEXT, text TEXT, saved TEXT, top TEXT, paused INTEGER DEFAULT 0, created_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS searches_city ON searches(city);
    CREATE TABLE IF NOT EXISTS sent (user_id INTEGER, n INTEGER, at INTEGER, PRIMARY KEY (user_id, n));
    CREATE TABLE IF NOT EXISTS payments (charge_id TEXT PRIMARY KEY, user_id INTEGER, plan TEXT, stars INTEGER, days INTEGER, at INTEGER, refunded INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS cities (name TEXT PRIMARY KEY, lat REAL, lng REAL, radius INTEGER, stations TEXT, updated INTEGER);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, val TEXT);
  `);
  // новые колонки для баз, созданных раньше
  for (const [t, c] of [['users', 'pd_at INTEGER'], ['users', 'last_at INTEGER']]) { try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c}`); } catch (e) { /* уже есть */ } }
  const q = (sql) => db.prepare(sql);
  return {
    db,
    all: (sql, ...a) => q(sql).all(...a),
    get: (sql, ...a) => q(sql).get(...a),
    run: (sql, ...a) => q(sql).run(...a),
    meta: (k) => { const r = q('SELECT val FROM meta WHERE key=?').get(k); return r ? r.val : null; },
    setMeta: (k, v) => q('INSERT INTO meta(key, val) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET val=excluded.val').run(k, String(v)),
    // если SQLite сам откатил транзакцию (ошибка диска и т. п.), ROLLBACK не нужен — пробрасываем исходную ошибку
    tx(fn) { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { if (db.isTransaction) { try { db.exec('ROLLBACK'); } catch (e2) { /* уже откатилась */ } } throw e; } },
  };
}
module.exports = { open };
