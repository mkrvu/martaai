'use strict';
// Небольшие запросы к OpenAI вне подбора: город из запроса клиента
function createAi({ cfg }) {
  async function json(sys, user, schema, timeout = 20000) {
    if (!cfg.OPENAI_KEY) return { error: 'Не задан ключ OpenAI' };
    try {
      const r = await fetch(cfg.OPENAI_BASE + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.OPENAI_KEY },
        body: JSON.stringify({ model: cfg.OPENAI_MODEL, messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
          response_format: { type: 'json_schema', json_schema: { name: 'out', strict: true, schema } } }), signal: AbortSignal.timeout(timeout) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return { error: (d.error && d.error.message) || 'HTTP ' + r.status };
      return { out: JSON.parse(d.choices[0].message.content) };
    } catch (e) { return { error: e.message }; }
  }
  const CITY_SCHEMA = { type: 'object', additionalProperties: false, required: ['city'], properties: { city: { type: 'string' } } };
  async function cityOf(text) {
    const r = await json('Из запроса на аренду квартиры выпиши город России, в котором ищут жильё, в именительном падеже, полным официальным названием («в Питере» — Санкт-Петербург, «Мск» — Москва, «Казани» — Казань, «Екб» — Екатеринбург, «НН» — Нижний Новгород). Если город не назван — пустая строка. Ничего не выдумывай.',
      text, CITY_SCHEMA);
    return r.out ? String(r.out.city || '').trim() : '';
  }
  return { json, cityOf };
}
module.exports = { createAi };
