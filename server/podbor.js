'use strict';
// Подбор квартир — эталонный код из CRM «Адреса» (папка marta-podbor/, core.js подключён как есть, без правок).
// Здесь только переходник: квартиры Марты → формат core.js, результат core.js → формат, который ждёт marta.js.
//  - учёт токенов и ход подбора: core.js ходит в ИИ обычным fetch — считаем ответы /chat/completions внутри своего подбора;
//  - исключения ЖК/районов (в core.js их нет): квартиры убираются из диапазона до подбора (exclude — из match.js).
const { AsyncLocalStorage } = require('async_hooks');
const core = require('./marta-podbor/core');
const { DEF } = require('./marta-podbor/prompts');
const GEO = require('./marta-podbor/geo');
const STATIONS = require('./marta-podbor/stations');

const M_NEED = 'Укажите в запросе бюджет и комнатность (или кто будет жить) — без них подбор не запускается';
const NO_KEY = 'Не задан ключ OpenAI (админка Марты → Марта)';
const NO_FLATS = 'Подходящих по цене и комнатности квартир в базе нет';

// токены и число запросов к ИИ — только для запросов своего подбора (несколько подборов идут одновременно)
const ALS = new AsyncLocalStorage();
const fetch0 = globalThis.fetch;
globalThis.fetch = async function (url, opts) {
  const r = await fetch0(url, opts), use = ALS.getStore();
  if (use && /\/chat\/completions$/.test(String(url))) {
    r.clone().json().then((d) => { const u = (d && d.usage) || {}; use.calls++; use.prompt_tokens += u.prompt_tokens || 0; use.completion_tokens += u.completion_tokens || 0; use.tick && use.tick(); if (use.onUsage) use.onUsage(u); }).catch(() => {});
  }
  return r;
};

module.exports = function podbor({ getSettings, getPool, getStations, onUsage, exclude }) {
  let inst = null, instKey = '';
  const marta = () => {
    const s = getSettings(), st = ((getStations && getStations()) || []).filter((x) => x && x.name && Number.isFinite(+x.lat) && Number.isFinite(+x.lng)).map((x) => ({ name: x.name, lat: +x.lat, lng: +x.lng }));
    const prompts = Object.fromEntries(['loc', 'comp', 'flat'].filter((k) => s.prompts && s.prompts[k]).map((k) => [k, s.prompts[k]]));
    const key = JSON.stringify([s.openaiKey, s.openaiBase, s.model, prompts, st.length]);
    if (!inst || key !== instKey) { instKey = key; inst = core({ openaiKey: s.openaiKey, apiBase: String(s.openaiBase || '').replace(/\/+$/, '') + '/v1', model: s.model, geo: GEO, stations: st.length ? st : STATIONS, prompts }); }
    return inst;
  };
  const toFlat = (o) => ({ ...o, date: o.updated || o.created || null });
  const rangeOf = (text, budget) => core.autoRange(String(text || '').replace(/\s+/g, ' ').trim().slice(0, 3000), budget);

  async function run(text, { budget, onProgress, pool, note } = {}) {
    const t0 = Date.now(), req = String(text || '').trim();
    if (!req) return { ok: false, error: M_NEED };
    // бюджет и комнаты — из требований клиента; комментарии риелтора идут в текст для ИИ (как «Запрос» + «О клиенте» в CRM)
    const rg = rangeOf(req, budget);
    if (!(rg && rg.budget && rg.rooms.length)) return { ok: false, error: M_NEED };
    if (!String(getSettings().openaiKey || '').trim()) return { ok: false, error: NO_KEY };
    const flats = (pool || getPool() || []).filter((o) => o && o.id != null).map(toFlat);
    // ход подбора: core.js не сообщает этапы — считаем по ответам ИИ (их обычно 5–9 за подбор)
    let f = 0; const prog = (x) => { if (x > f) { f = x; if (onProgress) onProgress(Math.min(0.97, f)); } };
    const use = { calls: 0, prompt_tokens: 0, completion_tokens: 0, onUsage, tick: () => prog(0.1 + 0.85 * (1 - Math.exp(-use.calls / 4))) };
    prog(0.04);
    // исключения («не предлагать ЖК …», «кроме … района») — до подбора убираем такие квартиры из диапазона
    let exc = null;
    if (exclude) {
      const ids = flats.filter((o) => core.mInRange(o, rg)).map((o) => o.id);
      const ex = ids.length ? await exclude(note ? req + '\n' + note : req, ids, flats) : null;
      if (ex && ex.ids && ex.ids.length) { const drop = new Set(ex.ids); for (let i = flats.length - 1; i >= 0; i--) if (drop.has(flats[i].id)) flats.splice(i, 1); }
      if (ex && ex.places && ex.places.length) exc = { places: ex.places, n: (ex.ids || []).length };
      prog(0.08);
    }
    const res = await ALS.run(use, () => marta().run({ text: note ? req + '\n' + note : req, budget: rg.budget }, flats));
    if (res.error) return { ok: false, error: res.error };
    if (!res.inRange) return { ok: false, error: NO_FLATS };
    // итог — ровно как в core.js (среднее > 50, каждый раздел ≥ 40, не больше 50 лучших)
    const items = (res.items || []).map((i) => ({ id: i.id, score: i.score, parts: i.parts, whys: i.why || {} }));
    const evaluated = (((res.stages || {}).loc || {}).items || []).length;
    const ROLES = new Set(['anchor', 'metro', 'center', 'complex', 'district', 'exclude', 'other']);   // виды мест core.js
    const places = (res.places || []).filter((p) => ROLES.has(p.role)).map((p) => ({ ...p, ok: p.role === 'other' || p.role === 'district' || p.role === 'exclude' || p.role === 'center' || p.role === 'metro' || !!p.ll, label: p.label || (p.area ? p.name : p.found) || p.name }));
    // исключения — в строку мест подборки («кроме ЖК …»)
    if (exc) for (const lb of exc.places) if (!places.some((p) => p.role === 'exclude' && (p.label === lb || (p.district && lb === p.district + ' район')))) places.push({ name: lb, label: lb, role: 'exclude', ok: true });
    return {
      ok: true, range: { ...res.range, span: core.mRoomSpan(res.range) }, inRange: res.inRange, evaluated, excluded: exc,
      items, places, placesErr: res.placesErr || '', noLoc: !!res.noLoc, who: res.who || null, wish: res.wish || null,
      aiError: res.aiError || null, notFound: places.filter((p) => !p.ok).map((p) => p.name),
      ms: Date.now() - t0, ai: { calls: use.calls, prompt_tokens: use.prompt_tokens, completion_tokens: use.completion_tokens },
    };
  }

  return { DEF_PROMPTS: { ...DEF }, rangeOf, run, geoStatus: () => GEO.status() };
};
