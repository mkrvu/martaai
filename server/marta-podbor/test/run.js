'use strict';
// Проверка без интернета: ИИ и карта подменены. ИИ возвращает ровно «ориентир» CRM — значит, проверяется расчёт CRM.
// Запуск: node test/run.js
const assert = require('assert');
const core = require('../core');
const stations = require('../stations');
let ok = 0; const t = async (name, fn) => { try { await fn(); ok++; console.log('✓', name); } catch (e) { console.log('✗', name, '\n ', e.message); process.exitCode = 1; } };

// --- подмена OpenAI: ответ выбирается по схеме запроса ---
let PLACES = [], WHO = {}, WISH = {};
global.fetch = async (url, opt) => {
  const b = JSON.parse(opt.body), p = b.response_format.json_schema.schema.properties, user = JSON.parse(b.messages[1].content);
  let out;
  if (p.places) out = { places: PLACES };
  else if (p.people) out = { people: null, kids: false, kids_n: null, pets: false, dog: false, cat: false, pets_what: '', young: false, students: false, age: null, who: '', ...WHO };
  else if (p.need) out = { budget: null, rooms: [], repair: 'any', need: [], area_min: null, other: '', ...WISH };
  else out = { items: user.квартиры.map((k) => ({ id: k.id, score: k.ориентир ?? 70, why: (k.совпадения || []).join('; ') })) };
  return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(out) } }] }) };
};
const geo = { search: async () => ({ features: [] }) };   // карта: ничего не находит (точки квартир заданы)
const P = (x) => ({ name: '', role: 'other', except: [], aliases: [], cat: 'other', district: '', walk: false, query: '', address: '', lat: null, lng: null, ...x });
const M = core({ openaiKey: 'test', geo, stations });

(async () => {
  await t('бюджет из текста', () => {
    assert.strictEqual(core.mBudgetOf('2к до 45к'), 45000);
    assert.strictEqual(core.mBudgetOf('однушка 35 тыс, 25 лет'), 35000);
    assert.strictEqual(core.mBudgetOf('бюджет 40 000 р'), 40000);
    assert.strictEqual(core.mBudgetOf('2к, 3 этаж, 5 минут до метро'), null);
  });
  await t('диапазон цены: 45 000 → 36 900 … 55 350 (−18% / +23%)', () => {
    const r = core.autoRange('2к до 45к'); assert.deepStrictEqual([r.min, r.max], [36900, 55350]);
    assert.deepStrictEqual(core.mRoomSpan(r), ['Евро2к', '2к', 'Евро3к']);
  });
  await t('диапазон: до 15 000 — снизу без ограничения, сверху +50%', () => { const r = core.autoRange('комната 12к'); assert.deepStrictEqual([r.min, r.max], [0, 18000]); });
  await t('комнатность по составу: семья из 3 → 1к и Евро2к, без расширения', () => {
    const r = core.autoRange('семья из 3 человек, бюджет 40 тыс'); assert.deepStrictEqual(r.rooms, ['1к', 'Евро2к']); assert.deepStrictEqual([r.dn, r.up], [0, 0]);
  });

  const A = { id: 1, addr: 'Казань, ул. Чистопольская, 20', rooms: '2к', price: 45000, about: '', cd: { district: 'Ново-Савиновский' }, lat: 55.8199, lng: 49.1047 };   // ~0.5 км от Козьей слободы
  const B = { id: 2, addr: 'Казань, ул. Рихарда Зорге, 100', rooms: '2к', price: 45000, about: '', cd: { district: 'Советский' }, lat: 55.7318, lng: 49.1840 };     // ~1.5 км от Горок
  const C = { id: 3, addr: 'Казань, пос. Салмачи', rooms: '2к', price: 45000, about: '', cd: { district: 'Советский' }, lat: 55.7900, lng: 49.2550 };             // далеко от метро

  await t('предпочтительный район: баллы только квартирам этого района', async () => {
    PLACES = [P({ name: 'Ново-Савиновский район', role: 'district', district: 'Ново-Савиновский' })];
    const r = await M.stage('loc', 'Ново-Савиновский район, 2к до 45к', {}, [A, B, C], [A, B, C]);
    assert.strictEqual(r.crm[1].ориентир, 100); assert.ok(r.crm[2].ориентир <= 20, 'Советский не должен быть «предпочтительным»: ' + r.crm[2].ориентир);
    assert.ok(!r.crm[2].совпадения.join(' ').includes('предпочтительный район'));
  });
  await t('«кроме района» — 0 баллов', async () => {
    PLACES = [P({ name: 'не Советский', role: 'exclude', district: 'Советский' })];
    const r = await M.stage('loc', 'кроме Советского', {}, [A, B], [A, B]); assert.strictEqual(r.crm[2].ориентир, 0);
  });
  await t('у метро: расстояние до ближайшей станции считает код', async () => {
    PLACES = [P({ name: 'у метро', role: 'metro', cat: 'metro' })];
    const r = await M.stage('loc', '2к у метро', {}, [A, B, C], [A, B, C]);
    const km = (id) => +r.crm[id].совпадения.join(' ').match(/([\d.]+) км до метро/)[1];
    assert.ok(km(1) < 0.8, 'A у Козьей слободы: ' + km(1)); assert.ok(km(3) > 3, 'C далеко: ' + km(3));
    assert.ok(r.crm[1].ориентир > r.crm[2].ориентир && r.crm[2].ориентир > r.crm[3].ориентир, JSON.stringify(r.crm));
  });
  await t('конкретное место (станция метро «Горки»): ближе — выше', async () => {
    PLACES = [P({ name: 'метро Горки', role: 'anchor', cat: 'metro', query: 'Горки' })];
    const r = await M.stage('loc', 'рядом с метро Горки', {}, [A, B, C], [A, B, C]);
    assert.strictEqual(r.places[0].found, 'метро Горки'); assert.ok(r.crm[2].ориентир > r.crm[1].ориентир);
  });
  await t('расположение не важно: 85, у метро до 100', async () => {
    PLACES = []; const r = await M.stage('loc', '2к до 45к', {}, [A, C], [A, C]);
    assert.strictEqual(r.crm[1].ориентир, 100); assert.strictEqual(r.crm[3].ориентир, 85);
  });
  await t('состав: 4 человека в 1к (максимум 3) → 20', () => {
    assert.strictEqual(M.compScore({ rooms: '1к', about: '' }, { people: 4 }).score, 20);
    assert.strictEqual(M.compScore({ rooms: '2к', about: '' }, { people: 4 }).score, 100);
  });
  await t('состав: животные запрещены → не выше 10; не сказано → не выше 25; собака при «только кошка» → 60', () => {
    assert.strictEqual(M.compScore({ rooms: '2к', about: 'Без животных' }, { pets: true, cat: true }).score, 10);
    assert.strictEqual(M.compScore({ rooms: '2к', about: 'Хорошая квартира' }, { pets: true, cat: true }).score, 25);
    assert.strictEqual(M.compScore({ rooms: '2к', about: 'Можно с кошкой' }, { pets: true, dog: true }).score, 60);
    assert.strictEqual(M.compScore({ rooms: '2к', about: '', cd: { amen: ['PetsAllowed'] } }, { pets: true, dog: true }).score, 100);
  });
  await t('состав: дети при «без детей» → 40; молодые при «не студентам» → 70', () => {
    assert.strictEqual(M.compScore({ rooms: '2к', about: 'Сдаю без детей' }, { kids: true }).score, 40);
    assert.strictEqual(M.compScore({ rooms: '2к', about: 'Студентам не сдаём' }, { young: true, students: true }).score, 70);
  });
  const wish = (x) => ({ rooms: [], repair: 'any', need: [], areaMin: null, ...x });
  await t('квартира: цена на 10% дороже → 70, на 30% дешевле → 95', () => {
    assert.strictEqual(M.flatScore({ price: 44000, about: '' }, wish(), 40000).score, 70);
    assert.strictEqual(M.flatScore({ price: 28000, about: '' }, wish(), 40000).score, 95);
  });
  await t('квартира: комнатность −20 за шаг вниз, +20/+28 вверх', () => {
    assert.strictEqual(M.flatScore({ rooms: '1к', about: '' }, wish({ rooms: ['2к'] })).score, 40);   // 1к ← Евро2к ← 2к: два шага
    assert.strictEqual(M.flatScore({ rooms: 'Евро3к', about: '' }, wish({ rooms: ['2к'] })).score, 100);
    assert.strictEqual(M.flatScore({ rooms: '3к', about: '' }, wish({ rooms: ['2к'] })).raw, 108);
  });
  await t('квартира: нужные вещи — по характеристикам и описанию, −15 за каждую', () => {
    const w = wish({ need: ['washer', 'fridge', 'conditioner'] });
    assert.strictEqual(M.flatScore({ about: 'есть холодильник и стиральная машина', cd: { amen: ['HasConditioner'] } }, w).score, 80);
    assert.strictEqual(M.flatScore({ about: 'есть холодильник', cd: {} }, w).score, 50);
    assert.strictEqual(M.flatScore({ about: 'без холодильника', cd: { amen: ['HasFridge'] } }, wish({ need: ['fridge'] })).score, 65);
  });
  await t('квартира: ремонт хуже нужного −20; площадь меньше — до −18', () => {
    assert.strictEqual(M.flatScore({ about: 'косметический ремонт' }, wish({ repair: 'euro' })).score, 60);
    assert.strictEqual(M.flatScore({ about: '', cd: { totalArea: 40 } }, wish({ areaMin: 50 })).score, 70);
  });
  await t('весь подбор: диапазон → разделы → итог (среднее, > 50, каждый ≥ 40)', async () => {
    PLACES = [P({ name: 'Ново-Савиновский район', role: 'district', district: 'Ново-Савиновский' })]; WHO = { people: 2 }; WISH = { rooms: ['2к'] };
    const D = { ...A, id: 4, rooms: '4к', price: 45000 }, E = { ...A, id: 5, price: 90000 };
    const r = await M.run({ text: 'Ново-Савиновский район, 2к до 45к, СП' }, [A, B, C, D, E]);
    assert.strictEqual(r.inRange, 3, 'вне диапазона: 4к и 90 000'); assert.deepStrictEqual(r.items.map((x) => x.id), [1]);
    assert.deepStrictEqual(r.items[0].parts, { loc: 100, comp: 100, flat: 80 });
  });
  console.log(`\n${ok} проверок прошло`);
})();
