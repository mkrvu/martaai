'use strict';
// Все настройки — из переменных окружения (файл .env рядом с main.js, см. .env.example)
const fs = require('fs');
const path = require('path');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const E = process.env;
// Документы опубликованы в Telegraph; старые ссылки на GitHub из первой установки заменяем на них
const doc = (v, d) => (!v || /github\.com\/mkrvu\/martaai\//.test(v) ? d : v);
const int = (v, d) => (Number.isFinite(+v) && v !== '' && v != null ? +v : d);

module.exports = {
  // Telegram: через туннель на ho.ge — адрес туннеля вместо api.telegram.org
  BOT_TOKEN: E.BOT_TOKEN || '',
  TG_API: (E.TG_API || 'https://api.telegram.org').replace(/\/+$/, ''),
  ADMIN_IDS: String(E.ADMIN_IDS || '').split(/[,\s]+/).filter(Boolean).map(Number),
  SUPPORT: E.SUPPORT || 'adresaan@mail.ru',                      // контакт поддержки: @username или email

  // OpenAI: через туннель на ho.ge
  OPENAI_KEY: E.OPENAI_KEY || '',
  OPENAI_BASE: (E.OPENAI_BASE || 'https://api.openai.com/v1').replace(/\/+$/, ''),
  OPENAI_MODEL: E.OPENAI_MODEL || 'gpt-5.4-mini',

  // ads-api.ru: отдельный доступ Марты (не CRM агентства)
  ADS_API: (E.ADS_API || 'https://ads-api.ru/main').replace(/\/+$/, ''),
  ADS_USER: E.ADS_USER || '',
  ADS_TOKEN: E.ADS_TOKEN || '',
  ADS_SYNC_MIN: int(E.ADS_SYNC_MIN, 3),          // как часто забирать новые объявления, минут
  ADS_BACKFILL_DAYS: int(E.ADS_BACKFILL_DAYS, 14), // первый запуск: объявления за столько дней

  // Карта: Photon / Nominatim (переменные GEO_API, GEO_TUNNEL, NOM_API читает podbor/geo.js), Overpass — станции метро
  OVERPASS_API: E.OVERPASS_API || 'https://overpass-api.de/api/interpreter',

  DB_PATH: E.DB_PATH || path.join(__dirname, '..', 'data', 'marta.db'),

  // Документы (ссылки на опубликованные оферту, политику и согласие)
  OFFER_URL: doc(E.OFFER_URL, 'https://telegra.ph/Publichnaya-oferta-na-okazanie-uslug-servisa-Marta-12-15'),
  POLICY_URL: doc(E.POLICY_URL, 'https://telegra.ph/Politika-obrabotki-personalnyh-dannyh-servisa-Marta-12-15'),
  CONSENT_URL: doc(E.CONSENT_URL, 'https://telegra.ph/Soglasie-na-obrabotku-personalnyh-dannyh-12-15-29'),

  // Тарифы в Telegram Stars
  PLANS: [
    { id: 'd3', days: 3, stars: int(E.STARS_3, 100), title: '3 дня', rub: 199 },
    { id: 'd7', days: 7, stars: int(E.STARS_7, 150), title: '7 дней', rub: 299 },
    { id: 'd14', days: 14, stars: int(E.STARS_14, 250), title: '14 дней', rub: 499 },
  ],
  FREE_COUNT: int(E.FREE_COUNT, 3),              // бесплатных вариантов
  NOW_COUNT: int(E.NOW_COUNT, 10),               // сколько вариантов сразу после оплаты / нового запроса
  ALERT_MIN: int(E.ALERT_MIN, 60),               // порог процента для новых объявлений
  MAX_AGE_DAYS: int(E.MAX_AGE_DAYS, 30),         // объявления старше (без обновлений) не показываем
};
