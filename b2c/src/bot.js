'use strict';
// Марта — Telegram-бот подбора квартир для арендаторов.
// Путь клиента: условия → запрос → 3 бесплатных варианта → подписка в Telegram Stars → лучшие варианты и новые объявления сразу.
const createMarta = require('../podbor/core');
const { autoRange } = require('../podbor/core');
const { low } = require('./cities');

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const rub = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const dateRu = (ms) => new Date(ms + 3 * 3600e3).toISOString().slice(0, 16).replace('T', ' ').replace(/^(\d{4})-(\d\d)-(\d\d)/, '$3.$2.$1') + ' (МСК)';
const plural = (n, a, b, c) => { const m = n % 100, k = n % 10; return m >= 11 && m <= 14 ? c : k === 1 ? a : k >= 2 && k <= 4 ? b : c; };

function createBot({ db, cfg, tg, ai, ads, cities, geo, makeEngine = createMarta, log = console.log }) {
  const busy = new Set();
  const PLAN = Object.fromEntries(cfg.PLANS.map((p) => [p.id, p]));

  // ---------- Подбор: один экземпляр модуля на город ----------
  const engines = new Map();
  async function engineFor(cityName, flats) {
    const city = await cities.get(cityName, flats);
    if (!city) return null;
    const key = low(cityName), e = engines.get(key);
    if (e && e.city === city) return e.marta;
    const marta = makeEngine({ openaiKey: cfg.OPENAI_KEY, apiBase: cfg.OPENAI_BASE, model: cfg.OPENAI_MODEL, geo, stations: city.stations, city });
    engines.set(key, { city, marta });
    return marta;
  }

  // ---------- Пользователи ----------
  const userOf = (id) => db.get('SELECT * FROM users WHERE id = ?', id);
  function touch(from) {
    db.run(`INSERT INTO users(id, username, first_name, created_at, last_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name, last_at=excluded.last_at`,
      from.id, from.username || '', from.first_name || '', Date.now(), Date.now());
    return userOf(from.id);
  }
  const setU = (id, f) => { const k = Object.keys(f); db.run(`UPDATE users SET ${k.map((x) => x + ' = ?').join(', ')} WHERE id = ?`, ...k.map((x) => f[x]), id); };
  const paid = (u) => u && u.paid_until > Date.now();

  // ---------- Тексты и кнопки ----------
  const INTRO = `Привет! Я Марта, помогаю снять квартиру на долгий срок без комиссии.

<b>Как это работает</b>
1. Вы пишете одним сообщением, что ищете: город, бюджет, сколько комнат или кто будет жить, где хотите жить, есть ли дети и животные.
2. Я смотрю объявления собственников на Авито, ЦИАН, Яндекс Недвижимости и Юле. Объявления агентств и с комиссией отбрасываю.
3. Присылаю подходящие варианты со ссылкой и процентом соответствия вашему запросу.

Первые ${cfg.FREE_COUNT} варианта бесплатно. По подписке присылаю лучшие варианты и новые объявления сразу, как они появляются: хорошие квартиры сдают за пару дней.`;
  const ASK = `Напишите, какую квартиру ищете. Например:
<i>Казань, 2к до 45 000, рядом с метро, семья с ребёнком и котом</i>

Чем подробнее запрос, тем точнее подбор.`;
  const docsRow = () => [cfg.OFFER_URL && { text: 'Оферта', url: cfg.OFFER_URL }, cfg.POLICY_URL && { text: 'Политика', url: cfg.POLICY_URL }, cfg.CONSENT_URL && { text: 'Согласие', url: cfg.CONSENT_URL }].filter(Boolean);
  // Согласие на обработку ПД — отдельным действием (152-ФЗ, с 1 сентября 2025), затем — акцепт оферты
  const pdKb = () => ({ inline_keyboard: [[{ text: 'Даю согласие на обработку персональных данных', callback_data: 'pd' }],
    [cfg.CONSENT_URL && { text: 'Текст согласия', url: cfg.CONSENT_URL }, cfg.POLICY_URL && { text: 'Политика', url: cfg.POLICY_URL }].filter(Boolean)].filter((r) => r.length) });
  const consentKb = () => ({ inline_keyboard: [[{ text: 'Принимаю условия оферты', callback_data: 'consent' }], ...(cfg.OFFER_URL ? [[{ text: 'Оферта', url: cfg.OFFER_URL }]] : [])] });
  function askConsent(u) {
    if (!u.pd_at) return tg.msg(u.id, INTRO + '\n\nЧтобы начать, дайте согласие на обработку персональных данных: без него я не смогу принять ваш запрос.', { reply_markup: pdKb() });
    return tg.msg(u.id, 'Спасибо! Осталось принять условия оферты: стоимость, порядок оплаты и возврата.', { reply_markup: consentKb() });
  }
  const plansKb = () => ({ inline_keyboard: cfg.PLANS.map((p) => [{ text: `${p.title} · ${p.stars} ⭐`, callback_data: 'buy:' + p.id }]) });
  const HELP = `/new — новый запрос (прошлый заменю)
/status — подписка и текущий запрос
/stop — пауза: не присылать новые объявления
/resume — снова присылать
/tariffs — тарифы
/terms — оферта и политика
/support — поддержка
/delete — удалить мои данные`;

  function card(o, it, fresh) {
    const ln = [];
    ln.push(`<b>${it.score}% соответствия</b>${fresh ? ' · новое объявление' : ''}`);
    const area = o.cd && o.cd.totalArea ? `, ${o.cd.totalArea} м²` : '';
    const fl = o.cd && o.cd.floor ? `, этаж ${o.cd.floor}${o.cd.floors ? ' из ' + o.cd.floors : ''}` : '';
    ln.push(`${esc(o.rooms)}${area}${fl} · <b>${rub(o.price)} ₽/мес</b>`);
    if (o.addr) ln.push(esc(o.addr));
    if (o.metro) ln.push('Метро: ' + esc(o.metro));
    const why = it.why || {};
    const lines = ['loc', 'flat', 'comp'].map((k) => why[k]).filter(Boolean).map((t) => '• ' + esc(t.charAt(0).toUpperCase() + t.slice(1)));
    if (lines.length) ln.push('', ...lines);
    return { text: ln.join('\n'), kb: o.url ? { inline_keyboard: [[{ text: `Открыть на ${o.srcName || 'площадке'}`, url: o.url }]] } : undefined };
  }
  async function deliver(uid, flatsById, items, n, fresh = false) {
    const sentSet = new Set(db.all('SELECT n FROM sent WHERE user_id = ?', uid).map((r) => r.n));
    let k = 0;
    for (const it of items) {
      if (k >= n) break;
      const o = flatsById.get(it.id); if (!o || sentSet.has(o.n)) continue;
      const c = card(o, it, fresh);
      const r = await tg.msg(uid, c.text, c.kb ? { reply_markup: c.kb } : {});
      if (!r) break;
      db.run('INSERT OR IGNORE INTO sent(user_id, n, at) VALUES(?,?,?)', uid, o.n, Date.now());
      k++;
    }
    return k;
  }

  // ---------- Подбор по запросу ----------
  async function search(u, text) {
    if (busy.has(u.id)) return tg.msg(u.id, 'Я ещё ищу по прошлому запросу. Подождите минуту.');
    busy.add(u.id);
    try {
      // Город: из запроса, иначе прошлый
      let cityName = await ai.cityOf(text) || u.city;
      if (!cityName) { setU(u.id, { state: 'await_city', pending: text }); return tg.msg(u.id, 'В каком городе ищете квартиру?'); }
      const known = cities.known(cityName);
      if (!known) { setU(u.id, { state: 'await_city', pending: text }); return tg.msg(u.id, `В городе «${esc(cityName)}» сейчас нет объявлений собственников в моей базе. Проверьте название или напишите другой город.`); }
      cityName = known.name;
      // Бюджет и комнатность (или кто будет жить) обязательны
      const rg = autoRange(text);
      if (!rg || !rg.budget || !rg.rooms.length) {
        setU(u.id, { state: 'await_more', pending: text, city: cityName });
        const need = !rg || !rg.budget ? (!rg || !rg.rooms.length ? 'бюджет и сколько комнат нужно (или кто будет жить)' : 'бюджет в месяц') : 'сколько комнат нужно или кто будет жить';
        return tg.msg(u.id, `Чтобы подобрать, допишите ${need}. Например: <i>2к до 45 000</i> или <i>семья из трёх, до 40 тыс</i>.`);
      }
      // Доступ: бесплатный подбор один раз, дальше — подписка
      if (!paid(u) && u.free_used) {
        setU(u.id, { state: 'await_pay', pending: text, city: cityName });
        return tg.msg(u.id, 'Бесплатный подбор уже использован. Оформите подписку: сразу пришлю лучшие варианты по этому запросу, а потом новые объявления, как только появятся.', { reply_markup: plansKb() });
      }
      setU(u.id, { state: '', pending: '', city: cityName });
      const flats = ads.flatsOf(cityName);
      const city = await cities.get(cityName, flats);
      const marta = city && await engineFor(cityName, flats);
      if (!marta) return tg.msg(u.id, 'Не получилось найти город на карте. Попробуйте позже.');
      await tg.msg(u.id, `Ищу квартиры ${esc(city.in)}. Это займёт около минуты.`);
      tg.call('sendChatAction', { chat_id: u.id, action: 'typing' }).catch(() => {});
      const res = await marta.run({ text }, flats);
      if (res.error) return tg.msg(u.id, esc(res.error));
      const items = res.items || [];
      const saved = { range: res.range, places: res.places || [], who: res.who || null, wish: res.wish || null };
      db.run(`INSERT INTO searches(user_id, city, text, saved, top, paused, created_at) VALUES(?,?,?,?,?,0,?) ON CONFLICT(user_id) DO UPDATE SET city=excluded.city, text=excluded.text,
        saved=excluded.saved, top=excluded.top, paused=0, created_at=excluded.created_at`, u.id, cityName, text, JSON.stringify(saved), JSON.stringify(items.map((i) => ({ id: i.id, score: i.score, why: i.why }))), Date.now());
      if (res.aiError && !items.length) log('подбор: ' + res.aiError);
      const isPaid = paid(userOf(u.id));
      if (!items.length) {
        return tg.msg(u.id, isPaid
          ? 'Сейчас подходящих квартир нет. Как только появится подходящее объявление, сразу пришлю. Можно расширить запрос: /new'
          : 'Сейчас подходящих квартир не нашла. Попробуйте расширить запрос: бюджет, район или комнатность. Бесплатный подбор при этом не потрачен.');
      }
      const byId = new Map(flats.map((o) => [o.id, o]));
      const n = await deliver(u.id, byId, items, isPaid ? cfg.NOW_COUNT : cfg.FREE_COUNT);
      if (isPaid) return tg.msg(u.id, 'Это лучшие варианты на сейчас. Новые подходящие объявления пришлю сразу, как появятся.\n\n/new — изменить запрос, /stop — пауза.');
      if (n) setU(u.id, { free_used: 1 });
      const rest = items.length - n;
      return tg.msg(u.id, (rest > 0 ? `Нашла ещё <b>${rest}</b> ${plural(rest, 'подходящую квартиру', 'подходящие квартиры', 'подходящих квартир')}. ` : '')
        + 'По подписке пришлю их и новые объявления сразу после публикации: хорошие квартиры сдают за пару дней.', { reply_markup: plansKb() });
    } catch (e) {
      log('search: ' + (e.stack || e.message));
      return tg.msg(u.id, 'Что-то пошло не так. Попробуйте ещё раз через пару минут.');
    } finally { busy.delete(u.id); }
  }

  // После оплаты: запрос, который ждал оплаты, или лучшие из прошлого подбора
  async function afterPay(u) {
    if (u.state === 'await_pay' && u.pending) return search(u, u.pending);
    const s = db.get('SELECT * FROM searches WHERE user_id = ?', u.id);
    if (!s) return tg.msg(u.id, ASK);
    const top = JSON.parse(s.top || '[]');
    const flats = top.length ? ads.flatsOf(null, top.map((i) => i.id)) : [];
    const n = await deliver(u.id, new Map(flats.map((o) => [o.id, o])), top, cfg.NOW_COUNT);
    return tg.msg(u.id, (n ? 'Это лучшие варианты на сейчас. ' : '') + 'Новые подходящие объявления пришлю сразу, как появятся.\n\n/new — изменить запрос, /stop — пауза.');
  }

  // ---------- Новые объявления → подписчикам ----------
  async function onNew(ns) {
    const rows = ads.flatsOf(null, ns);
    if (!rows.length) return;
    const byCity = new Map();
    for (const o of rows) { const k = low(o.city); if (!byCity.has(k)) byCity.set(k, []); byCity.get(k).push(o); }
    const subs = db.all('SELECT s.* FROM searches s JOIN users u ON u.id = s.user_id WHERE s.paused = 0 AND u.paid_until > ?', Date.now());
    let total = 0;
    for (const s of subs) {
      const list = byCity.get(low(s.city)); if (!list) continue;
      const marta = await engineFor(s.city, []); if (!marta) continue;
      const saved = JSON.parse(s.saved || 'null');
      const hits = list.map((o) => marta.quick(saved, o)).filter((x) => x && x.score >= cfg.ALERT_MIN).sort((a, b) => b.score - a.score);
      if (!hits.length) continue;
      total += await deliver(s.user_id, new Map(list.map((o) => [o.id, o])), hits, 5, true);
    }
    if (total) log(`рассылка: отправлено ${total} новых объявлений`);
  }

  // Подписка закончилась — напомнить один раз
  async function expiries() {
    const old = db.all('SELECT id FROM users WHERE coalesce(last_at, created_at) < ? AND paid_until < ?', Date.now() - 365 * 864e5, Date.now());
    if (old.length) db.tx(() => { for (const { id } of old) { db.run('DELETE FROM sent WHERE user_id = ?', id); db.run('DELETE FROM searches WHERE user_id = ?', id); db.run('DELETE FROM users WHERE id = ?', id); } });
    const list = db.all('SELECT * FROM users WHERE paid_until > 0 AND paid_until < ? AND end_notified = 0', Date.now());
    for (const u of list) {
      setU(u.id, { end_notified: 1 });
      await tg.msg(u.id, 'Подписка закончилась, новые объявления больше не присылаю. Если квартира ещё не найдена, продлите подписку:', { reply_markup: plansKb() });
    }
  }

  // ---------- Оплата Telegram Stars ----------
  async function invoice(uid, planId) {
    const p = PLAN[planId]; if (!p) return;
    return tg.call('sendInvoice', { chat_id: uid, title: `Марта: подписка на ${p.title}`, description: 'Подбор квартир без комиссии: лучшие варианты по вашему запросу и новые объявления сразу после публикации.',
      payload: `sub:${p.id}:${uid}`, currency: 'XTR', prices: [{ label: p.title, amount: p.stars }] }).catch((e) => log('sendInvoice: ' + e.message));
  }
  async function paidOk(m) {
    const sp = m.successful_payment, [, planId] = String(sp.invoice_payload || '').split(':'), p = PLAN[planId];
    const u = userOf(m.from.id);
    if (!p || !u) return;
    const base = Math.max(Date.now(), u.paid_until || 0), until = base + p.days * 864e5;
    db.run('INSERT OR IGNORE INTO payments(charge_id, user_id, plan, stars, days, at) VALUES(?,?,?,?,?,?)', sp.telegram_payment_charge_id, u.id, p.id, sp.total_amount, p.days, Date.now());
    setU(u.id, { paid_until: until, end_notified: 0 });
    db.run('UPDATE searches SET paused = 0 WHERE user_id = ?', u.id);
    await tg.msg(u.id, `Оплата прошла, спасибо! Подписка действует до ${dateRu(until)}.`);
    return afterPay(userOf(u.id));
  }

  // ---------- Админ ----------
  async function admin(m, cmd, args) {
    const uid = m.from.id;
    if (cmd === '/stats') {
      const st = JSON.parse(db.meta('ads_stat') || '{}');
      const r = {
        users: db.get('SELECT count(*) c FROM users').c, consent: db.get('SELECT count(*) c FROM users WHERE consent_at IS NOT NULL').c,
        free: db.get('SELECT count(*) c FROM users WHERE free_used = 1').c, paidNow: db.get('SELECT count(*) c FROM users WHERE paid_until > ?', Date.now()).c,
        pays: db.get('SELECT count(*) c, coalesce(sum(stars),0) s FROM payments WHERE refunded = 0'), listings: db.get('SELECT count(*) c FROM listings WHERE updated > ?', Date.now() - cfg.MAX_AGE_DAYS * 864e5).c,
        cities: db.all('SELECT city, count(*) c FROM listings WHERE updated > ? GROUP BY city_key ORDER BY c DESC LIMIT 8', Date.now() - cfg.MAX_AGE_DAYS * 864e5),
      };
      return tg.msg(uid, `Пользователей: ${r.users}, приняли условия: ${r.consent}, бесплатный подбор: ${r.free}
Подписка сейчас: ${r.paidNow}; оплат: ${r.pays.c} на ${r.pays.s} ⭐
Объявлений актуальных: ${r.listings}
${r.cities.map((c) => esc(c.city) + ' ' + c.c).join(', ')}
ads-api: ${st.at ? dateRu(st.at) : 'ещё не было'}${st.error ? ' — ошибка: ' + esc(st.error) : `, получено ${st.got || 0}, новых ${st.fresh || 0}`}`);
    }
    if (cmd === '/refund') {
      const p = db.get('SELECT * FROM payments WHERE charge_id = ?', args[0] || '');
      if (!p) return tg.msg(uid, 'Платёж не найден. Формат: /refund ID_платежа');
      try {
        await tg.call('refundStarPayment', { user_id: p.user_id, telegram_payment_charge_id: p.charge_id });
        db.run('UPDATE payments SET refunded = 1 WHERE charge_id = ?', p.charge_id);
        const u = userOf(p.user_id);
        if (u) setU(u.id, { paid_until: Math.max(0, (u.paid_until || 0) - p.days * 864e5), end_notified: 1 });
        await tg.msg(p.user_id, `Вернула ${p.stars} ⭐ за подписку. Подписка по этому платежу прекращена.`);
        return tg.msg(uid, 'Возврат сделан.');
      } catch (e) { return tg.msg(uid, 'Не получилось: ' + esc(e.message)); }
    }
    if (cmd === '/grant') {
      const id = +args[0], days = +args[1] || 1, u = userOf(id);
      if (!u) return tg.msg(uid, 'Пользователь не найден. Формат: /grant ID дней');
      const until = Math.max(Date.now(), u.paid_until || 0) + days * 864e5;
      setU(id, { paid_until: until, end_notified: 0 });
      return tg.msg(uid, `Готово: подписка до ${dateRu(until)}.`);
    }
    if (cmd === '/payments') {
      const list = db.all('SELECT * FROM payments ORDER BY at DESC LIMIT 15');
      return tg.msg(uid, list.map((p) => `${dateRu(p.at)} · ${p.user_id} · ${p.plan} · ${p.stars} ⭐${p.refunded ? ' · возврат' : ''}\n<code>${esc(p.charge_id)}</code>`).join('\n\n') || 'Оплат пока нет.');
    }
  }

  // ---------- Обработка сообщений ----------
  async function onMessage(m) {
    if (!m.chat || m.chat.type !== 'private' || !m.from || m.from.is_bot) return;
    const u = touch(m.from);
    if (m.successful_payment) return paidOk(m);
    const text = String(m.text || '').trim();
    if (!text) return tg.msg(u.id, 'Я понимаю только текст. Напишите запрос словами.');
    const [cmd0, ...args] = text.split(/\s+/), cmd = cmd0.startsWith('/') ? cmd0.split('@')[0].toLowerCase() : '';
    if (cmd && cfg.ADMIN_IDS.includes(u.id) && ['/stats', '/refund', '/grant', '/payments'].includes(cmd)) return admin(m, cmd, args);
    if (cmd === '/start' || !u.consent_at || !u.pd_at) {
      if (u.consent_at && u.pd_at) return tg.msg(u.id, 'С возвращением!\n\n' + ASK);
      return askConsent(u);
    }
    if (cmd === '/help') return tg.msg(u.id, HELP);
    if (cmd === '/terms') return tg.msg(u.id, 'Документы сервиса:', docsRow().length ? { reply_markup: { inline_keyboard: [docsRow()] } } : {});
    if (cmd === '/support') return tg.msg(u.id, cfg.SUPPORT ? 'Поддержка: ' + esc(cfg.SUPPORT) : 'Напишите вопрос сюда, мы ответим.');
    if (cmd === '/tariffs' || cmd === '/buy') return tg.msg(u.id, `Подписка: лучшие варианты по запросу сразу и новые объявления, как только появятся.${paid(u) ? `\nСейчас подписка до ${dateRu(u.paid_until)}, новая добавится к ней.` : ''}`, { reply_markup: plansKb() });
    if (cmd === '/new') { setU(u.id, { state: '', pending: '' }); return tg.msg(u.id, ASK); }
    if (cmd === '/stop') { db.run('UPDATE searches SET paused = 1 WHERE user_id = ?', u.id); return tg.msg(u.id, 'Поставила на паузу: новые объявления не присылаю. /resume — снова присылать.'); }
    if (cmd === '/resume') { db.run('UPDATE searches SET paused = 0 WHERE user_id = ?', u.id); return tg.msg(u.id, paid(u) ? 'Снова присылаю новые объявления.' : 'Новые объявления приходят по подписке.', paid(u) ? {} : { reply_markup: plansKb() }); }
    if (cmd === '/status') {
      const s = db.get('SELECT * FROM searches WHERE user_id = ?', u.id);
      const sent = db.get('SELECT count(*) c FROM sent WHERE user_id = ?', u.id).c;
      return tg.msg(u.id, `${paid(u) ? 'Подписка до ' + dateRu(u.paid_until) : 'Подписки нет'}${s ? `\nЗапрос (${esc(s.city)}): <i>${esc(s.text)}</i>${s.paused ? '\nНа паузе' : ''}` : '\nЗапроса пока нет'}\nОтправлено вариантов: ${sent}`);
    }
    if (cmd === '/delete') return tg.msg(u.id, 'Удалить все ваши данные: запросы, отправленные варианты, подписку? Оплаченное время не вернётся автоматически, для возврата напишите в /support.', { reply_markup: { inline_keyboard: [[{ text: 'Да, удалить', callback_data: 'del:yes' }, { text: 'Отмена', callback_data: 'del:no' }]] } });
    if (cmd) return tg.msg(u.id, HELP);
    // Обычный текст: продолжение запроса или новый запрос
    if (u.state === 'await_city' && u.pending) return search(u, `${text}, ${u.pending}`);
    if (u.state === 'await_more' && u.pending) return search(u, `${u.pending}. ${text}`);
    return search(u, text);
  }

  async function onCallback(c) {
    const uid = c.from.id, data = String(c.data || '');
    tg.call('answerCallbackQuery', { callback_query_id: c.id }).catch(() => {});
    const u = touch(c.from);
    if (data === 'pd') {
      if (!u.pd_at) setU(uid, { pd_at: Date.now() });
      const v = userOf(uid);
      return v.consent_at ? tg.msg(uid, 'Спасибо! ' + ASK) : askConsent(v);
    }
    if (data === 'consent') {
      if (!u.pd_at) return askConsent(u);
      if (!u.consent_at) setU(uid, { consent_at: Date.now() });
      return tg.msg(uid, 'Спасибо! ' + ASK);
    }
    if (data.startsWith('buy:')) return invoice(uid, data.slice(4));
    if (data === 'del:yes') {
      db.tx(() => { db.run('DELETE FROM sent WHERE user_id = ?', uid); db.run('DELETE FROM searches WHERE user_id = ?', uid); db.run('DELETE FROM users WHERE id = ?', uid); });
      return tg.msg(uid, 'Ваши данные удалены. Сведения об оплатах храним столько, сколько требует закон. Чтобы начать заново, нажмите /start.');
    }
    if (data === 'del:no') return tg.msg(uid, 'Хорошо, ничего не удаляю.');
  }
  async function onPreCheckout(q) {
    const [kind, planId] = String(q.invoice_payload || '').split(':');
    const ok = kind === 'sub' && PLAN[planId] && q.currency === 'XTR' && q.total_amount === PLAN[planId].stars;
    return tg.call('answerPreCheckoutQuery', ok ? { pre_checkout_query_id: q.id, ok: true } : { pre_checkout_query_id: q.id, ok: false, error_message: 'Тариф изменился, откройте /tariffs ещё раз.' });
  }

  async function onUpdate(up) {
    try {
      if (up.message) return await onMessage(up.message);
      if (up.callback_query) return await onCallback(up.callback_query);
      if (up.pre_checkout_query) return await onPreCheckout(up.pre_checkout_query);
    } catch (e) { log('update: ' + (e.stack || e.message)); }
  }

  // Длинный опрос Telegram (через туннель); обработка параллельно, у каждого пользователя — по очереди
  async function poll() {
    let offset = +db.meta('tg_offset') || 0;
    const chains = new Map();
    for (;;) {
      let ups = [];
      try { ups = await tg.call('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query', 'pre_checkout_query'] }, 45000); }
      catch (e) { log('getUpdates: ' + e.message); await new Promise((ok) => setTimeout(ok, 5000)); continue; }
      for (const up of ups) {
        offset = up.update_id + 1;
        const from = (up.message || up.callback_query || up.pre_checkout_query || {}).from || {};
        const key = from.id || 0, prev = chains.get(key) || Promise.resolve();
        const next = prev.then(() => onUpdate(up));
        chains.set(key, next.finally(() => { if (chains.get(key) === next) chains.delete(key); }));
      }
      if (ups.length) db.setMeta('tg_offset', offset);
    }
  }
  async function setup() {
    await tg.call('setMyCommands', { commands: [
      { command: 'new', description: 'Новый запрос' }, { command: 'status', description: 'Подписка и запрос' }, { command: 'tariffs', description: 'Тарифы' },
      { command: 'stop', description: 'Пауза' }, { command: 'resume', description: 'Снова присылать' }, { command: 'terms', description: 'Оферта и политика' },
      { command: 'support', description: 'Поддержка' }, { command: 'delete', description: 'Удалить мои данные' }] }).catch((e) => log('setMyCommands: ' + e.message));
  }
  return { poll, setup, onNew, expiries, onUpdate, search, card };
}
module.exports = { createBot };
