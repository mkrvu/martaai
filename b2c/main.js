'use strict';
// Марта — запуск: база, сбор объявлений ads-api, Telegram-бот, рассылка новых объявлений подписчикам.
const cfg = require('./src/config');
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);

if (!cfg.BOT_TOKEN) { console.error('Не задан BOT_TOKEN (см. .env.example)'); process.exit(1); }
if (!cfg.OPENAI_KEY) log('Внимание: не задан OPENAI_KEY — подбор работать не будет');
if (!cfg.ADS_USER || !cfg.ADS_TOKEN) log('Внимание: не заданы ADS_USER / ADS_TOKEN — объявления не собираются');

const db = require('./src/db').open(cfg.DB_PATH);
const geo = require('./podbor/geo');
const tg = require('./src/tg').createTg({ cfg, log });
const ai = require('./src/ai').createAi({ cfg });
const cities = require('./src/cities').createCities({ db, cfg, geo, log });
let bot;
const ads = require('./src/ads').createAds({ db, cfg, log, onNew: (ns) => bot.onNew(ns) });
bot = require('./src/bot').createBot({ db, cfg, tg, ai, ads, cities, geo, log });

(async () => {
  const me = await tg.call('getMe').catch((e) => { console.error('Нет связи с Telegram (' + cfg.TG_API + '): ' + e.message); process.exit(1); });
  log(`Марта запущена: @${me.username}`);
  await bot.setup();
  ads.sync();
  setInterval(() => ads.sync(), cfg.ADS_SYNC_MIN * 60e3);
  setInterval(() => bot.expiries().catch((e) => log('expiries: ' + e.message)), 10 * 60e3);
  bot.poll();
})();
process.on('unhandledRejection', (e) => log('unhandledRejection: ' + (e && e.stack || e)));
