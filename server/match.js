// Марта — ИИ подбор квартир. Перенесён из CRM агентства «Адреса» (mkrvu/adresa_crm):
//   app/src/matchstage.js — разбор мест, ориентиры, промпты, вызов ИИ по разделам;
//   app/src/geo.js        — очередь запросов к Photon;
//   app/src/knowledge.js  — «Карта знаний агентства» (дописывается к каждому системному промпту);
//   app/public/app.js     — «Диапазон» (mAutoRng), общий запуск (mStageAll) и итог (mCombine).
// Логика и тексты — дословно; убрана только привязка к Express/Postgres/пользователям CRM.
// Подбор: Диапазон (без ИИ) → Расположение (по всем квартирам диапазона, свежие первыми) → Состав и Квартира
// (параллельно, по квартирам, которые вернуло Расположение) → итог: среднее трёх разделов.
// Без внешних зависимостей: Node.js 22, глобальный fetch.
'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

// ---------- Photon (поиск по OpenStreetMap) — очередь запросов, как app/src/geo.js в CRM ----------
// Общий сервер photon.komoot.io режет тех, кто шлёт много запросов. Очереди:
//  - fg  — сразу, без очереди;
//  - mid — ИИ подбор (запустил человек): по одному, с паузой GAP_MID;
//  - bg  — фоновые задачи: по одному, не чаще GAP_BG, а если Photon начал отказывать (429/403/5xx/таймаут) —
//          фон молчит PAUSE_MS, чтобы не продлевать блокировку.
const GEO_DEF = 'https://photon.komoot.io/api/';
const GEO_UA = { 'User-Agent': 'marta/1.0', Accept: 'application/json' };
const GAP_MID = 250, GAP_BG = 1500, PAUSE_MS = 15 * 60 * 1000;
function makeGeo(apiOf) {
  const st = { ok: 0, fail: 0, lastErr: '', lastErrAt: null, pausedUntil: 0, lastOkAt: null };
  const chain = { mid: Promise.resolve(), bg: Promise.resolve() };
  const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const base = () => String(apiOf() || GEO_DEF).trim().replace(/\/api\/?$/, '/').replace(/([^/])$/, '$1/');
  async function raw(path, params, timeout) {
    let r;
    try { r = await fetch(base() + path + '?' + new URLSearchParams(params), { headers: GEO_UA, signal: AbortSignal.timeout(timeout) }); }
    catch (e) { throw Object.assign(new Error(e.name === 'TimeoutError' ? 'таймаут' : 'нет связи'), { soft: true }); }
    if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { soft: r.status === 429 || r.status === 403 || r.status >= 500 });
    try { return await r.json(); } catch (e) { throw Object.assign(new Error('не JSON'), { soft: true }); }
  }
  function note(e) {
    st.fail++; st.lastErr = e.message; st.lastErrAt = new Date().toISOString();
    if (e.soft && Date.now() > st.pausedUntil) { st.pausedUntil = Date.now() + PAUSE_MS; console.error('Photon отказывает (' + e.message + ') — фоновые запросы на паузе 15 минут'); }
  }
  async function call(path, params, { prio = 'bg', timeout = 8000 } = {}) {
    const run = async () => {
      if (prio === 'bg' && Date.now() < st.pausedUntil) throw Object.assign(new Error('пауза'), { paused: true });
      try { const d = await raw(path, params, timeout); st.ok++; st.lastOkAt = new Date().toISOString(); return d; }
      catch (e) { note(e); throw e; }
    };
    if (prio === 'fg') return run();
    const gap = prio === 'mid' ? GAP_MID : GAP_BG;
    const p = chain[prio].then(run);
    chain[prio] = p.catch(() => {}).then(() => wait(gap));
    return p;
  }
  return {
    // Поиск: params как у Photon (q, limit, lat, lon, layer, osm_tag); ответ — GeoJSON
    search: (params, opts) => call('api', params, opts),
    reverse: (params, opts) => call('reverse', params, opts),
    status: () => ({ ...st, paused: Date.now() < st.pausedUntil }),
  };
}

// ---------- Понятная причина сетевой ошибки вместо «fetch failed» (app/src/neterr.js) ----------
const NET_WHY = {
  CERT_HAS_EXPIRED: 'у сервера-посредника истёк сертификат HTTPS',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'у сервера-посредника неправильный сертификат HTTPS',
  ERR_TLS_CERT_ALTNAME_INVALID: 'сертификат сервера-посредника выдан на другой адрес',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'сертификат сервера-посредника не проверяется',
  ECONNREFUSED: 'сервер-посредник не принимает соединения (программа на нём не запущена)',
  ECONNRESET: 'сервер-посредник оборвал соединение',
  ENOTFOUND: 'адрес сервера-посредника не найден (DNS)',
  EAI_AGAIN: 'не удалось узнать адрес сервера-посредника (DNS)',
  ETIMEDOUT: 'сервер-посредник не отвечает (таймаут)',
  UND_ERR_CONNECT_TIMEOUT: 'сервер-посредник не отвечает (таймаут соединения)',
  EHOSTUNREACH: 'сервер-посредник недоступен по сети',
};
function netErr(e) {
  if (e && e.name === 'TimeoutError') return 'нет ответа дольше минуты';
  const c = e && e.cause, code = c && (c.code || (c.cause && c.cause.code));
  if (code) return (NET_WHY[code] || 'сетевая ошибка') + ' [' + code + ']';
  return (e && e.message) || 'ошибка сети';
}

// ---------- Карта знаний агентства (app/src/knowledge.js) ----------
// Карта обучения агентства «Адреса» (её дают новым риелторам) — сжато, для Марты: ИИ подбора и ИИ-менеджера в чатах.
// Койко-место не добавляем: агентство им не занимается. Внутренние договорённости риелторов о делёжке комиссии
// и оценки «только для своих» сюда не входят — Марта общается и с клиентами.

const KNOWLEDGE = `БАЗОВЫЕ ЗНАНИЯ О НЕДВИЖИМОСТИ КАЗАНИ (карта обучения агентства «Адреса»)

РАЙОНЫ (7): Советский (Св), Приволжский (Пр), Кировский (Кр), Вахитовский (Вх), Авиастроительный (Ав), Ново-Савиновский (Нс), Московский (Мс). Самый большой спрос и больше всего квартир под сдачу — в центральной части города.
- Советский — первый по населению, больше всего ЖК и квартир в аренду. Большая часть далеко от метро, главный транспорт — автобусы. ТЦ: МЕГА, Южный, Горки Парк, Франт. Плюсы: инфраструктура (ТЦ, ЖК, магазины, школы), хорошая развязка. Считается удобным, хорошим и красивым районом.
- Приволжский — граничит с Советским и Вахитовским. Мало ЖК, в основном эконом. ТЦ KazanMall (самый большой в Казани), возле него несколько хороших ЖК выше эконома. Выбирают за KazanMall, низкие цены дальней части и станции метро. Менее благоприятный, чем Советский (кроме части у KazanMall); большинство ЖК далеко от метро, но есть красивые квартиры по низким ценам.
- Вахитовский — центр Казани. Дорогие квартиры, хорошие ЖК, премиальные кварталы. 3 станции метро, хорошая развязка, такси дёшево и быстро. Лучшие школы и вузы, достопримечательности. ТЦ: Республика, Кольцо. Улица Баумана — прогулочная. Благополучный, удобный, самый красивый район.
- Ново-Савиновский («Квартала») — разбит на кварталы, большой спрос при любом бюджете, спрос часто больше предложения. Аквапарк Ривьера, ТЦ Парк Хаус, ТЦ XL, много премиальных красивых ЖК. Благополучный, хорошая развязка до центра, для многих «второй центр». Минус для некоторых — густонаселённость («муравейник»).
- Кировский — две части. 1-я: премиальные дорогие ЖК, почти без своей инфраструктуры, но рядом Московский и недалеко Ново-Савиновский, хорошая развязка до центра. 2-я, дальняя: ЖК Салават Купере и склад Wildberries в посёлке Новая Тура — «за городом», 2к и 3к там по цене 1к в Ново-Савиновском, живут в основном работники Wildberries.
- Московский — между Кировским и Ново-Савиновским. ТЦ Тандем. Метро: Козья слобода, Яшьлек, Северный вокзал. Почти нет полноценных ЖК, в основном старый фонд. Спокойный, низкие цены, 3 станции метро; интересен студентам (цены, метро, близость к Кварталам).
- Авиастроительный — пара хороших ЖК, в основном старый фонд. Самый бюджетный район (не считая окраин). Выбирают из-за цен или близости школ и садиков.

ДОМА СТАРОГО ФОНДА:
- Сталинки (1930–1950, кирпич, 3–5 этажей): большие дворы и площади, высокие потолки, большие окна, хорошая звуко- и теплоизоляция; коммунальные выше из-за износа, ремонт дороже, без заведений в цоколе.
- Хрущёвки (1950–1980, кирпич или панель, обычно 4–5 этажей): удобные дворы, низкие цены, мало соседей; неудобная планировка (маленькие и проходные комнаты), никогда нет лифта, плохая звуко- и теплоизоляция. Поэтому дёшево.
- Брежневки (1960–1990, кирпич или панель, 5–16 этажей): удобная планировка, тёплые квартиры (если не угловые), хорошая звукоизоляция; цены выше, в панельных — изоляция хуже.

ВИДЫ ЖИЛЬЯ (от маленьких и дешёвых): комната, гостинка (малосемейка), студия, апартаменты, 1к, евро2к, 2к, евро3к, 3к и т. д., таунхаус, дом.
- Комната — собственник сдаёт квартиру покомнатно: своя комната, кухня и санузел общие с другими жильцами.
- Гостинка (малосемейка) — малометражная студия 15–25 м²; иногда большую квартиру делят перегородками на несколько гостинок. Санузел свой или общий на 2–4 гостинки. Маленький кухонный гарнитур и спальное место.
- Студия — уже полноценная квартира: одно жилое пространство, где и кухня, и спальное место; больше гостинки и всегда со своим санузлом.
- 1к — кухня и одна отдельная комната. Евро2к — одна комната и кухня, где кроме гарнитура есть место для дивана и телевизора (кухня-гостиная). 2к — кухня и две отдельные комнаты. Евро3к, 3к, евро4к — по тому же принципу. Кухня, балкон и санузел комнатами не считаются.
- Апартаменты — про тип дома: квартира в административном здании или бывшая гостиница, которую теперь сдают надолго. Там нельзя прописаться и провести свой интернет.
- Таунхаус — дом из нескольких квартир (обычно 3–5), часто двухуровневых или большого метража.

СОКРАЩЕНИЯ РИЕЛТОРОВ:
- О клиентах: Кл — клиент; СП — семейная пара; МП — молодая пара (не женаты); Бд — без детей; Бж — без животных; ИТР — инженеры.
- Об объектах: Соб — собственник; Гост — гостинка; к/2к — комната в двухкомнатной квартире; 1к, 2к, Евро2к и т. д. — комнатность; Простая — квартира с простым ремонтом; Дрова — плохой или деревянный (старый) ремонт; Хрущ — хрущёвка; Упак — квартира упакована основной техникой и мебелью, готова к заезду; Ключи — ключи у риелтора, показ можно организовать быстро; Пуля / Пушка / Бомба — квартира с хорошим ремонтом или хорошим соотношением цены и качества; До мая — сдаётся до мая, потом жильцам придётся съехать.
- О цене: 50ку — 50 тысяч в месяц плюс коммунальные услуги; 50сч — 50 тысяч плюс счётчики (свет, вода); 50вв — «всё включено», только 50 тысяч, коммунальные платит собственник.
- Акт 10.07 — заселиться можно с 10.07 (смотреть и бронировать иногда можно раньше).`;

const KZN = [55.7963, 49.1088];
const MAX_CAND = 60, BATCH = 30;   // сколько квартир смотрит ИИ за один раз (самые близкие / самые свежие)

const STAGES = { loc: 'Расположение', comp: 'Состав', flat: 'Квартира' };
// Каждый раздел — до 100 баллов; итог в процентах — сумма четырёх разделов из 400 (диапазон пройден — 100)
const DEF = {
  loc: `Ты помощник риелтора агентства «Адреса» в Казани (долгосрочная аренда). Ты оцениваешь ТОЛЬКО расположение квартиры для клиента, от 0 до 100 баллов. Цену, комнатность, ремонт и всё остальное не учитывай.

Запрос о расположении бывает четырёх видов, и в одном запросе их может быть несколько:
1. Привязка — квартира нужна возле чего-то конкретного: ТЦ (Мега, KazanMall), школа ребёнка, работа, вуз, станция метро, улица. Привязок может быть несколько — оценивай по ближайшей. «У метро» без названия — привязка к любой станции. «Ближе к центру» — привязка к центру: центр — площадь Тукая, но подходят и места, откуда быстро добраться до центра: Суконная слобода, Аметьево, Горки, Козья слобода, Яшьлек. Это не обязательно пешая доступность. Чем дальше от привязки — тем меньше баллов.
2. Предпочтительные ЖК — клиент назвал ЖК. В первую очередь подходят квартиры в этих ЖК, затем дома рядом с ними (в том числе обычные дома возле ЖК), потом все остальные. Квартира в предпочтительном ЖК подходит сама по себе — не оценивай её по удалённости от привязки.
3. Предпочтительные районы — клиент назвал районы. Квартира в таком районе просто подходит по району. Другие районы клиент тоже рассматривает, но ниже.
4. Без определённых критериев — расположение не важно («где угодно, кроме Авиастроительного», «есть машина»). Квартиры у метро — чуть выше. Район, который клиент исключил, — 0.

Сила видов: привязка сильнее ЖК, ЖК сильнее района. Если в запросе все три вида: квартира прямо у привязки — 100 (дальше — меньше), в предпочтительном ЖК — 80, в предпочтительном районе — 50. Если вид в запросе один — совпадение по нему даёт максимум 100 (только ЖК «Солнечный город» → квартира в нём — 100). Квартира, которая подходит под несколько видов, получает лучший из баллов. Квартира, которая не подходит ни под один вид, — 10–20.

Районы и сокращения: СВ, Азина, Горки — Советский; ПР — Приволжский; ВХ — Вахитовский; НС, Новосав, Квартал — Ново-Савиновский; АВ, Авик, Авиастрой — Авиастроительный; МС — Московский; КР — Кировский.

Данные: в «расположение» клиента — какие виды есть в запросе и до скольких баллов каждый; у квартиры — район, ближайшее метро, «совпадения» (расстояния до мест клиента, посчитанные CRM по карте) и «ориентир» — балл, посчитанный CRM по этим правилам. Бери ориентир за основу. Меняй его, только если по адресу или описанию видно то, чего не видно на карте: ЖК клиента указан в адресе, район квартиры не тот, «ориентир» пустой (нет точки на карте — оцени по адресу и району). То, что место клиента не упомянуто в описании квартиры, ничего не значит.`,
  comp: `Ты помощник риелтора агентства «Адреса» в Казани (долгосрочная аренда). Ты оцениваешь ТОЛЬКО состав: насколько вероятно, что собственник рассмотрит этих жильцов, от 0 до 100 баллов. Цену, расположение, ремонт и технику не учитывай.

Правила (от 100, штрафы перемножаются):
1. Количество проживающих (взрослые и дети вместе) — больше, чем подходит квартире: −80% (×0,2). Сколько человек максимум:
   Комната, Гостинка — 1; Студия — 2; 1к, Евро2к — 3; 2к, Евро3к — 4; 3к — 5; 4к, Евро4к — 6; 5к и больше, Дом, Таунхаус, Коттедж — без ограничений.
2. Дети: если у клиента дети, а в описании или характеристиках квартиры сказано «без детей» (или по-другому, что с детьми не сдают) — −60% (×0,4). Если о детях ничего не сказано — с детьми можно, не снижай.
3. Животные: по умолчанию с животными НЕЛЬЗЯ. Если у клиента животное, а в описании или характеристиках нет явного разрешения («можно с животными», «рассмотрим с собачкой», «с котиком можно» и т. п.) — −60% (×0,4), и при этом не больше 25 баллов; если животные прямо запрещены («без животных», «животных не рассматриваем») — не больше 10 баллов. Если разрешено — не снижай. Кошки и собаки: к собакам собственники относятся хуже. У клиента собака, а в квартире «можно с животными» или разрешена собака — не снижай; разрешена только кошка («можно с кошкой») — −40% (×0,6): раз согласны на кошку, договориться на собаку шанс есть. У клиента кошка — подходит и разрешение на животных, и на кошку, и на собаку.
ВАЖНО: если у клиента нет животных — пункт про животных в квартире не учитывай совсем («без животных» в описании не снижает баллы). Если у клиента нет детей — пункт про детей не учитывай совсем («без детей» не снижает баллы). И в комментарии о них не пиши вообще: нет детей — ни слова про детей, нет животных — ни слова про животных.

Сокращения в запросах: сп — семейная пара; мп — молодая пара; бд — без детей (у клиента нет детей); бж — без животных (у клиента нет животных).
Составы клиентов: одиночка (1 человек); семейная пара (в браке, 2); молодая пара, «парень с девушкой» (встречаются, часто студенты, 2); друзья (например, 3 парня, 2 девушки); с детьми; с животными. Несколько составов бывают вместе: «2 девушки и кот» — 2 человека и животное.

Данные: в «состав» клиента — сколько человек, дети, животные (CRM разобрала запрос); у квартиры — комнатность, характеристики, описание, «совпадения» и «ориентир» — балл, посчитанный CRM по этим правилам. Бери ориентир за основу. Меняй его, только если по описанию видно то, чего CRM не поняла: разрешение или запрет животных и детей сказано другими словами, комнатность в описании другая. 4. Возраст: молодые — до 25 лет (если возраст указан у клиента), молодая пара, «парень с девушкой», студенты. Если собственник пишет «не молодым», «не студентам», «без студентов», «старше 30» и т. п., а клиент под это попадает — −30% (×0,7). Семейная пара без указания возраста — не молодые.
Другие ограничения собственника («только девушкам», «только семье», «славянам») — тоже учитывай, если они противоречат составу клиента.`,
  flat: `Ты помощник риелтора агентства «Адреса» в Казани (долгосрочная аренда). Ты оцениваешь ТОЛЬКО саму квартиру для клиента, без расположения, от 0 до 100 баллов: цену, комнатность, ремонт и характеристики против запроса клиента.
Квартира, которая точно совпадает с запросом (цена = бюджет, та комнатность, нужный ремонт, всё нужное есть), — 80 баллов. Дешевле бюджета или больше по комнатности — выше, до 100. Несовпадения — ниже 80.

Четыре показателя и их примерная ценность (не баллы, а насколько каждый важнее): цена 35, комнатность 28, ремонт 23, характеристики 18. Несовпадение по более ценному показателю должно влиять на баллы сильнее.
1. Цена: −1 балл за каждый 1% дороже бюджета (бюджет 35 000, квартира 37 000 — дороже на 5,7% — −5; бюджет 140 000, квартира 180 000 — на 28% — −28). И наоборот: +1 за каждый 1% дешевле бюджета, но не больше +15.
2. Комнатность: на этапе «Диапазон» уже оставлены квартиры от −1 до +1 по линейке (Комната, Гостинка, Студия, 1к, Евро2к, 2к, Евро3к, 3к, Евро4к, 4к, 5к…; клиент просил 2к — рассматриваем Евро2к, 2к, Евро3к). На шаг меньше запроса — около −20; на шаг больше — около +20 (больше двух шагов вверх — не больше +28).
3. Ремонт: виды — без ремонта, косметический, евро, дизайнерский. «Хороший», «светлый», «современный», «не бабушкин» ремонт — значит евро или дизайнерский; «с ремонтом» — хотя бы косметический. Ремонт хуже, чем хочет клиент, — около −20. Клиент ничего не сказал о ремонте — не учитывай.
4. Характеристики: площадь, мебель, техника. Чего клиент хочет («с кондиционером», «посудомойка», «от 50 м²», «обязательно ванна, а не душ») — ищи в характеристиках и описании. Нет — снимай (около −15 за пункт, всего не больше −45; площадь меньше нужной — до −18). Клиент не просил — не учитывай.

Данные: в «пожелания» клиента — бюджет, комнатность, ремонт, характеристики (CRM разобрала запрос); у квартиры — цена, комнатность, ремонт, площадь, что есть, описание, «совпадения» и «ориентир» — балл, посчитанный CRM по этим правилам. Бери ориентир за основу. Меняй его, только если по описанию видно то, чего CRM не поняла: ремонт или техника названы другими словами, в описании сказано «без мебели», цена с коммунальными включена и т. п.`,
};

const NO_KEY = 'Не задан ключ OpenAI (админка Марты → Марта)';
const M_NEED = 'Укажите в запросе бюджет и комнатность (или кто будет жить) — без них подбор не запускается';
const NO_FLATS = 'Подходящих по цене и комнатности квартир в базе нет';
const OPENAI_DEF = 'https://api.openai.com';

// getSettings() → { openaiKey, openaiBase (без /v1), model, prompts: { loc, comp, flat }, geoApi }
// getPool() → квартиры; getStations() → [{ name, lat, lng }]; onUsage({ model, prompt_tokens, completion_tokens })
module.exports = function createMatcher({ getSettings, getPool, getStations, onUsage } = {}) {
  const settings = () => (getSettings && getSettings()) || {};
  const GEO = makeGeo(() => settings().geoApi);   // Photon — через общую очередь
  const ALS = new AsyncLocalStorage();   // расход ИИ одного подбора (run)
  // Промпты разделов: свой из настроек Марты; пустой — по умолчанию
  const promptOf = (st) => { const p = (settings().prompts || {})[st]; return (typeof p === 'string' && p.trim()) || DEF[st]; };

  const short = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
  // Пояснение для риелтора — без методики: убираем «→ 80», «−20», «+12», «−60%»
  const noPts = (t) => String(t || '').replace(/\s*→\s*-?\d+/g, '').replace(/\s+[−-]\d+%?(?=[;,.)]|\s|$)/g, '').replace(/\s+\+\d+%?(?=[;,.)]|\s|$)/g, '').replace(/\s+;/g, ';').trim();
  const low = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');
  const dist = (a, b) => Math.hypot((a[0] - b[0]) * 111000, (a[1] - b[1]) * 111000 * Math.cos(a[0] * Math.PI / 180));

  async function ai(sys, user, schema, timeout = 60000) {
    const cfg = settings();
    const key = String(cfg.openaiKey || '').trim();
    if (!key) return { error: NO_KEY };
    const base = String(cfg.openaiBase || OPENAI_DEF).trim().replace(/\/+$/, '').replace(/\/v1$/, '');
    const body = { model: cfg.model || 'gpt-5.4-mini', messages: [{ role: 'system', content: sys + '\n\n' + KNOWLEDGE }, { role: 'user', content: JSON.stringify(user) }],
      response_format: { type: 'json_schema', json_schema: { name: 'out', strict: true, schema } } };
    const use = ALS.getStore();
    if (use) use.calls++;
    try {
      const r = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return { error: (d.error && d.error.message) || 'HTTP ' + r.status };
      if (d.usage) {
        const u = { model: body.model, prompt_tokens: d.usage.prompt_tokens | 0, completion_tokens: d.usage.completion_tokens | 0 };
        if (use) { use.prompt_tokens += u.prompt_tokens; use.completion_tokens += u.completion_tokens; }
        if (onUsage) try { onUsage(u); } catch (e) { console.error('match onUsage:', e.message); }
      }
      return { out: JSON.parse(d.choices[0].message.content) };
    } catch (e) { return { error: netErr(e) }; }
  }


  // ---------- Места из запроса → точки на карте ----------
  // ИИ раскладывает расположение из запроса по видам: привязки (конкретные места, любое метро, центр), предпочтительные ЖК,
  // предпочтительные районы, «кроме района». Точки ищем в OpenStreetMap (Photon) рядом с примерными координатами ИИ
  const DISTRICTS = ['Вахитовский', 'Приволжский', 'Ново-Савиновский', 'Московский', 'Кировский', 'Советский', 'Авиастроительный'];
  const PLACES_SYS = `Из запроса клиента на аренду квартиры в Казани выпиши всё, что касается расположения, и для каждого укажи вид (role):
- anchor — привязка: конкретное место, рядом с которым нужна квартира: ТЦ (Мега, KazanMall, Парк Хаус…), школа, садик, вуз, работа, больница, конкретная станция метро, улица, конкретный дом, парк. Привязок может быть несколько. Названия улиц пиши правильно (клиент может написать на слух: «Бакерманче» — улица Баки Урманче).
- metro — «у метро», «рядом с метро», «по линии метро» без названия станции: подходит любая станция. Если клиент исключает станции («по линии метро, кроме Северного вокзала, Дубравной») — перечисли их в except (как названы станции), иначе except — пустой список.
- center — «в центре», «ближе к центру», «недалеко от центра».
- complex — предпочтительный ЖК (жилой комплекс), который назвал клиент: «ЖК Солнечный город», «в Светлой долине».
- district — предпочтительный район города. В district впиши официальное название из списка: ${DISTRICTS.join(', ')}.
- nocomplex — ЖК (жилой комплекс), который клиент НЕ рассматривает или который не надо предлагать: «не предлагать ЖК Арт-Сити», «кроме Светлой долины», «не нравится ЖК Мой ритм». В aliases — написания названия кириллицей и латиницей, без слова «ЖК».
- exclude — район, который клиент НЕ рассматривает («кроме Авиастроительного», «только не Авиастрой»). В district — официальное название.
- other — то, чего нет на карте («тихий двор», «зелёный район»).
Сокращения районов (так пишут риелторы и клиенты): СВ, Сов, Азина, Горки — Советский; ПР, Прив — Приволжский; ВХ, Вахит, центр города — Вахитовский; НС, Новосав, Квартал, Ново-Сав — Ново-Савиновский; АВ, Авик, Авиастрой — Авиастроительный; МС, Моск — Московский; КР, Кир — Кировский.
Для каждого: name — как написал клиент; role; cat — что это за объект: house (конкретный дом: «Баки Урманче 4», «Чистопольская 20» — каждый дом отдельной привязкой; в address — улица и номер дома), street (улица целиком), mall (ТЦ, ТРЦ, торговый комплекс), complex (ЖК), school, kindergarten, university, hospital, park, metro (станция метро), work (работа, офис, завод), other; address — адрес места в Казани (улица и дом), только если ты его точно знаешь, иначе пустая строка («ТЦ Южный» — «проспект Победы, 91», «МЕГА» — «проспект Победы, 141»); aliases — другие написания названия для ЖК и мест: латиницей и кириллицей, слитно и раздельно (для «ЖК Кловерхаус» — «Clover House», «Кловер Хаус», «Кловерхаус»; для «ArtCity» — «Art City», «Арт Сити»), без слова «ЖК»; если других нет — пустой список; для ЖК в address — адрес одного из домов ЖК (улица и номер), если точно знаешь; district — официальное название района для district и exclude, иначе пустая строка; walk — true, если клиент хочет пешком/«в шаговой доступности»/«прямо рядом», иначе false; query — название места без слов «ТЦ», «ЖК» и без города, как оно подписано на карте (например «KazanMall», «Мега», «Южный», «Казанский федеральный университет», «Солнечный город»). «ТЦ Родина» и «ЖК Родина» — разные места: тип указывай в cat, для district/exclude/metro/center/other — пустая строка; lat, lng — примерные координаты, если уверен, иначе null.
Любое название, которое может быть местом, — даже одно слово без пояснений («Atlantis», «Ривьера», «Гранд») — выписывай: если не знаешь, что это, — role anchor, cat other, в aliases — написания латиницей и кириллицей. Пустой список — только если в запросе точно ничего нет о расположении. Ничего не выдумывай.`;
  const PLACES_SCHEMA = { type: 'object', additionalProperties: false, required: ['places'], properties: { places: { type: 'array', items: { type: 'object', additionalProperties: false,
    required: ['name', 'role', 'except', 'aliases', 'cat', 'district', 'walk', 'query', 'address', 'lat', 'lng'], properties: { name: { type: 'string' }, role: { type: 'string', enum: ['anchor', 'metro', 'center', 'nocomplex', 'complex', 'district', 'exclude', 'other'] },
      aliases: { type: 'array', items: { type: 'string' } }, except: { type: 'array', items: { type: 'string' } }, cat: { type: 'string', enum: ['house', 'mall', 'complex', 'school', 'kindergarten', 'university', 'hospital', 'park', 'street', 'metro', 'work', 'other'] }, address: { type: 'string' },
      district: { type: 'string' }, walk: { type: 'boolean' }, query: { type: 'string' }, lat: { type: ['number', 'null'] }, lng: { type: ['number', 'null'] } } } } } };
  const geoMemo = new Map();
  async function photon(text, near, limit = 8) {
    const k = text + '|' + (near || []).join(',') + '|' + limit;
    if (geoMemo.has(k)) return geoMemo.get(k);
    let out = [];
    try {
      const d = await GEO.search({ q: text, limit: String(limit), lat: String((near || KZN)[0]), lon: String((near || KZN)[1]) }, { prio: 'mid', timeout: 7000 });
      out = ((d && d.features) || []).map((f) => { const p = f.properties || {}, [x, y] = (f.geometry && f.geometry.coordinates) || [];
        return { ll: [y, x], name: p.name || '', addr: [p.street, p.housenumber].filter(Boolean).join(', '), city: p.city || p.county || '', key: p.osm_key || '', val: p.osm_value || '', house: !!p.housenumber, hn: p.housenumber || '', street: p.street || '', ext: p.extent || null }; })
        .filter((f) => f.ll[0] != null && dist(f.ll, KZN) < 40000);   // Казань и пригороды
    } catch (e) { return []; }   // сбой поиска не запоминаем
    if (geoMemo.size > 500) geoMemo.clear();
    geoMemo.set(k, out);
    return out;
  }
  const normD = (x) => low(x).replace(/[^а-я]/g, '').replace(/(район|рн)$/, '');
  const canonD = (x) => DISTRICTS.find((d) => normD(d) === normD(x)) || '';
  // Какие объекты карты подходят под тип места (OpenStreetMap: ключ и значение)
  const CAT_OSM = {
    mall: (f) => /^(mall|department_store|retail|commercial|supermarket|marketplace)$/.test(f.val),
    complex: (f) => (f.key === 'place' && /neighbourhood|quarter|suburb/.test(f.val)) || /^(residential|apartments)$/.test(f.val),
    school: (f) => f.val === 'school', kindergarten: (f) => f.val === 'kindergarten', university: (f) => /^(university|college)$/.test(f.val),
    hospital: (f) => /^(hospital|clinic|doctors)$/.test(f.val), park: (f) => f.key === 'leisure' || /park|garden|forest/.test(f.val),
    street: (f) => f.key === 'highway' && !/bus_stop|platform/.test(f.val), metro: (f) => /station|subway/.test(f.val),
    work: () => false, other: () => false, house: (f) => f.house,
  };
  // Главное слово названия: без «ТЦ», «ЖК», кавычек
  const coreName = (n) => low(n).replace(/[«»"'()]/g, ' ').replace(/(^|\s)(тц|трц|трк|тк|жк|ск|бц|торговый центр|торгово-развлекательный центр|жилой комплекс|казань|г\.)(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
  const words = (n) => low(n).replace(/[^а-яa-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  function rankPlace(f, core, cat, near, addrLL) {
    const nm = coreName(f.name), cw = words(core), nw = words(f.name);
    let sc = 0;
    if (!core || !f.name) sc += 0;
    else if (nm === core) sc += 4;
    else if (cw.length && cw.every((w) => nw.includes(w))) sc += 2.5;     // все слова названия есть целиком: «Мега» в «Торговый комплекс Мега»
    else if (nm.includes(core)) sc += 0.5;                               // только кусок слова: «Мега» в «Мегафон»
    else sc -= 2;
    if (CAT_OSM[cat] && CAT_OSM[cat](f)) sc += 3;
    if (/bus_stop|platform|car_wash|garages|allotments/.test(f.val)) sc -= 2;
    if (f.key === 'place' && cat !== 'complex' && cat !== 'other') sc -= 1;
    if (addrLL) sc += dist(f.ll, addrLL) < 400 ? 3 : dist(f.ll, addrLL) < 1200 ? 1 : -1;
    else if (near && dist(f.ll, near) < 3000) sc += 0.5;
    return sc;
  }
  // Улица: «улица», «проспект» и т. п. убираем — остаются слова названия
  const streetCore = (n) => words(low(n).replace(/(^|\s)(улица|ул|проспект|пр-т|пр|просп|переулок|пер|бульвар|б-р|шоссе|тракт|набережная|наб|проезд|площадь|пл|тупик|казань|г)\.?(?=\s|$)/g, ' ').replace(/\d+/g, ' '));
  const sameStreet = (a, core) => { const w = streetCore(a); return core.length && core.every((x) => w.includes(x)); };
  // Части улицы на карте (каждая — отрезок со своими границами). Точка Photon лежит на улице, поэтому из двух диагоналей
  // границ берём ту, что проходит ближе к ней: ломаная «угол — точка — угол» повторяет улицу
  async function streetLine(name) {
    const core = streetCore(name); if (!core.length) return null;
    const segs = [];
    for (const t of [...new Set([name, core.join(' ') + ' улица'])]) for (const f of await photon(t, null, 40)) {
      if (f.key !== 'highway' || /bus_stop|platform/.test(f.val) || !/казань/i.test(f.city) || !sameStreet(f.name, core) || streetCore(f.name).length !== core.length) continue;
      if (!f.ext) { segs.push([f.ll]); continue; }
      const [x1, y1, x2, y2] = f.ext, d1 = [[y1, x1], [y2, x2]], d2 = [[y2, x1], [y1, x2]];
      const off = (d) => segDist(f.ll, d[0], d[1]);
      const d = off(d1) <= off(d2) ? d1 : d2;
      segs.push([d[0], f.ll, d[1]]);
    }
    const uniq = new Map(segs.map((x) => [x.map((p) => p.map((v) => v.toFixed(5)).join(',')).join(';'), x]));
    return uniq.size ? { core, segs: [...uniq.values()] } : null;
  }
  // расстояние от точки до отрезка, м
  function segDist(p, a, b) {
    const k = 111000, c = Math.cos(p[0] * Math.PI / 180), P = [(p[1] - a[1]) * k * c, (p[0] - a[0]) * k], B = [(b[1] - a[1]) * k * c, (b[0] - a[0]) * k];
    const L = B[0] * B[0] + B[1] * B[1], t = L ? Math.max(0, Math.min(1, (P[0] * B[0] + P[1] * B[1]) / L)) : 0;
    return Math.hypot(P[0] - t * B[0], P[1] - t * B[1]);
  }
  const lineDist = (p, segs) => Math.min(...segs.map((sg) => sg.length === 1 ? dist(p, sg[0]) : Math.min(...sg.slice(1).map((q2, i) => segDist(p, sg[i], q2)))));
  // Номер дома: «4» подходит к «4», «4к2», «4 к3», «4А» не подходит
  const houseNo = (h) => low(h).replace(/\s+/g, '').match(/^\d+[а-я]?/);
  const sameHouse = (h, want) => { const a = low(h).replace(/\s+/g, ''), w = low(want).replace(/\s+/g, ''); return a === w || (a.startsWith(w) && /^(к|корп|с|стр|\/)/.test(a.slice(w.length))); };
  // Дом в адресе квартиры: «ул. Баки Урманче, д. 4 к2» → улица и номер
  function addrHouse(addr) {
    const parts = String(addr || '').split(',').map((x) => x.trim()).filter((x) => x && !/^(россия|республика|казань|г\.?\s*казань|татарстан)/i.test(x));
    for (let i = 0; i < parts.length; i++) { const m = parts[i].match(/^(?:д\.?|дом)?\s*(\d+\s*[а-яА-Я]?(?:\s*(?:к|корп|с|стр)\.?\s*\d+)?)$/); if (m && i > 0) return { street: parts[i - 1], hn: m[1] }; const m2 = parts[i].match(/^(.*\D)\s+(\d+\s*[а-яА-Я]?(?:\s*к\s*\d+)?)$/); if (m2 && streetCore(m2[1]).length) return { street: m2[1], hn: m2[2] }; }
    return null;
  }
  async function houseOf(address) {
    const m = String(address).match(/^(.*?)[,\s]+(?:д\.?\s*)?(\d+\s*[а-яА-Я]?(?:\s*(?:к|корп)\.?\s*\d+)?)\s*$/); if (!m) return null;
    const core = streetCore(m[1]), hn = m[2];
    const all = (await photon(m[1] + ' ' + hn + ' Казань', null, 15)).filter((f) => f.house && /казань/i.test(f.city) && sameStreet(f.street, core) && sameHouse(f.hn, hn));
    if (!all.length) return null;
    // корпуса одного дома — середина между ними
    const ll = [all.reduce((a, f) => a + f.ll[0], 0) / all.length, all.reduce((a, f) => a + f.ll[1], 0) / all.length];
    return { ll, core, hn, found: (all[0].street || m[1]) + ', ' + hn + (all.length > 1 ? ` (${all.length} корп.)` : '') };
  }
  // ЖК в OpenStreetMap есть далеко не все. Где ЖК, понимаем по трём источникам: карта (если есть — с границами),
  // адрес дома ЖК (его знает ИИ) и наши квартиры, у которых название ЖК есть в адресе или описании
  const flat1 = (t) => low(t).replace(/[^а-яa-z0-9]/g, '');
  const jkAliases = (item, extra) => [...new Set([item.name, item.query, ...(extra || [])].map((x) => flat1(jkCore(x || ''))).filter((x) => x.length >= 3))];
  const jkMention = (o, al) => { const t = flat1(o.addr + ' ' + (o.about || '')); return al.some((a) => t.includes('жк' + a) || t.includes('жилойкомплекс' + a) || (a.length >= 7 && t.includes(a))); };
  const boxDist = (p, b) => { const [x1, y1, x2, y2] = b, lat = Math.min(Math.max(p[0], Math.min(y1, y2)), Math.max(y1, y2)), lng = Math.min(Math.max(p[1], Math.min(x1, x2)), Math.max(x1, x2)); return dist(p, [lat, lng]); };
  const areaDist = (p, a) => Math.min(...a.boxes.map((b) => boxDist(p, b)), ...a.pts.map((q2) => dist(p, q2)));
  async function complexArea(item, aliases, raw, pool) {
    const boxes = [], pts = [], houses = [], how = [];
    let named = '';
    for (const t of [...new Set(raw.filter(Boolean))].slice(0, 4)) for (const v of [t, 'жилой комплекс ' + t, t + ' Казань']) for (const f of await photon(v, null, 10)) {
      if (!/казан/i.test(f.city) && dist(f.ll, KZN) > 25000) continue;
      const nm = flat1(f.name); if (!aliases.some((a) => nm.includes(a))) continue;
      if (/bus_stop|platform/.test(f.val) || !(CAT_OSM.complex(f) || /жилой комплекс|(^|\s)жк(\s|$)/i.test(f.name))) continue;
      if (f.ext) boxes.push(f.ext); else pts.push(f.ll);
      if (f.street && f.hn) houses.push({ core: streetCore(f.street), hn: f.hn });
      if (!named) named = [f.name, [f.street, f.hn].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    }
    const mapRef = boxes.length ? [(boxes[0][1] + boxes[0][3]) / 2, (boxes[0][0] + boxes[0][2]) / 2] : pts[0] || null;
    if (named) how.push(named);
    // адрес от ИИ: если ЖК есть на карте — берём только рядом с ним (ИИ может перепутать адрес с соседним ЖК)
    if (item.address) {
      const h = await houseOf(item.address);
      if (h && (!mapRef || dist(h.ll, mapRef) < 800)) { pts.push(h.ll); houses.push({ core: h.core, hn: h.hn }); if (!mapRef) how.push('адрес ' + h.found); }
    }
    const ref = mapRef || pts[0] || null;
    // наши квартиры с названием ЖК — их точки тоже дома ЖК (отсекаем случайные далёкие)
    let m = pool.filter((o) => o.lat != null && jkMention(o, aliases)).map((o) => [+o.lat, +o.lng]);
    if (ref) m = m.filter((q2) => dist(q2, ref) < 1500);
    else if (m.length) { const med = (k) => m.map((q2) => q2[k]).sort((a, b) => a - b)[Math.floor(m.length / 2)], c = [med(0), med(1)]; m = m.filter((q2) => dist(q2, c) < 1200); }
    if (m.length) how.push(`${m.length} кв. с названием ЖК`);
    pts.push(...m.slice(0, 150));
    if (!boxes.length && !pts.length) return null;
    const ll = ref || [pts.reduce((a, q2) => a + q2[0], 0) / pts.length, pts.reduce((a, q2) => a + q2[1], 0) / pts.length];
    return { boxes, pts, houses, ll, how: how.join(' · ') };
  }
  // разбор требований клиента (места, состав, пожелания) зависит только от текста запроса и промпта —
  // запоминаем его: Слежка проверяет новые квартиры по тем же требованиям и не платит за повторный разбор
  const PARSE = new Map(), PARSE_TTL = 3 * 864e5;
  async function aiParse(sys, user, schema, timeout) {
    const k = sys + '\u0000' + JSON.stringify(user), hit = PARSE.get(k);
    if (hit && Date.now() - hit.at < PARSE_TTL) return hit.r;
    const r = await ai(sys, user, schema, timeout);
    if (!r.error) { PARSE.delete(k); PARSE.set(k, { at: Date.now(), r }); if (PARSE.size > 1000) PARSE.delete(PARSE.keys().next().value); }
    return r;
  }
  async function placesOf(text, stations, pool = []) {
    const r = await aiParse(PLACES_SYS, { запрос: text }, PLACES_SCHEMA, 30000);
    if (r.error) return { error: r.error, list: [] };
    const list = [];
    for (const p of (r.out.places || []).slice(0, 10)) {
      const cat = CAT_OSM[p.cat] ? p.cat : 'other';
      const item = { name: short(p.name, 80), role: p.role, cat, district: canonD(p.district), walk: !!p.walk, query: short(p.query, 120), address: short(p.address, 120), ll: null, found: '', how: '' };
      if ((item.role === 'district' || item.role === 'exclude') && !item.district) item.role = 'other';
      if (p.role === 'anchor' && cat === 'house') {
        const h = await houseOf(item.address || item.query || item.name);
        if (h) { item.ll = h.ll; item.house = { core: h.core, hn: h.hn }; item.found = h.found; item.label = h.found.replace(/\s*\(\d+ корп\.\)$/, ''); item.how = 'карта'; list.push(item); continue; }
      }
      if (p.role === 'metro') {
        // «кроме Северного, Дубравной» — без этих станций (сравниваем по началу слов: «Северного» ~ «Северный вокзал»)
        const stem = (t) => words(t).map((w) => w.slice(0, 5));
        const ex = (p.except || []).map(stem).filter((x) => x.length);
        const off = stations.filter((x) => ex.some((e) => e.every((w) => stem(x.name).some((y) => y.startsWith(w) || w.startsWith(y)))));
        if (off.length) { item.stations = stations.filter((x) => !off.includes(x)); item.found = 'все станции, кроме: ' + off.map((x) => x.name).join(', '); }
        list.push(item); continue;
      }
      if (p.role === 'complex' || p.role === 'nocomplex' || (p.role === 'anchor' && cat === 'complex')) {
        item.aliases = jkAliases(item, p.aliases);
        const ar = await complexArea(item, item.aliases, [item.query, item.name, ...(p.aliases || [])].map((x) => jkCore(x || '')), pool);
        if (ar) { item.area = { boxes: ar.boxes, pts: ar.pts, houses: ar.houses }; item.ll = ar.ll; item.found = ar.how; item.how = 'карта'; }
        list.push(item); continue;
      }
      if (p.role === 'anchor' && cat === 'street') {
        const ln = await streetLine(item.query || item.name);
        if (ln) { item.line = ln.segs; item.street = ln.core; item.ll = ln.segs[Math.floor(ln.segs.length / 2)][1] || ln.segs[0][0]; item.found = (item.query || item.name) + ` (вся улица, ${ln.segs.length} уч.)`; item.label = item.query || item.name; item.how = 'карта'; list.push(item); continue; }
      }
      if (p.role === 'anchor' || p.role === 'complex') {
        // станция метро — берём точку станции из списка CRM
        const stn = cat === 'metro' && stations.find((x) => { const n = normD(x.name); return n && (normD(item.name).includes(n) || normD(item.query).includes(n) || n.includes(normD(coreName(item.name)))); });
        if (stn) { item.ll = [stn.lat, stn.lng]; item.found = 'метро ' + stn.name; item.how = 'карта'; list.push(item); continue; }
        const approx = p.lat != null && p.lng != null && dist([p.lat, p.lng], KZN) < 40000 ? [p.lat, p.lng] : null;
        // адрес места (если ИИ его знает) — самая надёжная подсказка
        let addrLL = null, addrF = null;
        if (item.address) { addrF = (await photon(item.address + ', Казань', null)).find((f) => f.house || f.key === 'highway'); if (addrF) addrLL = addrF.ll; }
        const core = coreName(item.query) || coreName(item.name);
        // ищем по-разному и выбираем лучшее: название совпадает, тип объекта тот же (ТЦ — торговый центр, ЖК — жилой квартал), рядом с адресом
        const seen = new Map();
        for (const t of [...new Set([core, item.query, item.name, core + ' Казань'])].filter((x) => x && x.length > 1)) for (const f of await photon(t, addrLL || approx)) seen.set(f.ll.join(',') + f.name, f);
        const ranked = [...seen.values()].map((f) => ({ f, sc: rankPlace(f, core, cat, approx, addrLL) })).sort((a1, b1) => b1.sc - a1.sc);
        const best = ranked[0] && ranked[0].sc >= 3 ? ranked[0].f : null;
        if (best) { item.ll = best.ll; item.found = [best.name, best.addr].filter(Boolean).join(', '); item.how = 'карта'; }
        else if (addrLL) { item.ll = addrLL; item.found = 'по адресу: ' + (addrF.addr || item.address); item.how = 'карта'; }
        else if (approx) { item.ll = approx; item.how = 'примерно'; }
        // непонятное название («Atlantis») не нашлось как место — пробуем как ЖК
        if (!item.ll && (cat === 'other' || cat === 'work')) {
          item.aliases = jkAliases(item, p.aliases);
          const ar = await complexArea(item, item.aliases, [item.query, item.name, ...(p.aliases || [])].map((x) => jkCore(x || '')), pool);
          if (ar) { item.area = { boxes: ar.boxes, pts: ar.pts, houses: ar.houses }; item.ll = ar.ll; item.found = ar.how; item.how = 'карта'; } else delete item.aliases;
        }
      }
      list.push(item);
    }
    return { list };
  }

  // ---------- Расположение: ориентир баллов ----------
  // Виды по силе: привязка (место, любое метро, центр) 100 → предпочтительный ЖК 80 → предпочтительный район 50.
  // Самый сильный вид из запроса — 100, остальные — в той же пропорции (только ЖК — 100; ЖК и район — 100 и 63).
  // Без видов (или только «кроме района») — расположение не важно: 85, у метро — до 100; «кроме района» — 0
  const CAP = { anchor: 100, complex: 80, district: 50 };
  const curve = (pts, x) => { if (x <= pts[0][0]) return pts[0][1]; for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; return y0 + (y1 - y0) * (x - x0) / (x1 - x0); } return pts[pts.length - 1][1]; };
  const NEAR = [[0.5, 1], [1, 0.9], [2, 0.7], [3, 0.5], [5, 0.25], [8, 0.05], [12, 0]];
  const WALK = [[0.5, 1], [1, 0.85], [1.5, 0.6], [2, 0.4], [3, 0.2], [4, 0.05], [6, 0]];
  const CENTER = [[1.5, 1], [4, 0.5], [7, 0.1], [10, 0]];        // от площади Тукая / Кремлёвской
  const CZONE = [[1, 0.9], [2, 0.65], [3, 0.35], [5, 0.1], [7, 0]]; // Суконная слобода, Аметьево, Горки, Козья слобода, Яшьлек — быстро до центра
  const JK = [[0.15, 1], [0.5, 0.85], [1.2, 0.6], [2.5, 0.3], [4, 0]];   // от ближайшего дома / границы ЖК
  // Штраф за расстояние на 20% больше: каждый снятый балл ×1.2 (100 → 100, 90 → 88, 70 → 64, 50 → 40)
  for (const C of [NEAR, WALK, CENTER, CZONE, JK]) for (const p of C) p[1] = Math.max(0, 1 - (1 - p[1]) * 1.2);
  const CZ_NAMES = ['суконная', 'аметьево', 'горки', 'козья', 'яшьлек'];
  const jkCore = (n) => (' ' + low(n) + ' ').replace(/жилой комплекс|[«»"']/g, ' ').replace(/(^|\s)жк(?=\s)/g, ' ').replace(/\s+/g, ' ').trim();
  function locPlan(places, stations) {
    const has = (r) => places.some((x) => x.role === r);
    const types = [has('anchor') || has('metro') || has('center') ? 'anchor' : null, has('complex') ? 'complex' : null, has('district') ? 'district' : null].filter(Boolean);
    const top = Math.max(0, ...types.map((t) => CAP[t]));
    const w = Object.fromEntries(types.map((t) => [t, Math.round(CAP[t] * 100 / top)]));
    const cpt = stations.filter((x) => /тукая|кремл/i.test(x.name)), zpt = stations.filter((x) => CZ_NAMES.some((n) => low(x.name).includes(n)));
    return { types, w, cpt, zpt };
  }
  // квартира в этом ЖК: название в адресе/описании, дом ЖК или точка внутри ЖК на карте
  function inJk(o, ll, x) {
    if (jkMention(o, x.aliases || jkAliases(x))) return true;
    const h = x.area && x.area.houses.length ? addrHouse(o.addr) : null;
    if (h && x.area.houses.some((y) => sameStreet(h.street, y.core) && sameHouse(h.hn, y.hn))) return true;
    return !!(x.area && ll && areaDist(ll, x.area) < 60);
  }
  const LOC_MISS = /не совпада|не соответству|не в жк|не в нужном жк|не тот жк|другой жк|вне жк|не относится к жк/;
  function locScore(o, ll, places, plan, stations, metroKm) {
    const hits = [], dk = (p) => dist(ll, p) / 1000;
    const fd = normD(district(o)) || '', txt = low(o.addr + ' ' + o.about);
    for (const x of places.filter((y) => y.role === 'exclude')) if (fd && fd === normD(x.district)) return { score: 0, x: 1, hits: [`район ${x.district} — клиент его не рассматривает`] };
    for (const x of places.filter((y) => y.role === 'nocomplex')) if (inJk(o, ll, x)) return { score: 0, x: 1, hits: [`ЖК «${x.name}» — клиент его не рассматривает`] };
    if (!plan.types.length) {
      const sc = metroKm == null ? 85 : metroKm <= 1 ? 100 : metroKm <= 2 ? 92 : 85;
      // в запросе есть место, которого нет на карте (ЖК не нашёлся и т. п.) — это не «расположение не важно»: ориентир условный, решает ИИ
      const unk = places.filter((y) => y.role === 'other');
      if (unk.length) return { score: Math.min(sc, 60), hits: [`«${unk.map((y) => y.name).join('», «')}» не нашлось на карте — оцени по адресу и описанию, балл по метро условный`] };
      return { score: sc, hits: [metroKm != null && metroKm <= 2 ? 'расположение не важно, рядом метро' : 'расположение не важно'] };
    }
    let best = 0;
    const take = (v, h) => { v = Math.round(v); if (v <= 0) return; hits.push(h + ` → ${v}`); if (v > best) best = v; };
    for (const x of places) {
      if (x.role === 'anchor' && x.street && sameStreet((addrHouse(o.addr) || {}).street || o.addr, x.street)) take(plan.w.anchor, `привязка «${x.name}»: квартира на этой улице`);
      else if (x.role === 'anchor' && x.house && (() => { const h = addrHouse(o.addr); return h && sameStreet(h.street, x.house.core) && sameHouse(h.hn, x.house.hn); })()) take(plan.w.anchor, `привязка «${x.name}»: этот дом`);
      else if (x.role === 'anchor' && x.line && ll) { const d = lineDist(ll, x.line) / 1000; take(plan.w.anchor * curve(x.walk ? WALK : NEAR, d), `привязка «${x.name}»: ${d.toFixed(1)} км до улицы`); }
      else if (x.role === 'anchor' && !x.aliases && x.ll && ll) { const d = dk(x.ll); take(plan.w.anchor * curve(x.walk ? WALK : NEAR, d), `привязка «${x.name}»: ${d.toFixed(1)} км`); }
      if (x.role === 'metro' && ll && x.stations) { const m = x.stations.map((s2) => ({ s: s2, d: dist(ll, [s2.lat, s2.lng]) / 1000 })).sort((a1, b1) => a1.d - b1.d)[0]; if (m) take(plan.w.anchor * curve(x.walk ? WALK : NEAR, m.d), `привязка «метро»: ${m.d.toFixed(1)} км до ${m.s.name}`); }
      else if (x.role === 'metro' && ll && metroKm != null) take(plan.w.anchor * curve(x.walk ? WALK : NEAR, metroKm), `привязка «у метро»: ${metroKm.toFixed(1)} км до метро`);
      if (x.role === 'center' && ll) {
        const dc = Math.min(...plan.cpt.map((p) => dk([p.lat, p.lng]))), dz = Math.min(...plan.zpt.map((p) => dk([p.lat, p.lng])));
        take(plan.w.anchor * Math.max(curve(CENTER, dc), curve(CZONE, dz)), `привязка «центр»: ${dc.toFixed(1)} км до пл. Тукая${dz < dc ? `, ${dz.toFixed(1)} км до быстрой до центра станции` : ''}`);
      }
      if (x.role === 'complex' || (x.role === 'anchor' && x.aliases)) {
        const w = x.role === 'complex' ? plan.w.complex : plan.w.anchor, lbl = x.role === 'complex' ? 'предпочтительный ЖК' : 'привязка';
        const h = x.area && x.area.houses.length ? addrHouse(o.addr) : null;
        if (jkMention(o, x.aliases || jkAliases(x))) take(w, `${lbl} «${x.name}»: название в адресе/описании`);
        else if (h && x.area.houses.some((y) => sameStreet(h.street, y.core) && sameHouse(h.hn, y.hn))) take(w, `${lbl} «${x.name}»: дом ЖК`);
        else if (x.area && ll) { const d = areaDist(ll, x.area) / 1000; take(w * curve(x.role === 'complex' ? JK : (x.walk ? WALK : NEAR), d), `${lbl} «${x.name}»: ${d < 0.15 ? 'в ЖК' : d.toFixed(1) + ' км'}`); }
      }
      if (x.role === 'district' && fd && fd === normD(x.district)) take(plan.w.district, `предпочтительный район ${x.district}`);
    }
    if (!ll && !hits.length) return { score: null, hits: ['нет точки на карте — оцени по адресу'] };
    const floor = 10 + (metroKm != null && metroKm <= 1 ? 10 : 0);
    if (best < floor) { best = floor; hits.push('не совпадает ни с одним пожеланием' + (floor > 10 ? ', но рядом метро' : '')); }
    return { score: best, hits };
  }

  // ---------- Квартиры ----------
  const AMEN = { HasFurniture: 'мебель', HasKitchenFurniture: 'кухонная мебель', HasFridge: 'холодильник', HasWasher: 'стиральная машина', HasDishwasher: 'посудомойка',
    HasTv: 'телевизор', HasConditioner: 'кондиционер', HasInternet: 'интернет', HasBathtub: 'ванна', HasShower: 'душевая кабина' };
  const REPAIR = { cosmetic: 'косметический', euro: 'евроремонт', design: 'дизайнерский', no: 'без ремонта' };
  const num = (v) => v === null || v === undefined || v === '' ? null : +v;
  // (flats() из CRM не нужен: квартиры даёт getPool())
  const district = (o) => (o.cd && o.cd.district) || '';
  // ---------- Состав: кто будет жить ----------
  const WHO_SYS = `Из запроса клиента на аренду квартиры выпиши, кто будет жить.
Сокращения: сп — семейная пара; мп — молодая пара; бд — без детей (детей у клиента нет); бж — без животных (животных у клиента нет).
Составы: одиночка (1 человек); семейная пара (в браке, 2); молодая пара, «парень с девушкой» (2); друзья в разных составах («3 парня», «2 девушки»); с детьми; с животными. Несколько составов бывают вместе: «2 девушки и кот» — 2 человека и кот.
people — сколько всего человек будет жить (взрослые и дети вместе), если можно понять, иначе null; kids — есть ли дети; kids_n — сколько детей, если сказано, иначе null; pets — есть ли животные; dog — есть ли собака (любая порода, щенок); cat — есть ли кошка или кот; young — молодые ли жильцы: молодая пара, «парень с девушкой», студенты или в запросе указан возраст до 25 лет включительно (семейная пара без указания возраста — не молодые); students — есть ли среди жильцов студенты; age — возраст жильцов, если указан (для нескольких — младший), иначе null; pets_what — какие (кот, собака…), иначе пустая строка; who — коротко по-русски, кто это (например, «семейная пара с ребёнком и котом»).
Ничего не выдумывай: если о составе ничего нет — people null, kids false, pets false, who пустая строка.`;
  const WHO_SCHEMA = { type: 'object', additionalProperties: false, required: ['people', 'kids', 'kids_n', 'pets', 'dog', 'cat', 'pets_what', 'young', 'students', 'age', 'who'], properties: {
    young: { type: 'boolean' }, students: { type: 'boolean' }, age: { type: ['integer', 'null'] },
    dog: { type: 'boolean' }, cat: { type: 'boolean' },
    people: { type: ['integer', 'null'] }, kids: { type: 'boolean' }, kids_n: { type: ['integer', 'null'] }, pets: { type: 'boolean' }, pets_what: { type: 'string' }, who: { type: 'string' } } };
  async function whoOf(text) {
    const r = await aiParse(WHO_SYS, { запрос: text }, WHO_SCHEMA, 30000);
    if (r.error) return { error: r.error };
    const w = r.out, n = w.people != null && w.people > 0 && w.people < 30 ? w.people | 0 : null;
    // «бд» / «без детей», «бж» / «без животных» — у клиента их точно нет, что бы ни решил ИИ
    const t = ' ' + low(text) + ' ';
    if (/[^а-я](бд|без детей|без ребенка|детей нет)[^а-я]/.test(t)) { w.kids = false; w.kids_n = null; }
    if (/[^а-я](бж|без животных|без питомцев|животных нет)[^а-я]/.test(t)) { w.pets = false; w.dog = false; w.cat = false; w.pets_what = ''; }
    return { people: n, kids: !!w.kids, kidsN: w.kids_n != null && w.kids_n > 0 ? w.kids_n | 0 : null, young: !!(w.young || w.students || (w.age != null && w.age > 0 && w.age <= 25)), students: !!w.students, age: w.age != null && w.age > 0 && w.age < 120 ? w.age | 0 : null, pets: !!(w.pets || w.dog || w.cat), dog: !!w.dog, cat: !!w.cat, petsWhat: short(w.pets_what, 60), who: short(w.who, 120) };
  }
  // Сколько человек максимум (null — без ограничений; undefined — комнатность не понятна)
  const ROOM_CAP = { 'Комната': 1, 'Гостинка': 1, 'Студия': 2, '1к': 3, 'Евро2к': 3, '2к': 4, 'Евро3к': 4, '3к': 5, 'Евро4к': 6, '4к': 6, '5к': null, '6к+': null, 'Дом': null, 'Таунхаус': null, 'Коттедж': null };
  // Слова: «кот(?!ор)» — не «который», «щенк/щено» — не «помещение», «пес» — не «песок»/«песня»
  const W_GEN = '(живот|питом)', W_CAT = '(кош|кот(?!ор)|котик|котен|котя)', W_DOG = '(собак|собач|пёс|пес(?!ок|н|т|ч)|щенк|щено|шпиц|йорк|той-терьер|той терьер)';
  const PET_W = `(${W_GEN.slice(1, -1)}|${W_CAT.slice(1, -1)}|${W_DOG.slice(1, -1)}|кролик|попуга|хомяк)`;
  const NO_RE = (w) => new RegExp(`(без|нельзя|не\\s*(рассм|допуск|сда|можно)|запрещ|исключ)[^.!?\\n]{0,25}${w}|${w}[^.!?\\n]{0,20}(нельзя|не\\s*(рассм|допуск|сда)|запрещ)`, 'i');
  const OK_RE = (w) => new RegExp(`(можно|рассмотр|допуска|разреш|не\\s*против|приветству|welcome)[^.!?\\n]{0,30}${w}|${w}[^.!?\\n]{0,25}(можно|рассмотр|допуска|разреш|не\\s*против|приветству|по\\s*договор)`, 'i');
  const PET_NO = NO_RE(PET_W), PET_OK = OK_RE(PET_W);
  const P_NO = { gen: NO_RE(W_GEN), cat: NO_RE(W_CAT), dog: NO_RE(W_DOG) }, P_OK = { gen: OK_RE(W_GEN), cat: OK_RE(W_CAT), dog: OK_RE(W_DOG) };
  // Можно ли этому животному: ok — да; part — с собакой, когда разрешена только кошка (−40%: шанс договориться есть); no — нельзя или разрешения нет (−60%)
  function petFor(kind, t, am) {
    const gen = am.includes('PetsAllowed') || P_OK.gen.test(t);
    if (P_NO.gen.test(t) && !P_OK[kind === 'other' ? 'gen' : kind].test(t)) return 'no';
    if (kind === 'dog') return P_NO.dog.test(t) ? 'no' : gen || P_OK.dog.test(t) ? 'ok' : P_OK.cat.test(t) ? 'part' : 'no';
    if (kind === 'cat') return P_NO.cat.test(t) ? 'no' : gen || P_OK.cat.test(t) || P_OK.dog.test(t) ? 'ok' : 'no';
    return gen ? 'ok' : 'no';
  }
  const KID_W = '(дет|ребен|ребён|малыш|младен)';
  const KID_NO = new RegExp(`(без|нельзя|не\\s*(рассм|сда|допуск)|кроме)[^.!?\\n]{0,35}${KID_W}|${KID_W}[^.!?\\n]{0,15}(нельзя|не\\s*(рассм|сда|допуск))`, 'i');
  // Ограничения собственника по возрасту: «не молодым», «без студентов», «молодёжь не рассматриваем», «старше 30», «от 30 лет»
  const AGE_NO_YOUNG = /(не|без)\s*(молод|студент)|(молод[а-я]*|студент[а-я]*)[^.!?\n]{0,20}(не\s*(рассм|сда|подход|предлаг)|нельзя)/i;
  const AGE_MIN = /старше\s*(\d{2})(?![\d\s]*\d)(?!\s*(000|тыс|р|₽))|от\s*(\d{2})\s*(лет|года)/i;
  function compScore(o, w) {
    const d = o.cd || {}, am = Array.isArray(d.amen) ? d.amen : [], t = [o.about, o.whom].filter(Boolean).join(' ').toLowerCase().replace(/ё/g, 'е');
    let sc = 100, petCap = 100; const hits = [];   // petCap: животные запрещены — не выше 10, не сказано — не выше 25
    if (w.people) {
      const cap = ROOM_CAP[o.rooms];
      if (cap === undefined) hits.push(`комнатность «${o.rooms || 'не указана'}» — количество проживающих не проверить`);
      else if (cap !== null && w.people > cap) { sc *= 0.2; hits.push(`${w.people} чел. в ${o.rooms} (максимум ${cap}) −80%`); }
      else hits.push(`${w.people} чел. в ${o.rooms} — подходит`);
    }
    if (w.kids) {
      if (KID_NO.test(t)) { sc *= 0.4; hits.push('в описании — без детей −60%'); }
      else hits.push(am.includes('ChildrenAllowed') ? 'с детьми можно (характеристики)' : 'о детях не сказано — можно');
    }
    if (w.pets) {
      // у клиента может быть и собака, и кошка — берём худшее
      const kinds = [...(w.dog ? ['dog'] : []), ...(w.cat ? ['cat'] : [])]; if (!kinds.length) kinds.push('other');
      const L = { dog: 'с собакой', cat: 'с кошкой', other: 'с животными' }, L2 = { dog: 'на собаку', cat: 'на кошку', other: 'на животных' };
      const r = kinds.map((k) => [k, petFor(k, t, am)]), bad = r.find((x) => x[1] === 'no') || r.find((x) => x[1] === 'part');
      if (!bad) hits.push(r.map((x) => L[x[0]]).join(' и ') + ' можно');
      else if (bad[1] === 'part') { sc *= 0.6; hits.push('разрешена только кошка, а у клиента собака −40%'); }
      else { const forb = P_NO.gen.test(t) || P_NO[bad[0] === 'other' ? 'gen' : bad[0]].test(t); sc *= 0.4; petCap = forb ? 10 : 25; hits.push((forb ? L[bad[0]] + ' нельзя' : 'нет разрешения ' + L2[bad[0]]) + ' −60%'); }
    }
    // Возраст: молодым (до 25), студентам — если собственник против молодых или студентов, или ограничил возраст снизу: −30%
    if (w.young || w.students || w.age) {
      const m = t.match(AGE_MIN), mv = m ? +(m[1] || m[3]) : 0, min = mv >= 18 && mv <= 60 ? mv : null;
      const noYoung = AGE_NO_YOUNG.test(t), stud = /студент/.test(t.match(AGE_NO_YOUNG) ? t.match(AGE_NO_YOUNG)[0] : '');
      if (noYoung && (w.young || (stud && w.students))) { sc *= 0.7; hits.push(`собственник против ${stud ? 'студентов' : 'молодых'} −30%`); }
      else if (min && ((w.age && w.age < min) || (!w.age && w.young && min > 25))) { sc *= 0.7; hits.push(`собственник сдаёт от ${min} лет −30%`); }
    }
    sc = Math.min(sc, petCap);
    return { score: Math.round(sc), hits };
  }
  function compOf(o, w) {
    const d = o.cd || {}, am = Array.isArray(d.amen) ? d.amen : [], f = { id: o.id, комнат: o.rooms || 'не указано' };
    if (num(d.totalArea)) f.площадь_м2 = num(d.totalArea);
    if (num(d.livingArea)) f.жилая_м2 = num(d.livingArea);
    if (num(d.kitchenArea)) f.кухня_м2 = num(d.kitchenArea);
    // про животных и детей — только если они есть у клиента (иначе этот пункт квартиры не важен)
    if (!w || w.pets) f.животные = am.includes('PetsAllowed') ? 'можно' : 'не указано';
    if (!w || w.kids) f.дети = am.includes('ChildrenAllowed') ? 'можно' : 'не указано';
    if (o.whom) f.кому_сдают = short(o.whom, 200);
    f.описание = short(o.about, 600);
    return f;
  }
  // ---------- Квартира: пожелания клиента ----------
  const LADDER = ['Комната', 'Гостинка', 'Студия', '1к', 'Евро2к', '2к', 'Евро3к', '3к', 'Евро4к', '4к', '5к', '6к+'];   // как линейка «Диапазона»
  const ladderOf = (r) => LADDER.indexOf(r);
  const NEED = { furniture: ['HasFurniture', 'мебель', /мебел|меблирован/, /без мебели|пуст(ая|ую) квартир/], kitchen: ['HasKitchenFurniture', 'кухонная мебель', /кухонн[а-я]* (гарнитур|мебел)|кухня с /, /без кухни/],
    fridge: ['HasFridge', 'холодильник', /холодильн/, /без холодильн/], washer: ['HasWasher', 'стиральная машина', /стиральн|стир\.\s*машин/, /без стиральн/],
    dishwasher: ['HasDishwasher', 'посудомойка', /посудомо/, /без посудомо/], tv: ['HasTv', 'телевизор', /телевизор|смарт.?тв/, /без телевизор/],
    conditioner: ['HasConditioner', 'кондиционер', /кондиционер|сплит.?систем/, /без кондиционер/], internet: ['HasInternet', 'интернет', /интернет|wi.?fi|вай.?фай|роутер/, /без интернет/],
    bathtub: ['HasBathtub', 'ванна', /ванн(а|ой|у|ая)(?! комнат)/, /нет ванн|без ванн|только душ/], shower: ['HasShower', 'душевая кабина', /душев/, /нет душ/] };
  const WISH_SYS = `Из запроса клиента на аренду квартиры выпиши, какую квартиру он хочет (без расположения).
budget — бюджет в рублях в месяц, если назван («до 35», «35к», «35 тыс», «35ку», «35вв» — 35000), иначе null.
rooms — какую комнатность хочет, из списка: ${LADDER.join(', ')}. «Однушка» — 1к, «двушка» — 2к, «евродвушка» — Евро2к, «трёшка» — 3к. Несколько — если клиент сам называет несколько («1к или студия»). Не сказано — пустой список.
repair — какой ремонт нужен: any (не сказано), cosmetic (просто «с ремонтом», «простая», «не дрова»), euro («хороший», «светлый», «современный», «свежий», «не бабушкин», «евро»), design («дизайнерский»).
need — что обязательно должно быть, из списка: ${Object.keys(NEED).join(', ')} (furniture — мебель, kitchen — кухонная мебель, fridge — холодильник, washer — стиральная машина, dishwasher — посудомойка, tv — телевизор, conditioner — кондиционер, internet — интернет, bathtub — ванна, shower — душевая кабина). Только то, что клиент назвал. «Упак», «упакованная» — furniture, kitchen, fridge, washer.
area_min — площадь от, м², если названа, иначе null.
other — другое важное о квартире (этаж, балкон, парковка), коротко, иначе пустая строка.
Ничего не выдумывай.`;
  const WISH_SCHEMA = { type: 'object', additionalProperties: false, required: ['budget', 'rooms', 'repair', 'need', 'area_min', 'other'], properties: {
    budget: { type: ['integer', 'null'] }, rooms: { type: 'array', items: { type: 'string' } }, repair: { type: 'string', enum: ['any', 'cosmetic', 'euro', 'design'] },
    need: { type: 'array', items: { type: 'string' } }, area_min: { type: ['integer', 'null'] }, other: { type: 'string' } } };
  async function wishOf(text) {
    const r = await aiParse(WISH_SYS, { запрос: text }, WISH_SCHEMA, 30000);
    if (r.error) return { error: r.error };
    const w = r.out;
    return { budget: w.budget > 1000 && w.budget < 5e6 ? w.budget | 0 : null, rooms: [...new Set((w.rooms || []).filter((x) => ladderOf(x) >= 0))],
      repair: w.repair || 'any', need: [...new Set((w.need || []).filter((k) => NEED[k]))], areaMin: w.area_min > 5 && w.area_min < 1000 ? w.area_min | 0 : null, other: short(w.other, 120) };
  }
  const REP_LVL = { no: 0, cosmetic: 1, euro: 2, design: 3 }, REP_WANT = { cosmetic: 1, euro: 2, design: 3 }, REP_L = ['без ремонта', 'косметический', 'евро', 'дизайнерский'];
  function repairOf(o, t) {
    const d = o.cd || {};
    if (REP_LVL[d.repair] != null) return REP_LVL[d.repair];
    if (/дизайнерск/.test(t)) return 3;
    if (/евро.?ремонт|свеж[а-я]* ремонт|современн[а-я]* ремонт|качественн[а-я]* ремонт|новый ремонт/.test(t)) return 2;
    if (/косметич/.test(t)) return 1;
    if (/без ремонта|бабушкин|требует ремонт|старый ремонт|советск[а-я]* ремонт|дрова/.test(t)) return 0;
    if (/простой ремонт|простая квартира/.test(t)) return 1;
    return null;
  }
  const rubs = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ₽';
  function flatScore(o, w, budget) {
    const d = o.cd || {}, am = Array.isArray(d.amen) ? d.amen : [], t = String(o.about || '').toLowerCase().replace(/ё/g, 'е');
    let sc = 80; const hits = [];   // точное совпадение — 80; дешевле, больше — до 100
    // 1. Цена (35): ±1 балл за 1% от бюджета (дешевле — не больше +15)
    if (budget && o.price) {
      const pct = (o.price - budget) / budget * 100, dlt = Math.max(-100, Math.min(15, -Math.round(pct)));   // бонус за дешевизну — не больше +15
      sc += dlt; hits.push(Math.abs(pct) < 0.5 ? 'цена = бюджет' : `цена ${pct > 0 ? 'дороже' : 'дешевле'} бюджета на ${rubs(Math.abs(o.price - budget))} ${dlt >= 0 ? '+' : ''}${dlt}`);
    }
    // 2. Комнатность (28): шаг вниз −20, шаг вверх +20 (не больше +28)
    if (w.rooms.length && ladderOf(o.rooms) >= 0) {
      const fi = ladderOf(o.rooms), diff = w.rooms.map((r) => fi - ladderOf(r)).sort((a, b) => Math.abs(a) - Math.abs(b) || b - a)[0];
      const dlt = diff < 0 ? 20 * diff : diff > 0 ? Math.min(28, 20 + 8 * (diff - 1)) : 0;
      sc += dlt; hits.push(diff === 0 ? `${o.rooms} — как просил` : `${o.rooms}: ${diff > 0 ? 'больше' : 'меньше'} запроса ${dlt > 0 ? '+' : ''}${dlt}`);
    }
    // 3. Ремонт (23): хуже, чем нужно, — −20
    if (REP_WANT[w.repair]) {
      const lv = repairOf(o, t);
      if (lv == null) hits.push('ремонт не указан');
      else if (lv < REP_WANT[w.repair]) { sc -= 20; hits.push(`ремонт ${REP_L[lv]}, а нужен ${REP_L[REP_WANT[w.repair]]}${w.repair === 'euro' ? ' или лучше' : ''} −20`); }
      else hits.push(`ремонт ${REP_L[lv]} — подходит`);
    }
    // 4. Характеристики (18): нет нужного — −15 за пункт (всего до −45), площадь меньше — до −18
    if (w.need.length) {
      const miss = w.need.filter((k) => { const [key, , yes, no] = NEED[k]; return no.test(t) || !(am.includes(key) || yes.test(t)); });
      const dlt = -Math.min(45, 15 * miss.length);
      if (miss.length) { sc += dlt; hits.push('нет: ' + miss.map((k) => NEED[k][1]).join(', ') + ' ' + dlt); } else hits.push('всё нужное есть');
    }
    const area = num(d.totalArea);
    if (w.areaMin && area && area < w.areaMin) { const dlt = -Math.min(18, Math.round((w.areaMin - area) / w.areaMin * 100 / 2)); sc += dlt; hits.push(`${area} м² меньше ${w.areaMin} ${dlt}`); }
    return { score: Math.max(0, Math.min(100, Math.round(sc))), raw: sc, hits };   // raw — без потолка 100: для порядка (дешевле / больше — выше)
  }
  function flatOf(o) {
    const d = o.cd || {}, am = Array.isArray(d.amen) ? d.amen : [], f = { id: o.id, цена: o.price || 'не указана', комнат: o.rooms || 'не указано', адрес: short(o.addr, 200), район: district(o) || 'не указан' };
    if (o.deposit) f.залог = o.deposit;
    if (num(d.totalArea)) f.площадь_м2 = num(d.totalArea);
    if (num(d.kitchenArea)) f.кухня_м2 = num(d.kitchenArea);
    if (num(d.floor) != null) f.этаж = num(d.floors) ? `${num(d.floor)} из ${num(d.floors)}` : num(d.floor);
    if (REPAIR[d.repair]) f.ремонт = REPAIR[d.repair];
    if (num(d.balconies)) f.балконов = num(d.balconies);
    if (num(d.loggias)) f.лоджий = num(d.loggias);
    if (num(d.wcCombined)) f.санузлов_совмещённых = num(d.wcCombined);
    if (num(d.wcSeparate)) f.санузлов_раздельных = num(d.wcSeparate);
    const amen = am.map((k) => AMEN[k]).filter(Boolean);
    if (amen.length) f.есть = amen;
    f.описание = short(o.about, 900);
    return f;
  }

  // ---------- Запуск этапа ----------
  const SCORE_SCHEMA = { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array', items: { type: 'object', additionalProperties: false,
    required: ['id', 'score', 'why'], properties: { id: { type: 'integer' }, score: { type: 'integer' }, why: { type: 'string' } } } } } };

  // ---------- «Диапазон» (из клиентской части CRM, app.js) ----------
  // Шкала комнатности: клиент хочет студию — подходят от гостинки (−1) до евродвушки (+2); шаги вниз и вверх админ меняет
  const MSCALE=['Комната','Гостинка','Студия','1к','Евро2к','2к','Евро3к','3к','Евро4к','4к','5к','6к+'];
  function mRoomsOf(t){
    t=String(t||'').toLowerCase().replace(/ё/g,'е');const out=[];
    if(/евро ?-?2|евродвуш/.test(t))out.push('Евро2к');if(/евро ?-?3|евротреш/.test(t))out.push('Евро3к');if(/евро ?-?4/.test(t))out.push('Евро4к');
    const p=t.replace(/евро ?-?[2-4] ?-?(к|комн\S*|х)?|евродвуш\S*|евротреш\S*/g,' ');
    const R=[['Комната',/комнат[ау](?![а-яё])/],['Гостинка',/гостин/],['Студия',/студи/],['1к',/(^|[^0-9])1 ?-?((к|х)(?![а-яё])|комн)|однуш|однокомн/],['2к',/(^|[^0-9])2 ?-?((к|х)(?![а-яё])|комн)|двуш|двухкомн/],
      ['3к',/(^|[^0-9])3 ?-?((к|х)(?![а-яё])|комн)|треш|трехкомн/],['4к',/(^|[^0-9])4 ?-?((к|х)(?![а-яё])|комн)|четырехкомн/],['5к',/(^|[^0-9])5 ?-?((к|х)(?![а-яё])|комн)|пятикомн/]];
    R.forEach(([k,re])=>{if(re.test(p))out.push(k)});
    return MSCALE.filter(k=>out.includes(k));
  }
  // Допустимая комнатность: от (самая маленькая из запроса − dn) до (самая большая + up)
  function mRoomSpan(r){
    const ix=(r.rooms||[]).map(k=>MSCALE.indexOf(k)).filter(i=>i>=0);if(!ix.length)return null;
    const lo=Math.max(0,Math.min(...ix)-(+r.dn||0)),hi=Math.min(MSCALE.length-1,Math.max(...ix)+(+r.up||0));
    return MSCALE.slice(lo,hi+1);
  }
  const mInRange=(o,r)=>{if(!o.price||(r.min&&o.price<r.min)||(r.max&&o.price>r.max))return false;const sp=mRoomSpan(r);return !sp||sp.includes(o.rooms)};
  // Диапазон: бюджет (тыс. ₽, верхняя граница включительно) → цены от / до в % от бюджета; 0 снизу — без нижней границы
  const M_RNG=[[15,0,50],[25,0,25],[30,-20,30],[35,-18,26],[45,-18,23],[55,-16,20],[65,-18,23],[80,-23,25],[100,-25,30],[130,-25,30],[160,-30,30],[200,-30,30],[250,-30,30],[350,-30,40],[500,-30,60],[Infinity,-40,100]];
  const mBand=b=>M_RNG.find(x=>b/1000<=x[0]);
  // Бюджет из текста запроса: «до 35», «35к», «35 тыс», «35ку», «35вв», «35 000», «бюджет 40»
  function mBudgetOf(t){
    t=String(t||'').toLowerCase().replace(/ё/g,'е').replace(/(\d)[\s ](?=\d{3}(\D|$))/g,'$1');
    const NOT=/^\s*(мин|км|м(?![а-я])|м2|кв|эт|лет|год|чел|комн|к(?:омн)?(?![а-я])|-?х(?![а-я]))/;   // не бюджет: «5 минут», «2к», «3 этаж», «25 лет»
    for(const m of t.matchAll(/(\d{4,7})/g)){const v=+m[1];if(v>=5000&&v<=3000000&&!/^\s*(м2|кв|год|г\.)/.test(t.slice(m.index+m[1].length)))return v}
    // «до 35», «за 40», «бюджет 30» (тысяч) — после слова; «35к», «35 тыс», «35ку», «35вв» — с пометкой
    for(const m of t.matchAll(/(до|за|бюджет[а-я]*|около|примерно|в пределах|не дороже)\s*(\d{1,3}(?:[.,]\d)?)(?!\d)/g)){const rest=t.slice(m.index+m[0].length);if(NOT.test(rest)&&!/^\s*(к|ку|вв|сч|т)(?![а-я])/.test(rest))continue;const v=parseFloat(m[2].replace(',','.'))*1000;if(v>=5000&&v<=3000000)return Math.round(v)}
    for(const m of t.matchAll(/(^|[^\d])(\d{1,3}(?:[.,]\d)?)\s*(тыс[а-я.]*|т\.|ку|вв|сч|к(?![а-я]))/g)){const v=parseFloat(m[2].replace(',','.'))*1000;if(v>=5000&&v<=3000000)return Math.round(v)}
    // голое число («1к, 28») — тоже бюджет в тысячах; кроме «28 лет», «5 минут», «3 этаж», «2 детей», номеров домов и т. п.
    const NOT2=/^\s*(мин|км|м(?![а-я])|м2|кв|эт|лет|год|чел|дет|ребен|реб|раз|шт|комн|к(?![а-я])|-?х(?![а-я])|%)/;
    for(const m of t.matchAll(/(^|[^\d.,])(\d{1,3}(?:[.,]\d)?)(?![\d.,]*\d)/g)){const at=m.index+m[0].length,rest=t.slice(at),pre=t.slice(0,m.index+m[1].length);
      if(NOT2.test(rest)||/(д|дом|ул|улица|пр|проспект|корп|корпус|кв|№|строение|стр|этаж|эт)\.?\s*$/.test(pre))continue;
      const v=parseFloat(m[2].replace(',','.'))*1000;if(v>=5000&&v<=3000000)return Math.round(v)}
    return null;
  }
  // Сколько человек будет жить — по запросу («сп», «мп», «парень с девушкой», «2 девушки», «семья с ребёнком», «3 человека»…)
  const M_NUM={'один':1,'одна':1,'два':2,'две':2,'двое':2,'три':3,'трое':3,'четыре':4,'четверо':4,'пять':5,'пятеро':5,'шесть':6};
  function mPeopleOf(t){
    t=' '+String(t||'').toLowerCase().replace(/ё/g,'е')+' ';const num=x=>/^\d+$/.test(x)?+x:M_NUM[x]||0;
    let m=t.match(/(\d+|двое|трое|четверо|пятеро)\s*(человек|чел)/)||t.match(/семья из (\d+|двоих|троих|четырех|пятерых)/);
    if(m)return num(m[1].replace(/их$/,'е').replace('четырех','четверо').replace('пятерых','пятеро'))||null;
    let a=0;
    m=t.match(/(\d|две|два|три|четыре|двое|трое)\s*(девуш|парн|студент|друг|подруг|мужчин|женщин|взросл)/);if(m)a=num(m[1]);
    else if(/[^а-я](сп|мп)[^а-я]|пара|парень с девушкой|девушка с парнем|муж с женой|муж и жена|супруг|семья/.test(t))a=2;
    else if(/одиноч|[^а-я](одна|один)\s+(девушка|парень|мужчина|женщина|человек)|[^а-я](девушка|парень|мужчина|женщина|студентка|студент)[^а-я]/.test(t))a=1;
    let k=0;const km=t.match(/(\d|один|одним|два|двумя|двое|три|тремя|трое)\s*(дет|ребен|малыш)/);
    if(km)k=num(km[1].replace('одним','один').replace('двумя','два').replace('тремя','три'));else if(/с (ребенком|малышом|дочкой|дочерью|сыном)|[^а-я]дет(и|ьми)[^а-я]/.test(t)&&!/[^а-я](бд|без детей)[^а-я]/.test(t))k=1;
    return a||k?(a||1)+k:null;
  }
  // Комнатность по составу: самая маленькая, где столько человек помещаются, и ещё одна ступень выше
  const M_CAP={'Комната':1,'Гостинка':1,'Студия':2,'1к':3,'Евро2к':3,'2к':4,'Евро3к':4,'3к':5,'Евро4к':6,'4к':6,'5к':99,'6к+':99};
  const mRoomsByPeople=n=>{const i=MSCALE.findIndex(k=>M_CAP[k]>=n);return i<0?[]:MSCALE.slice(i,i+2)};
  const M_MIN=50,M_TOP=50,M_PART=40;

  // Диапазон клиента — сам по бюджету и комнатности из запроса (mAutoRng из CRM; budget-аргумент важнее текста)
  function rangeOf(text, budgetArg) {
    const txt = String(text || ''), budget = (+budgetArg > 0 ? Math.round(+budgetArg) : 0) || mBudgetOf(txt) || null;
    let rooms = mRoomsOf(txt), dn = 1, up = 1, people = null;
    // комнатность не названа — по составу (уже со ступенью вверх, без −1)
    if (!rooms.length) { people = mPeopleOf(txt); if (people) { rooms = mRoomsByPeople(people); dn = 0; up = 0; } }
    if (!budget && !rooms.length) return null;
    let min = 0, max = 0; if (budget) { const b = mBand(budget); min = b[1] ? Math.round(budget * (1 + b[1] / 100)) : 0; max = Math.round(budget * (1 + b[2] / 100)); }
    return { budget, min, max, rooms, dn, up, people };
  }
  // «Свежие первыми» — по дате появления квартиры (в CRM — дата объекта)
  const oTime = (o) => Date.parse(o.created || o.updated || '') || 0;
  // Точка квартиры: пустое / не число — нет точки
  const llNum = (v) => v === null || v === undefined || v === '' || !Number.isFinite(+v) ? null : +v;

  // ---------- Один раздел (как POST /api/match/stage в CRM) ----------
  // objs — квартиры пула (в порядке, как их прислал бы интерфейс CRM), rg — диапазон, stations — метро
  // ход подбора — для полосы прогресса у риелтора
  const tick = (...a) => { const u = ALS.getStore(); if (u && u.step) try { u.step(...a); } catch (e) { /* не мешаем подбору */ } };
  async function stage(st, reqText, objs, rg, stations) {
    const min = +rg.min || 0, max = +rg.max || 0;
    // копии: временные поля этапа (_o, _loc, _hits, _raw) не попадают в пул Марты
    const pool = objs.map((o) => ({ ...o, lat: llNum(o.lat), lng: llNum(o.lng) }));
    const src = new Map(objs.map((o) => [o.id, o]));
    // Диапазон проверяем и здесь: в ИИ уходят только квартиры с ценой в диапазоне
    let list = pool.filter((o) => (!min && !max) || (o.price && (!min || o.price >= min) && (!max || o.price <= max)));
    const inRange = list.length;
    let places = null, placesErr = '', locInfo = null;
    if (st === 'loc') {
      const p = await placesOf(reqText, stations, pool); places = p.list; placesErr = p.error || ''; tick('places');
      // свои объекты без точки — ищем по адресу; найденную точку запоминаем в пуле, чтобы не искать снова
      for (const o of list) if (o.lat == null && o.id > 0 && o.addr) { const f = (await photon(o.addr, null))[0]; if (f) { o.lat = f.ll[0]; o.lng = f.ll[1]; const s = src.get(o.id); if (s) { s.lat = o.lat; s.lng = o.lng; } } }
      tick('geo');
      const plan = locPlan(places, stations);
      for (const o of list) {
        const ll = o.lat != null && o.lng != null ? [+o.lat, +o.lng] : null;
        o._loc = { id: o.id, адрес: short(o.addr, 200), район: district(o) || 'не указан — определи по адресу' };
        let mk = null;
        if (ll && stations.length) { const m = stations.map((s2) => ({ s: s2, d: dist(ll, [s2.lat, s2.lng]) })).sort((a1, b2) => a1.d - b2.d)[0]; mk = m.d / 1000; o._loc.метро = `${m.s.name}, ${mk.toFixed(1)} км`; }
        else if (o.metro) o._loc.метро = short(o.metro, 80);
        const r = locScore(o, ll, places, plan, stations, mk);
        o._loc.совпадения = r.hits; o._loc.ориентир = r.score; o._o = r.score == null ? -1 : r.score; if (r.x) o._x = 1;
        // ориентир точный: у квартиры есть точка и все места запроса нашлись на карте
        o._prec = !!(ll && plan.types.length && places.filter((x) => x.role === 'anchor' || x.role === 'complex').every((x) => x.ll || x.area));
        o._loc.описание = short(o.about, 250);
      }
      list = list.filter((o) => !o._x);   // ЖК и районы, которые клиент не рассматривает, — не предлагаем вовсе
      list.sort((a1, b2) => b2._o - a1._o);   // сначала лучшие по ориентиру
      locInfo = { виды: plan.types.length ? plan.types.map((t) => ({ anchor: 'привязка', complex: 'предпочтительный ЖК', district: 'предпочтительный район' }[t]) + ' — до ' + plan.w[t]) : ['без определённых критериев'] };
    }
    let who = null, whoErr = '';
    if (st === 'comp') {
      const w = await whoOf(reqText); if (w.error) whoErr = w.error; else who = w;
      if (who) {
        for (const o of list) { const r = compScore(o, who); o._o = r.score; o._hits = r.hits; }
        list.sort((a1, b2) => b2._o - a1._o);
      }
    }
    let wish = null, wishErr = '', budgetUsed = 0;
    if (st === 'flat') {
      const w = await wishOf(reqText); if (w.error) wishErr = w.error; else wish = w;
      if (wish) {
        budgetUsed = +rg.budget || wish.budget || 0;
        for (const o of list) { const r = flatScore(o, wish, budgetUsed); o._o = r.score; o._raw = r.raw; o._hits = r.hits; }
        list.sort((a1, b2) => b2._raw - a1._raw);
      }
    }
    if (st === 'loc') for (const o of list) o._hits = o._loc.совпадения;
    const rest = st === 'loc' || (st === 'comp' && who) || (st === 'flat' && wish) ? list.slice(MAX_CAND).filter((o) => o._o >= 0) : [];   // остальные — по ориентиру, без ИИ
    list = list.slice(0, MAX_CAND);
    const cand = list.map((o) => st === 'loc' ? o._loc : st === 'comp' ? { ...compOf(o, who), ...(o._hits ? { совпадения: o._hits, ориентир: o._o } : {}) } : { ...flatOf(o), ...(o._hits ? { совпадения: o._hits, ориентир: o._o } : {}) });
    const subject = { запрос_клиента: reqText };
    const budget = +rg.budget || 0;
    if (st === 'flat' && budget) subject.бюджет = budget;
    if (st === 'flat' && wish) subject.пожелания = { бюджет: budgetUsed || 'не назван', комнатность: wish.rooms.length ? wish.rooms : 'не сказано', ремонт: { any: 'не сказано', cosmetic: 'хотя бы косметический', euro: 'евро или дизайнерский', design: 'дизайнерский' }[wish.repair],
      нужно: wish.need.map((k) => NEED[k][1]), площадь_от: wish.areaMin || 'не сказано', ...(wish.other ? { другое: wish.other } : {}) };
    if (st === 'comp' && who) subject.состав = { кто: who.who || 'не сказано', человек: who.people ?? 'не сказано', дети: who.kids ? (who.kidsN ? who.kidsN + ' реб.' : 'есть') : 'нет', животные: who.pets ? (who.petsWhat || 'есть') : 'нет' };
    // Места: точка или улица — с тем, что нашлось на карте; район — сравнить с «район» квартиры; остальное — по описанию
    if (st === 'loc' && places) {
      const RL = { anchor: 'привязка', metro: 'привязка: любое метро', center: 'привязка: центр', complex: 'предпочтительный ЖК', nocomplex: 'клиент не рассматривает этот ЖК', district: 'предпочтительный район', exclude: 'не рассматривает район', other: 'не на карте — смотри описание' };
      subject.расположение = { ...locInfo, места: places.map((x) => ({ место: x.name, вид: RL[x.role] || x.role, ...(x.district ? { район: x.district } : {}), ...(x.walk ? { пешком: true } : {}),
        ...(x.role === 'anchor' || x.role === 'complex' ? { на_карте: x.ll ? (x.found || x.query) + (x.how === 'примерно' ? ' (примерно)' : '') : 'не нашлось' } : {}) })) };
    }
    const sys = promptOf(st) + '\n\nЗадача: оцени КАЖДУЮ квартиру из списка только по этому разделу: баллы 0–100 и одна короткая фраза на русском для риелтора — чем квартира подходит или не подходит (без чисел баллов и штрафов, без слов «ориентир» и «CRM»; разницу с бюджетом пиши в рублях, а не в процентах — «дороже бюджета на 5 000 ₽»). Ничего не выдумывай: опирайся только на данные.';
    const batches = []; for (let i = 0; i < cand.length; i += BATCH) batches.push(cand.slice(i, i + BATCH));
    tick('start', st, batches.length);
    const outs = await Promise.all(batches.map((bt) => ai(sys, { клиент: subject, квартиры: bt }, SCORE_SCHEMA).then((x) => { tick('batch', st); return x; })));
    const err = outs.find((o) => o.error);
    // ИИ отвечает id числом — сверяем как строки (id в пуле Марты может быть и строкой из цифр)
    const known = new Map(cand.map((x) => [String(x.id), x.id]));
    const items = outs.flatMap((o) => (o.out && o.out.items) || []).filter((i) => known.has(String(i.id)))
      .map((i) => ({ id: known.get(String(i.id)), score: Math.max(0, Math.min(100, i.score | 0)), why: short(i.why, 220) }));
    if (st === 'loc') {
      // ИИ не может «перебить» точный ориентир по карте вверх (только уточнить в пределах 20 баллов),
      // и не ставит высокий балл, когда сам пишет, что место не совпадает
      const ob = new Map(list.map((o) => [o.id, o]));
      for (const it of items) {
        const o = ob.get(it.id);
        if (o && o._prec && o._o >= 0) it.score = Math.min(it.score, o._o + 20);
        if (it.score > 35 && LOC_MISS.test(low(it.why))) it.score = 35;
      }
    }
    if (items.length) for (const o of rest) items.push({ id: o.id, score: o._o, why: short(noPts((o._hits || []).join('; ')), 220) });
    // «Состав»: у клиента нет детей / животных — фразы о них из комментария убираем
    if (st === 'comp' && who && (!who.kids || !who.pets)) {
      const bad = new RegExp([!who.kids ? '(дет|ребен|ребён|малыш)' : '', !who.pets ? PET_W : ''].filter(Boolean).join('|'), 'i');
      for (const it of items) { const parts = String(it.why || '').split(/;\s*|(?<=\.)\s+(?=[А-ЯЁA-Z])/).filter((x) => x && !bad.test(low(x))); it.why = parts.map((x) => x.replace(/[;\s]+$/, '')).join('; ').trim() || 'по составу подходит'; }
    }
    const rawOf = new Map(list.concat(rest).map((o) => [o.id, o._raw ?? 0]));
    items.sort((a, b2) => b2.score - a.score || (rawOf.get(b2.id) || 0) - (rawOf.get(a.id) || 0));
    if (!items.length && err) return { failed: 'ИИ не ответил: ' + err.error, aiError: err.error, items: [] };
    return { stage: st, items, inRange, evaluated: cand.length, aiError: err ? err.error : null,
      ...(st === 'comp' ? { who, whoErr } : {}),
      ...(st === 'flat' ? { wish: wish && { ...wish, budget: budgetUsed || null, needL: wish.need.map((k) => NEED[k][1]) }, wishErr } : {}),
      // линии улиц (line) не отдаём — они большие
      ...(places ? { places: places.map((x) => ({ name: x.name, kind: x.role, role: x.role, district: x.district, found: x.found, how: x.how, ll: x.ll, label: x.label || (x.found ? x.found.split(/,| · /)[0] : x.name), ok: x.role === 'metro' ? true : !!x.ll || !['anchor', 'complex'].includes(x.role) })), placesErr, noLoc: !placesErr && !places.some((x) => x.role !== 'other') } : {}) };
  }

  // Итог (mCombine): процент — среднее расположения, состава и квартиры; меньше 50% — не показываем,
  // и если хоть по одному разделу меньше 40 баллов (или раздел не оценён); не больше 50 лучших
  function combine(ch) {
    const ids = new Set(), by = {};
    ['loc', 'comp', 'flat'].forEach((st) => { const r = ch[st]; if (r) { by[st] = new Map(r.items.map((i) => [i.id, i])); r.items.forEach((i) => ids.add(i.id)); } });
    const out = [];
    ids.forEach((id) => {
      const parts = {}, whys = {};
      ['loc', 'comp', 'flat'].forEach((st) => { const x = by[st] && by[st].get(id); parts[st] = x ? x.score : null; if (x && x.why) whys[st] = x.why; });
      const sum = ['loc', 'comp', 'flat'].reduce((s, k) => s + (parts[k] || 0), 0);
      const weak = ['loc', 'comp', 'flat'].some((k) => parts[k] == null || parts[k] < M_PART);
      const sc = Math.round(sum / 3); if (sc > M_MIN && !weak) out.push({ id, score: sc, parts, whys });
    });
    return out.sort((a, b) => b.score - a.score);   // без ограничения по количеству: показываем все, что подошли
  }

  // ---------- Подбор целиком (mStageAll) ----------
  async function run(text, { budget, onProgress, pool, note } = {}) {
    const t0 = Date.now(), use = { calls: 0, prompt_tokens: 0, completion_tokens: 0 };
    // доля готовности 0…1: карта мест, расположение (пачки ИИ), затем состав и квартира вместе
    const pr = { f: 0, tot: {}, done: {} }, set = (f) => { if (f > pr.f) { pr.f = f; if (onProgress) onProgress(Math.min(0.99, f)); } };
    use.step = (ev, st, n) => {
      if (ev === 'places') set(0.12); else if (ev === 'geo') set(0.2);
      else if (ev === 'start') { pr.tot[st] = n || 1; pr.done[st] = 0; if (st === 'loc') set(0.24); else set(0.62); }
      else if (ev === 'batch') { pr.done[st]++; if (st === 'loc') set(0.24 + 0.36 * pr.done.loc / pr.tot.loc);
        else { const t = (pr.tot.comp || 1) + (pr.tot.flat || 1), d = (pr.done.comp || 0) + (pr.done.flat || 0); set(0.62 + 0.36 * d / t); } }
    };
    set(0.04);
    const reqText = short(text, 1500);
    if (!reqText) return { ok: false, error: M_NEED };
    const rg = rangeOf(reqText, budget);   // бюджет и комнаты — только из требований, комментарии их не сбивают
    const aiText = note ? short(reqText.replace(/[.\s]+$/, '') + '. ' + note, 2600) : reqText;
    if (!(rg && rg.budget && rg.rooms.length)) return { ok: false, error: M_NEED };
    if (!String(settings().openaiKey || '').trim()) return { ok: false, error: NO_KEY };
    const stations = ((getStations && getStations()) || []).filter((s) => s && s.name && Number.isFinite(+s.lat) && Number.isFinite(+s.lng)).map((s) => ({ ...s, lat: +s.lat, lng: +s.lng }));
    const all = (pool || (getPool && getPool()) || []).filter((o) => o && o.id != null);
    // квартиры диапазона, свежие первыми (для расположения сервер сам поставит ближайшие)
    const objs = all.filter((o) => mInRange(o, rg)).sort((a, b) => oTime(b) - oTime(a));
    if (!objs.length) return { ok: false, error: NO_FLATS };
    return ALS.run(use, async () => {
      const loc = await stage('loc', aiText, objs, rg, stations);
      if (loc.failed) return { ok: false, error: loc.failed };
      const by = new Map(objs.map((o) => [o.id, o]));
      const objs2 = loc.items.map((i) => by.get(i.id)).filter(Boolean);
      const [comp, flat] = await Promise.all(['comp', 'flat'].map((st) => stage(st, aiText, objs2, rg, stations)));
      const bad = [comp, flat].find((x) => x.failed);
      if (bad) return { ok: false, error: bad.failed };
      return {
        ok: true, range: { ...rg, span: mRoomSpan(rg) }, inRange: loc.inRange, evaluated: loc.evaluated,
        items: combine({ loc, comp, flat }),
        places: loc.places || [], placesErr: loc.placesErr || '', noLoc: !!loc.noLoc,
        who: comp.who || null, whoErr: comp.whoErr || '', wish: flat.wish || null, wishErr: flat.wishErr || '',
        aiError: loc.aiError || comp.aiError || flat.aiError || null,
        notFound: (loc.places || []).filter((p) => !p.ok).map((p) => p.name),
        ms: Date.now() - t0, ai: { ...use },
      };
    });
  }

  // комментарий риелтора о клиенте («не предлагать ЖК Арт-Сити»): какие из уже подобранных квартир он исключает.
  // Одна короткая проверка ИИ (разбор мест), без пересбора подборки
  async function excluded(text, ids, { pool } = {}) {
    const all = (pool || (getPool && getPool()) || []), want = new Set(ids), objs = all.filter((o) => want.has(o.id));
    if (!objs.length || !String(settings().openaiKey || '').trim()) return { ids: [], places: [] };
    const stations = ((getStations && getStations()) || []).filter((s) => s && s.name && Number.isFinite(+s.lat) && Number.isFinite(+s.lng)).map((s) => ({ ...s, lat: +s.lat, lng: +s.lng }));
    const use = { calls: 0, prompt_tokens: 0, completion_tokens: 0 };
    return ALS.run(use, async () => {
      const p = await placesOf(short(text, 1500), stations, all);
      const ex = (p.list || []).filter((x) => x.role === 'nocomplex' || x.role === 'exclude');
      if (!ex.length) return { ids: [], places: [] };
      const out = [];
      for (const o of objs) { const ll = llNum(o.lat) != null && llNum(o.lng) != null ? [+o.lat, +o.lng] : null; if (locScore(o, ll, ex, { types: [] }, stations, null).x) out.push(o.id); }
      return { ids: out, places: ex.map((x) => x.role === 'nocomplex' ? 'ЖК ' + String(x.name).replace(/^\s*(жк|жилой комплекс)\s*/i, '').replace(/[«»"]/g, '') : x.district + ' район') };
    });
  }

  return { DEF_PROMPTS: { ...DEF }, LADDER: [...LADDER], rangeOf, run, excluded, geoStatus: () => GEO.status() };
};
