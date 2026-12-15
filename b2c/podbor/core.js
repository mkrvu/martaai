'use strict';
// Марта — подбор квартир. Эталонная реализация, перенесённая из CRM «Адреса» (app/src/matchstage.js — разделы ИИ,
// app/public/app.js — «Диапазон» и итог). Код разделов — дословно из CRM; убраны только база данных, Express и лимиты.
//
//   const marta = require('./core')({ openaiKey, apiBase, model, geo: require('./geo'), stations });
//   const res = await marta.run({ text: 'запрос клиента', budget: 45000 /* необязательно */ }, flats);
//
// flats — квартиры из CRM агентства: { id, addr, rooms, price, deposit, ku, about, whom, cd: {...}, lat, lng, metro, date }
// (поля описаны в README.md). Зависимости:
//   - OpenAI Chat Completions (через посредника — «Адрес API», как у Марты в CRM), ответы строго по JSON-схеме;
//   - Photon (геокодер OpenStreetMap, https://photon.komoot.io) — найти места из запроса и дома на карте (модуль geo.js);
//   - станции метро города с координатами (для Казани — stations.js, для других — из OpenStreetMap).
// Город задаётся в createMarta({ city: { name, in, center, radius, districts, stations } }); без city — Казань, как в CRM.
const PR = require('./prompts');
const API = 'https://api.openai.com/v1';
const KZN0 = [55.7963, 49.1088];
const MAX_CAND = 60, BATCH = 30;   // сколько квартир смотрит ИИ за один раз (самые близкие / самые свежие)
const STAGES = { loc: 'Расположение', comp: 'Состав', flat: 'Квартира' };
const M_MIN = 50, M_TOP = 50, M_PART = 40;   // итог: показываем > 50%, каждый раздел ≥ 40, не больше 50 квартир

// ---------- Диапазон (в CRM — в интерфейсе, app/public/app.js; здесь дословно) ----------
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

// Диапазон клиента — сам по бюджету и комнатности (бюджет: из карточки клиента, иначе из текста запроса)
function autoRange(text, cardBudget) {
  const budget = (+cardBudget) || mBudgetOf(text) || null; let rooms = mRoomsOf(text), dn = 1, up = 1, people = null;
  // комнатность не названа — по составу (уже со ступенью вверх, без −1)
  if (!rooms.length) { people = mPeopleOf(text); if (people) { rooms = mRoomsByPeople(people); dn = 0; up = 0; } }
  if (!budget && !rooms.length) return null;
  let min = 0, max = 0; if (budget) { const b = mBand(budget); min = b[1] ? Math.round(budget * (1 + b[1] / 100)) : 0; max = Math.round(budget * (1 + b[2] / 100)); }
  return { budget, min, max, rooms, dn, up, people };
}

module.exports = function createMarta({ openaiKey, apiBase, model, geo, stations = [], prompts = {}, city = null, log = () => {} } = {}) {
  // ---------- Город: центр, радиус поиска на карте, районы, промпты ----------
  const CITY = (city && city.name) || 'Казань', KZN = (city && city.center) || KZN0, RADIUS = (city && city.radius) || 40000;
  const IS_KZN = /^казань$/i.test(CITY);
  const { DEF, PLACES_SYS, WHO_SYS, WISH_SYS, TASK, KNOWLEDGE, DISTRICTS } = PR.forCity({ name: CITY, in: (city && city.in) || (IS_KZN ? 'в Казани' : 'в городе ' + CITY), districts: (city && city.districts) || [] });
  const cityStem = CITY.toLowerCase().replace(/ё/g, 'е').replace(/[^а-яa-z-]/g, '').replace(/(ь|а|я|о|е|ы|и|й)$/, '').slice(0, 8);
  const inCity = (f) => (cityStem.length >= 3 && String(f.city || '').toLowerCase().replace(/ё/g, 'е').includes(cityStem)) || (f.ll && dist(f.ll, KZN) < RADIUS * 0.6);
  const ADDR_SKIP = new RegExp('^(россия|республика|область|край|автономн|.*\\s(область|край|округ)$|' + (cityStem || 'казан') + '|г\\.?\\s*' + (cityStem || 'казан') + '|татарстан)', 'i');
  const promptOf = (st) => prompts[st] || DEF[st];
  async function ai(sys, user, schema, timeout = 60000) {
    if (!openaiKey) return { error: 'Не задан ключ OpenAI' };
    const base = String(apiBase || API).replace(/\/+$/, '');
    const body = { model: model || 'gpt-5.4-mini', messages: [{ role: 'system', content: KNOWLEDGE ? sys + '\n\n' + KNOWLEDGE : sys }, { role: 'user', content: JSON.stringify(user) }],
      response_format: { type: 'json_schema', json_schema: { name: 'out', strict: true, schema } } };
    try {
      const r = await fetch(base + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + openaiKey }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return { error: (d.error && d.error.message) || 'HTTP ' + r.status };
      return { out: JSON.parse(d.choices[0].message.content) };
    } catch (e) { return { error: e.message }; }
  }

  // ======== ниже — код CRM без изменений (app/src/matchstage.js) ========
  const short = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
  // Пояснение для риелтора — без методики: убираем «→ 80», «−20», «+12», «−60%»
  const noPts = (t) => String(t || '').replace(/\s*→\s*-?\d+/g, '').replace(/\s+[−-]\d+%?(?=[;,.)]|\s|$)/g, '').replace(/\s+\+\d+%?(?=[;,.)]|\s|$)/g, '').replace(/\s+;/g, ';').trim();
  const low = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');
  const dist = (a, b) => Math.hypot((a[0] - b[0]) * 111000, (a[1] - b[1]) * 111000 * Math.cos(a[0] * Math.PI / 180));


  // ---------- Места из запроса → точки на карте ----------
  // ИИ раскладывает расположение из запроса по видам: привязки (конкретные места, любое метро, центр), предпочтительные ЖК,
  // предпочтительные районы, «кроме района». Точки ищем в OpenStreetMap (Photon) рядом с примерными координатами ИИ
  const PLACES_SCHEMA = { type: 'object', additionalProperties: false, required: ['places'], properties: { places: { type: 'array', items: { type: 'object', additionalProperties: false,
    required: ['name', 'role', 'except', 'aliases', 'cat', 'district', 'walk', 'query', 'address', 'lat', 'lng'], properties: { name: { type: 'string' }, role: { type: 'string', enum: ['anchor', 'metro', 'center', 'complex', 'district', 'exclude', 'other'] },
      aliases: { type: 'array', items: { type: 'string' } }, except: { type: 'array', items: { type: 'string' } }, cat: { type: 'string', enum: ['house', 'mall', 'complex', 'school', 'kindergarten', 'university', 'hospital', 'park', 'street', 'metro', 'work', 'other'] }, address: { type: 'string' },
      district: { type: 'string' }, walk: { type: 'boolean' }, query: { type: 'string' }, lat: { type: ['number', 'null'] }, lng: { type: ['number', 'null'] } } } } } };
  const geoMemo = new Map();
  async function photon(text, near, limit = 8, lines = false) {
    const k = text + '|' + (near || []).join(',') + '|' + limit + (lines ? '|lines' : '');
    if (geoMemo.has(k)) return geoMemo.get(k);
    let out = [];
    try {
      const d = await geo.search({ q: text, limit: String(limit), lat: String((near || KZN)[0]), lon: String((near || KZN)[1]), ...(lines ? { lines: '1' } : {}) }, { prio: 'mid', timeout: 7000 });
      out = ((d && d.features) || []).map((f) => { const p = f.properties || {}, [x, y] = (f.geometry && f.geometry.coordinates) || [];
        return { lines: p.lines || null, ll: [y, x], name: p.name || '', addr: [p.street, p.housenumber].filter(Boolean).join(', '), city: p.city || p.county || '', key: p.osm_key || '', val: p.osm_value || '', house: !!p.housenumber, hn: p.housenumber || '', street: p.street || '', ext: p.extent || null }; })
        .filter((f) => f.ll[0] != null && dist(f.ll, KZN) < RADIUS);   // город и пригороды
    } catch (e) { return []; }   // сбой поиска не запоминаем
    if (geoMemo.size > 500) geoMemo.clear();
    geoMemo.set(k, out);
    return out;
  }
  const normD = (x) => low(x).replace(/[^а-я]/g, '').replace(/^(район|рн)/, '').replace(/(район|рн)$/, '');
  const canonD = (x) => DISTRICTS.length ? DISTRICTS.find((d) => normD(d) === normD(x)) || '' : short(String(x || '').replace(/(^|\s)(район|р-н)(\s|$)/gi, ' ').trim(), 60);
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
    // настоящая линия улицы по точкам (Nominatim); если её нет — как раньше, по границам частей улицы
    const okSt = (f) => f.key === 'highway' && !/bus_stop|platform/.test(f.val) && inCity(f) && sameStreet(f.name, core) && streetCore(f.name).length === core.length;
    for (const t of [...new Set([name, core.join(' ') + ' улица'])]) for (const f of await photon(t, null, 40, true)) {
      if (okSt(f) && f.lines) for (const l of f.lines) if (l.length > 1) segs.push(l.map(([x, y]) => [y, x]));
    }
    if (segs.length) { const u = new Map(segs.map((x) => [x.map((p) => p.map((v) => v.toFixed(5)).join(',')).join(';'), x])); return { core, segs: [...u.values()] }; }
    for (const t of [...new Set([name, core.join(' ') + ' улица'])]) for (const f of await photon(t, null, 40)) {
      if (f.key !== 'highway' || /bus_stop|platform/.test(f.val) || !inCity(f) || !sameStreet(f.name, core) || streetCore(f.name).length !== core.length) continue;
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
    const parts = String(addr || '').split(',').map((x) => x.trim()).filter((x) => x && !ADDR_SKIP.test(x));
    for (let i = 0; i < parts.length; i++) { const m = parts[i].match(/^(?:д\.?|дом)?\s*(\d+\s*[а-яА-Я]?(?:\s*(?:к|корп|с|стр)\.?\s*\d+)?)$/); if (m && i > 0) return { street: parts[i - 1], hn: m[1] }; const m2 = parts[i].match(/^(.*\D)\s+(\d+\s*[а-яА-Я]?(?:\s*к\s*\d+)?)$/); if (m2 && streetCore(m2[1]).length) return { street: m2[1], hn: m2[2] }; }
    return null;
  }
  async function houseOf(address) {
    const m = String(address).match(/^(.*?)[,\s]+(?:д\.?\s*)?(\d+\s*[а-яА-Я]?(?:\s*(?:к|корп)\.?\s*\d+)?)\s*$/); if (!m) return null;
    const core = streetCore(m[1]), hn = m[2];
    const all = (await photon(m[1] + ' ' + hn + ' ' + CITY, null, 15)).filter((f) => f.house && inCity(f) && sameStreet(f.street, core) && sameHouse(f.hn, hn));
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
    for (const t of [...new Set(raw.filter(Boolean))].slice(0, 4)) for (const v of [t, 'жилой комплекс ' + t, t + ' ' + CITY]) for (const f of await photon(v, null, 10)) {
      if (!inCity(f)) continue;
      const nm = flat1(f.name); if (!aliases.some((a) => nm.includes(a))) continue;
      if (/bus_stop|platform/.test(f.val) || f.key === 'highway' || !(CAT_OSM.complex(f) || /жилой комплекс|(^|\s)жк(\s|$)/i.test(f.name))) continue;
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
    return { boxes, pts, houses, ll, how: how.join(' · '), onMap: !!named };
  }
  async function placesOf(text, stations, pool = []) {
    const r = await ai(PLACES_SYS, { запрос: text }, PLACES_SCHEMA, 30000);
    // ИИ иногда принимает улицу без слова «улица» за ЖК или место («Зур урам»). Если такого ЖК/места на карте нет,
    // а улица с таким названием в Казани есть — привязываем к улице целиком. ЖК, который клиент прямо назвал «ЖК …», не трогаем
    const saidJk = (nm) => { const w = words(jkCore(nm || ''))[0]; return !!w && new RegExp('(жк|жилой комплекс|жилом комплексе|комплекс[а-я]*)[^а-яa-z0-9]{1,4}' + w, 'i').test(low(text)); };
    const asStreet = async (item) => {
      if (saidJk(item.name) || saidJk(item.query)) return false;
      const ln = await streetLine(item.query || item.name);
      if (!ln) return false;
      delete item.area; delete item.aliases;
      item.cat = 'street'; item.role = 'anchor'; item.line = ln.segs; item.street = ln.core; item.ll = ln.segs[Math.floor(ln.segs.length / 2)][1] || ln.segs[0][0];
      item.found = (item.query || item.name) + ` (вся улица, ${ln.segs.length} уч.)`; item.label = item.query || item.name; item.how = 'карта';
      return true;
    };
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
      if (p.role === 'complex' || (p.role === 'anchor' && cat === 'complex')) {
        item.aliases = jkAliases(item, p.aliases);
        const ar = await complexArea(item, item.aliases, [item.query, item.name, ...(p.aliases || [])].map((x) => jkCore(x || '')), pool);
        if ((!ar || !ar.onMap) && await asStreet(item)) { list.push(item); continue; }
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
        const approx = p.lat != null && p.lng != null && dist([p.lat, p.lng], KZN) < RADIUS ? [p.lat, p.lng] : null;
        // адрес места (если ИИ его знает) — самая надёжная подсказка
        let addrLL = null, addrF = null;
        if (item.address) { addrF = (await photon(item.address + ', ' + CITY, null)).find((f) => f.house || f.key === 'highway'); if (addrF) addrLL = addrF.ll; }
        const core = coreName(item.query) || coreName(item.name);
        // ищем по-разному и выбираем лучшее: название совпадает, тип объекта тот же (ТЦ — торговый центр, ЖК — жилой квартал), рядом с адресом
        const seen = new Map();
        for (const t of [...new Set([core, item.query, item.name, core + ' ' + CITY])].filter((x) => x && x.length > 1)) for (const f of await photon(t, addrLL || approx)) seen.set(f.ll.join(',') + f.name, f);
        const nameOff = (f) => { if (!core || !f.name) return false; const nm = coreName(f.name), cw = words(core), nw = words(f.name); return !(nm === core || (cw.length && cw.every((w) => nw.includes(w))) || nm.includes(core)); };
        const ranked = [...seen.values()].filter((f) => !nameOff(f)).map((f) => ({ f, sc: rankPlace(f, core, cat, approx, addrLL) })).sort((a1, b1) => b1.sc - a1.sc);
        const best = ranked[0] && ranked[0].sc >= 3 ? ranked[0].f : null;
        if (best && best.key === 'highway' && await asStreet(item)) { list.push(item); continue; }
        if (best) { item.ll = best.ll; item.found = [best.name, best.addr].filter(Boolean).join(', '); item.how = 'карта'; }
        else if ((cat === 'other' || cat === 'work') && await asStreet(item)) { list.push(item); continue; }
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
    let cpt = IS_KZN ? stations.filter((x) => /тукая|кремл/i.test(x.name)) : [], zpt = IS_KZN ? stations.filter((x) => CZ_NAMES.some((n) => low(x.name).includes(n))) : [];
    if (!cpt.length) cpt = [{ name: 'центр', lat: KZN[0], lng: KZN[1] }];
    return { types, w, cpt, zpt };
  }
  function locScore(o, ll, places, plan, stations, metroKm) {
    const hits = [], dk = (p) => dist(ll, p) / 1000;
    const fd = normD(district(o)) || '', txt = low(o.addr + ' ' + o.about);
    for (const x of places.filter((y) => y.role === 'exclude')) if (fd && fd === normD(x.district)) return { score: 0, hits: [`район ${x.district} — клиент его не рассматривает`] };
    if (!plan.types.length) {
      const sc = metroKm == null ? 85 : metroKm <= 1 ? 100 : metroKm <= 2 ? 92 : 85;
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
        take(plan.w.anchor * Math.max(curve(CENTER, dc), curve(CZONE, dz)), `привязка «центр»: ${dc.toFixed(1)} км до ${IS_KZN ? 'пл. Тукая' : 'центра'}${dz < dc ? `, ${dz.toFixed(1)} км до быстрой до центра станции` : ''}`);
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
  const district = (o) => (o.cd && o.cd.district) || '';
  // ---------- Состав: кто будет жить ----------
  const WHO_SCHEMA = { type: 'object', additionalProperties: false, required: ['people', 'kids', 'kids_n', 'pets', 'dog', 'cat', 'pets_what', 'young', 'students', 'age', 'who'], properties: {
    young: { type: 'boolean' }, students: { type: 'boolean' }, age: { type: ['integer', 'null'] },
    dog: { type: 'boolean' }, cat: { type: 'boolean' },
    people: { type: ['integer', 'null'] }, kids: { type: 'boolean' }, kids_n: { type: ['integer', 'null'] }, pets: { type: 'boolean' }, pets_what: { type: 'string' }, who: { type: 'string' } } };
  async function whoOf(text) {
    const r = await ai(WHO_SYS, { запрос: text }, WHO_SCHEMA, 30000);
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
  const WISH_SCHEMA = { type: 'object', additionalProperties: false, required: ['budget', 'rooms', 'repair', 'need', 'area_min', 'other'], properties: {
    budget: { type: ['integer', 'null'] }, rooms: { type: 'array', items: { type: 'string' } }, repair: { type: 'string', enum: ['any', 'cosmetic', 'euro', 'design'] },
    need: { type: 'array', items: { type: 'string' } }, area_min: { type: ['integer', 'null'] }, other: { type: 'string' } } };
  async function wishOf(text) {
    const r = await ai(WISH_SYS, { запрос: text }, WISH_SCHEMA, 30000);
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
  // ======== конец кода CRM ========

  // ---------- Один раздел (как POST /api/match/stage в CRM) ----------
  // list — квартиры, уже прошедшие «Диапазон»; pool — все квартиры (для поиска ЖК по нашим квартирам)
  async function stage(st, reqText, range, list, pool) {
    list = list.map((o) => ({ ...o }));
    const rg = range || {};
    let places = null, placesErr = '', locInfo = null;
    if (st === 'loc') {
      const p = await placesOf(reqText, stations, pool); places = p.list; placesErr = p.error || '';
      // квартиры без точки — ищем по адресу
      let geoLeft = 20; for (const o of list) if (o.lat == null && o.addr && geoLeft-- > 0) { const f = (await photon(o.addr, null))[0]; if (f) { o.lat = f.ll[0]; o.lng = f.ll[1]; } }
      const plan = locPlan(places, stations);
      for (const o of list) {
        const ll = o.lat != null && o.lng != null ? [+o.lat, +o.lng] : null;
        o._loc = { id: o.id, адрес: short(o.addr, 200), район: district(o) || 'не указан — определи по адресу' };
        let mk = null;
        if (ll && stations.length) { const m = stations.map((s2) => ({ s: s2, d: dist(ll, [s2.lat, s2.lng]) })).sort((a1, b2) => a1.d - b2.d)[0]; mk = m.d / 1000; o._loc.метро = `${m.s.name}, ${mk.toFixed(1)} км`; }
        else if (o.metro) o._loc.метро = short(o.metro, 80);
        const r = locScore(o, ll, places, plan, stations, mk);
        o._loc.совпадения = r.hits; o._loc.ориентир = r.score; o._o = r.score == null ? -1 : r.score;
        o._loc.описание = short(o.about, 250);
      }
      list.sort((a1, b2) => b2._o - a1._o);
      locInfo = { виды: plan.types.length ? plan.types.map((t) => ({ anchor: 'привязка', complex: 'предпочтительный ЖК', district: 'предпочтительный район' }[t]) + ' — до ' + plan.w[t]) : ['без определённых критериев'] };
    }
    let who = null, whoErr = '';
    if (st === 'comp') {
      const w = await whoOf(reqText); if (w.error) whoErr = w.error; else who = w;
      if (who) { for (const o of list) { const r = compScore(o, who); o._o = r.score; o._hits = r.hits; } list.sort((a1, b2) => b2._o - a1._o); }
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
    if (st === 'flat' && rg.budget) subject.бюджет = rg.budget;
    if (st === 'flat' && wish) subject.пожелания = { бюджет: budgetUsed || 'не назван', комнатность: wish.rooms.length ? wish.rooms : 'не сказано', ремонт: { any: 'не сказано', cosmetic: 'хотя бы косметический', euro: 'евро или дизайнерский', design: 'дизайнерский' }[wish.repair],
      нужно: wish.need.map((k) => NEED[k][1]), площадь_от: wish.areaMin || 'не сказано', ...(wish.other ? { другое: wish.other } : {}) };
    if (st === 'comp' && who) subject.состав = { кто: who.who || 'не сказано', человек: who.people ?? 'не сказано', дети: who.kids ? (who.kidsN ? who.kidsN + ' реб.' : 'есть') : 'нет', животные: who.pets ? (who.petsWhat || 'есть') : 'нет' };
    if (st === 'loc' && places) {
      const RL = { anchor: 'привязка', metro: 'привязка: любое метро', center: 'привязка: центр', complex: 'предпочтительный ЖК', district: 'предпочтительный район', exclude: 'не рассматривает район', other: 'не на карте — смотри описание' };
      subject.расположение = { ...locInfo, места: places.map((x) => ({ место: x.name, вид: RL[x.role] || x.role, ...(x.district ? { район: x.district } : {}), ...(x.walk ? { пешком: true } : {}),
        ...(x.role === 'anchor' || x.role === 'complex' ? { на_карте: x.ll ? (x.found || x.query) + (x.how === 'примерно' ? ' (примерно)' : '') : 'не нашлось' } : {}) })) };
    }
    const sys = promptOf(st) + '\n\n' + TASK;
    const batches = []; for (let i = 0; i < cand.length; i += BATCH) batches.push(cand.slice(i, i + BATCH));
    const outs = await Promise.all(batches.map((bt) => ai(sys, { клиент: subject, квартиры: bt }, SCORE_SCHEMA)));
    const err = outs.find((o) => o.error);
    const known = new Set(cand.map((x) => x.id));
    const items = outs.flatMap((o) => (o.out && o.out.items) || []).filter((i) => known.has(i.id))
      .map((i) => ({ id: i.id, score: Math.max(0, Math.min(100, i.score | 0)), why: short(i.why, 220) }));
    if (items.length) for (const o of rest) items.push({ id: o.id, score: o._o, why: short(noPts((o._hits || []).join('; ')), 220) });
    if (st === 'comp' && who && (!who.kids || !who.pets)) {   // у клиента нет детей / животных — фразы о них убираем
      const bad = new RegExp([!who.kids ? '(дет|ребен|ребён|малыш)' : '', !who.pets ? PET_W : ''].filter(Boolean).join('|'), 'i');
      for (const it of items) { const parts = String(it.why || '').split(/;\s*|(?<=\.)\s+(?=[А-ЯЁA-Z])/).filter((x) => x && !bad.test(low(x))); it.why = parts.map((x) => x.replace(/[;\s]+$/, '')).join('; ').trim() || 'по составу подходит'; }
    }
    const rawOf = new Map(list.concat(rest).map((o) => [o.id, o._raw ?? 0]));
    items.sort((a, b2) => b2.score - a.score || (rawOf.get(b2.id) || 0) - (rawOf.get(a.id) || 0));
    // для проверки: что посчитала CRM (ориентир) по каждой квартире
    const crm = Object.fromEntries(list.concat(rest).map((o) => [o.id, { ориентир: o._o, совпадения: o._hits }]));
    return { stage: st, items, aiError: err ? err.error : null, crm, ...(st === 'comp' ? { who, whoErr } : {}), ...(st === 'flat' ? { wish, wishErr } : {}),
      ...(places ? { places, placesErr, noLoc: !placesErr && !places.some((x) => x.role !== 'other') } : {}) };
  }

  // ---------- Весь подбор (как кнопка «Подобрать» в CRM) ----------
  // req: { text — запрос клиента (в CRM: «Запрос» + «О клиенте» карточки), budget — бюджет из карточки (необязательно) }
  async function run(req, flats) {
    const text = String(req.text || '').replace(/\s+/g, ' ').trim().slice(0, 3000);
    const range = autoRange(text, req.budget);
    if (!range || !range.budget || !range.rooms.length) return { error: 'Укажите в запросе бюджет и комнатность (или кто будет жить) — без них подбор не запускается', range };
    // 1. Диапазон: цена и комнатность; свежие первыми
    const time = (o) => Date.parse(o.date || 0) || 0;
    const inRange = flats.filter((o) => mInRange(o, range)).sort((a, b) => time(b) - time(a));
    if (!inRange.length) return { range, inRange: 0, items: [] };
    // 2. Расположение — по всем квартирам диапазона; 3–4. Состав и Квартира — по тем, кого оценило расположение
    const loc = await stage('loc', text, range, inRange, flats);
    const ids2 = new Set(loc.items.map((i) => i.id));
    const next = inRange.filter((o) => ids2.has(o.id));
    const [comp, flat] = await Promise.all(['comp', 'flat'].map((st) => stage(st, text, range, next, flats)));
    // Итог: среднее трёх разделов; > 50% и каждый раздел ≥ 40; не больше 50 лучших
    const by = { loc: new Map(loc.items.map((i) => [i.id, i])), comp: new Map(comp.items.map((i) => [i.id, i])), flat: new Map(flat.items.map((i) => [i.id, i])) };
    const flatBy = new Map(flats.map((o) => [o.id, o]));
    const items = [];
    for (const id of ids2) {
      const parts = {}, why = {};
      for (const st of ['loc', 'comp', 'flat']) { const x = by[st].get(id); parts[st] = x ? x.score : null; if (x && x.why) why[st] = x.why; }
      if (['loc', 'comp', 'flat'].some((k) => parts[k] == null || parts[k] < M_PART)) continue;
      const score = Math.round((parts.loc + parts.comp + parts.flat) / 3);
      if (score > M_MIN) items.push({ id, score, parts, why, flat: flatBy.get(id) });
    }
    items.sort((a, b) => b.score - a.score);
    return { range, inRange: inRange.length, items: items.slice(0, M_TOP), places: loc.places, placesErr: loc.placesErr, noLoc: loc.noLoc,
      who: comp.who, wish: flat.wish, aiError: loc.aiError || comp.aiError || flat.aiError || null, stages: { loc, comp, flat } };
  }

  // ---------- Быстрый балл без ИИ: новое объявление против уже разобранного запроса ----------
  // saved — то, что вернул run(): { range, places, who, wish }. Те же ориентиры и пороги итога, что в run()
  function quick(saved, o) {
    if (!saved || !saved.range || !mInRange(o, saved.range)) return null;
    const ll = o.lat != null && o.lng != null ? [+o.lat, +o.lng] : null;
    let mk = null;
    if (ll && stations.length) mk = Math.min(...stations.map((s2) => dist(ll, [s2.lat, s2.lng]))) / 1000;
    const places = saved.places || [];
    const L = locScore(o, ll, places, locPlan(places, stations), stations, mk);
    const C = saved.who ? compScore(o, saved.who) : { score: 100, hits: [] };
    const F = saved.wish ? flatScore(o, saved.wish, +saved.range.budget || saved.wish.budget || 0) : { score: 80, hits: [] };
    const parts = { loc: L.score == null ? 50 : L.score, comp: C.score, flat: F.score };
    if (Object.values(parts).some((v) => v < M_PART)) return null;
    const score = Math.round((parts.loc + parts.comp + parts.flat) / 3);
    if (score <= M_MIN) return null;
    const why = { loc: short(noPts(L.hits.join('; ')), 220), comp: short(noPts(C.hits.join('; ')), 220), flat: short(noPts(F.hits.join('; ')), 220) };
    return { id: o.id, score, parts, why, metroKm: mk };
  }

  return { run, stage, quick, placesOf, locPlan, locScore, compScore, flatScore, whoOf, wishOf, petFor, repairOf, city: { name: CITY, center: KZN, radius: RADIUS } };
};
// Чистые функции «Диапазона» — для тестов и для интерфейса мессенджера
Object.assign(module.exports, { autoRange, mBudgetOf, mRoomsOf, mPeopleOf, mRoomSpan, mInRange, mBand, mRoomsByPeople, M_RNG, MSCALE, M_CAP });
