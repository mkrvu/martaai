'use strict';
// Проверки без интернета: разбор объявлений ads-api, база, город, быстрый балл, весь путь клиента в боте.
// Запуск: node test/run.js
const assert = require('assert');
const { open } = require('../src/db');
const { parse, createAds, cityOf, hasFee } = require('../src/ads');
const { createCities } = require('../src/cities');
const { createBot } = require('../src/bot');
const createMarta = require('../podbor/core');
const { forCity } = require('../podbor/prompts');

let ok = 0;
const t = async (name, fn) => { await fn(); ok++; console.log('✓ ' + name); };
const cfg = { ...require('../src/config'), ADS_USER: 'x', ADS_TOKEN: 'y', OFFER_URL: 'https://example.com/o', POLICY_URL: 'https://example.com/p', CONSENT_URL: 'https://example.com/c', ADMIN_IDS: [999] };

const ad = (o = {}) => ({ id: o.id || '1', source_id: 1, nedvigimost_type_id: 2, person_type_id: 1, cat2_id: 2, city: 'Москва', address: 'Москва, ул. Тверская, 10',
  title: '2-к. квартира', description: o.d || 'Сдам на длительный срок, мебель, техника', price: o.price || 60000, coords: { lat: 55.76, lng: 37.61 },
  time: '2026-12-15 10:00:00', url: 'https://www.avito.ru/x', params: { 2019: '2', 2016: 'На длительный срок', 2515: 54 }, district_only: 'Тверской', ...o.extra });

(async () => {
  await t('разбор объявления: город, комнатность, координаты, район', () => {
    const x = parse(ad());
    assert.equal(x.city, 'Москва'); assert.equal(x.rooms, '2к'); assert.equal(x.price, 60000); assert.equal(x.lat, 55.76); assert.equal(x.district, 'Тверской');
  });
  await t('отсев: агентство, посуточно, комиссия, не аренда', () => {
    assert.equal(parse(ad({ extra: { person_type_id: 2 } })), null);
    assert.equal(parse(ad({ extra: { params: { 2019: '2', 2016: 'Посуточно' } } })), null);
    assert.equal(parse(ad({ d: 'Комиссия 50% агенту' })), null);
    assert.equal(parse(ad({ extra: { nedvigimost_type_id: 1 } })), null);
    assert.ok(parse(ad({ d: 'Без комиссии, от собственника' })));
    assert.equal(hasFee('0', ''), false); assert.equal(hasFee('30000', ''), true);
  });
  await t('город из адреса, если поля city нет', () => {
    assert.equal(cityOf({ address: 'Республика Татарстан, Казань, ул. Баумана, 1' }), 'Казань');
    assert.equal(cityOf({ address: 'Московская область, г. Химки, ул. Ленина, 2' }), 'Химки');
    assert.equal(cityOf({ city: 'Московская область, Москва' }), 'Москва');
    assert.equal(cityOf({ city: 'Ленинградская область, Санкт-Петербург' }), 'Санкт-Петербург');
    assert.equal(cityOf({ city: 'Ханты-Мансийский автономный округ, Сургут' }), 'Сургут');
    assert.equal(cityOf({ city: 'Казань' }), 'Казань');
  });
  await t('промпты для любого города: без меток и казанских районов', () => {
    const m = forCity({ name: 'Москва', in: 'в Москве', districts: ['Тверской'] });
    assert.ok(!/@@/.test(JSON.stringify(m))); assert.ok(!/Авиастроит/.test(m.DEF.loc)); assert.ok(/в Москве/.test(m.PLACES_SYS));
    const k = forCity({ name: 'Казань', in: 'в Казани' }); assert.ok(/Тукая/.test(k.DEF.loc)); assert.equal(k.DISTRICTS.length, 7);
  });
  await t('быстрый балл нового объявления: пороги как в подборе', () => {
    const m = createMarta({ geo: { search: async () => ({ features: [] }) }, city: { name: 'Москва', center: [55.75, 37.62], radius: 45000 } });
    const saved = { range: createMarta.autoRange('2к до 60 000, семейная пара'), places: [], who: { people: 2, kids: false, pets: false, young: false, students: false, age: null }, wish: { budget: 60000, rooms: ['2к'], repair: 'any', need: [], areaMin: null, other: '' } };
    const o = { id: 1, rooms: '2к', price: 58000, lat: 55.76, lng: 37.61, addr: 'Москва, Тверская 10', about: 'мебель', cd: { district: 'Тверской', amen: [] } };
    const r = m.quick(saved, o); assert.ok(r && r.score >= 80, JSON.stringify(r));
    assert.equal(m.quick(saved, { ...o, price: 150000 }), null);   // вне диапазона цены
    assert.equal(m.quick(saved, { ...o, rooms: 'Комната' }), null); // вне комнатности
  });

  // ---------- Весь путь клиента: заглушки Telegram, OpenAI и подбора ----------
  const db = open(':memory:');
  const sentMsgs = [], calls = [];
  const tg = { msg: async (chat, text, extra) => { sentMsgs.push({ chat, text, extra }); return { ok: true }; }, call: async (m, b) => { calls.push({ m, b }); return true; } };
  const ai = { cityOf: async (text) => (/москв/i.test(text) ? 'Москва' : '') };
  const geo = { search: async () => ({ features: [{ geometry: { coordinates: [37.62, 55.75] }, properties: { name: 'Москва', osm_value: 'city' } }] }) };
  let bot;
  const ads = createAds({ db, cfg, log: () => {}, onNew: (ns) => bot.onNew(ns) });
  // объявления в базу напрямую (как после сбора)
  const ins = (i, price, added = Date.now()) => db.run(`INSERT INTO listings(ext_id, src, url, city, city_key, title, price, addr, metro, district, lat, lng, rooms, area, about, created, updated, actual, added)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, 'e' + i, 'av', 'https://www.avito.ru/' + i, 'Москва', 'москва', 't', price, 'Москва, Тверская ' + i, 'Тверская', 'Тверской', 55.76, 37.61, '2к', 50, 'мебель', Date.now(), Date.now(), 1, added);
  for (let i = 1; i <= 8; i++) ins(i, 55000 + i * 500);
  const cities = createCities({ db, cfg, geo, log: () => {} });
  // подбор: без OpenAI — ориентиры кода, как в quick()
  const makeEngine = (o) => { const m = createMarta(o); return { ...m, run: async (req, flats) => {
    const range = createMarta.autoRange(req.text); const saved = { range, places: [], who: null, wish: { budget: range.budget, rooms: range.rooms, repair: 'any', need: [], areaMin: null, other: '' } };
    const items = flats.map((f) => m.quick(saved, f)).filter(Boolean).sort((a, b) => b.score - a.score);
    return { range, items, places: [], who: null, wish: saved.wish };
  } }; };
  bot = createBot({ db, cfg, tg, ai, ads, cities, geo, makeEngine, log: (x) => console.log('  лог: ' + x) });
  const U = 111, from = { id: U, first_name: 'Аня' };
  const say = (text) => bot.onUpdate({ update_id: 1, message: { chat: { id: U, type: 'private' }, from, text } });
  const last = () => sentMsgs[sentMsgs.length - 1].text;

  await t('бот: старт и согласие', async () => {
    await say('/start'); assert.ok(/Даю согласие на обработку/.test(JSON.stringify(sentMsgs.at(-1).extra)));
    await say('Москва 2к до 60000'); assert.ok(/дайте согласие/.test(last()));   // без согласия не ищем
    await bot.onUpdate({ update_id: 2, callback_query: { id: 'c0', from, data: 'consent' } }); assert.ok(/дайте согласие/.test(last()));   // оферта без согласия на ПД не принимается
    await bot.onUpdate({ update_id: 2, callback_query: { id: 'c1', from, data: 'pd' } }); assert.ok(/принять условия оферты/.test(last()));
    await bot.onUpdate({ update_id: 2, callback_query: { id: 'c', from, data: 'consent' } }); assert.ok(/какую квартиру ищете/.test(last()));
  });
  await t('бот: нет бюджета — переспрашивает, потом ищет', async () => {
    sentMsgs.length = 0;
    await say('Москва, двушка у метро'); assert.ok(/допишите бюджет/.test(last()), last());
    await say('до 60 тысяч');
    const cards = sentMsgs.filter((m) => /соответствия/.test(m.text));
    assert.equal(cards.length, 3); assert.ok(/Нашла ещё <b>5<\/b>/.test(last()), last());
    assert.ok(/buy:d7/.test(JSON.stringify(sentMsgs.at(-1).extra)));
  });
  await t('бот: второй бесплатный подбор не даёт', async () => {
    await say('Москва 2к до 60000'); assert.ok(/Бесплатный подбор уже использован/.test(last()));
  });
  await t('бот: оплата Stars → подписка и остальные варианты', async () => {
    calls.length = 0; sentMsgs.length = 0;
    await bot.onUpdate({ update_id: 3, callback_query: { id: 'c2', from, data: 'buy:d7' } });
    const inv = calls.find((c) => c.m === 'sendInvoice'); assert.equal(inv.b.currency, 'XTR'); assert.equal(inv.b.prices[0].amount, cfg.PLANS[1].stars);
    await bot.onUpdate({ update_id: 4, pre_checkout_query: { id: 'p', from, currency: 'XTR', total_amount: cfg.PLANS[1].stars, invoice_payload: inv.b.payload } });
    assert.ok(calls.find((c) => c.m === 'answerPreCheckoutQuery' && c.b.ok === true));
    await bot.onUpdate({ update_id: 5, message: { chat: { id: U, type: 'private' }, from, successful_payment: { currency: 'XTR', total_amount: cfg.PLANS[1].stars, invoice_payload: inv.b.payload, telegram_payment_charge_id: 'ch1' } } });
    assert.ok(/Подписка действует до/.test(sentMsgs[0].text));
    assert.equal(sentMsgs.filter((m) => /соответствия/.test(m.text)).length, 5);   // остальные 5 из 8, без повторов
    assert.ok(db.get('SELECT paid_until FROM users WHERE id=?', U).paid_until > Date.now() + 6 * 864e5);
  });
  await t('бот: новое объявление приходит подписчику, неподходящее — нет', async () => {
    sentMsgs.length = 0;
    ins(100, 59000); ins(101, 300000);
    const ns = db.all("SELECT n FROM listings WHERE ext_id IN ('e100','e101')").map((r) => r.n);
    await bot.onNew(ns);
    const cards = sentMsgs.filter((m) => /новое объявление/.test(m.text));
    assert.equal(cards.length, 1); assert.ok(/59 000/.test(cards[0].text));
  });
  await t('бот: пауза останавливает рассылку', async () => {
    await say('/stop'); sentMsgs.length = 0; ins(102, 58000);
    await bot.onNew([db.get("SELECT n FROM listings WHERE ext_id='e102'").n]); assert.equal(sentMsgs.length, 0);
    await say('/resume');
  });
  await t('бот: возврат Stars админом', async () => {
    calls.length = 0;
    await bot.onUpdate({ update_id: 6, message: { chat: { id: 999, type: 'private' }, from: { id: 999 }, text: '/refund ch1' } });
    assert.ok(calls.find((c) => c.m === 'refundStarPayment' && c.b.telegram_payment_charge_id === 'ch1'));
    assert.ok(db.get('SELECT paid_until FROM users WHERE id=?', U).paid_until < Date.now() + 864e5);
  });
  await t('бот: окончание подписки — одно напоминание', async () => {
    db.run('UPDATE users SET paid_until = ?, end_notified = 0 WHERE id = ?', Date.now() - 1000, U); sentMsgs.length = 0;
    await bot.expiries(); await bot.expiries();
    assert.equal(sentMsgs.filter((m) => /Подписка закончилась/.test(m.text)).length, 1);
  });
  await t('бот: /delete удаляет данные', async () => {
    await bot.onUpdate({ update_id: 7, callback_query: { id: 'd', from, data: 'del:yes' } });
    assert.equal(db.get('SELECT count(*) c FROM users WHERE id=?', U).c, 0); assert.equal(db.get('SELECT count(*) c FROM sent WHERE user_id=?', U).c, 0);
  });
  console.log(`\n${ok} проверок прошло`);
})().catch((e) => { console.error('✗', e); process.exit(1); });
