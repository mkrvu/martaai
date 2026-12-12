'use strict';
// Удаление водяного знака площадки (Авито, ЦИАН, Яндекс, Юла) с фото квартиры.
// Перенос photo-clean/app/watermark.py из CRM «Адреса» на чистый JS: без Python, OpenCV и интернета,
// чтобы прод обновлялся как раньше (git pull) и Марта не зависела от CRM.
// Идея: знак стоит в одном месте на всех фото объявления, а сюжет на каждом фото свой. Контуры, которые есть
// на ВСЕХ фото одного размера (нужно ≥3), — это знак. Его прозрачность оцениваем по всем фото и вычитаем;
// непрозрачные места дорисовываем по соседям. Найденный знак запоминается для площадки — по нему чистятся
// квартиры с 1–2 фото. Тяжёлая работа идёт в отдельном потоке (cleanAsync), сервер не подвисает.
const fs = require('fs'), path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { exifOrientation, isJpeg } = require('./thumb');

const DETECT_SIDE = 640;                                   // на каком размере ищем знак
const EDGE_THR = +process.env.WM_EDGE_THR || 0.22;
const MAX_MASK_SHARE = 0.20;                               // «знак» больше 20% кадра — совпадение сюжета, не знак
const MIN_ALPHA_P90 = 0.08;                                // в эталоне была медиана ≥ 0.04: тонкие буквы она отсеивала
const OUT_SIDE = 2560, OUT_Q = 93;                         // как у Telegram для фото: больше он всё равно ужмёт; качество — без заметного пережатия
const OUT_V = 10;                                           // версия очищенных копий (10: Авито — цвет под плотной частью знака от соседей, 9: Авито — запасная модель проверяется и по основной, 8: ЦИАН — и мелкий второй знак, 7: ЦИАН по образцу логотипа, 6: Авито по паре фото) — пересчитываются

// ---------- картинки: RGB по 3 байта ----------
// ЦИАН и часть площадок отдают фото в WebP (иногда PNG). WebP читает libwebp (WebAssembly, vendor/webp) —
// его надо один раз загрузить заранее (webpReady), дальше декодирование синхронное
let webpDec = null;
const webpReady = (async () => {
  try {
    const dir = path.join(__dirname, 'vendor', 'webp'), { pathToFileURL } = require('url');
    const { default: factory } = await import(pathToFileURL(path.join(dir, 'webp_dec.mjs')).href);
    const mod = await WebAssembly.compile(fs.readFileSync(path.join(dir, 'webp_dec.wasm')));
    const M = await factory({ noInitialRun: true, instantiateWasm: (imp, cb) => { WebAssembly.instantiate(mod, imp).then((i) => cb(i)); return {}; } });
    webpDec = (b) => M.decode(b);
  } catch (e) { console.error('водяной знак: WebP недоступен:', e.message); }
})();
const isWebp = (b) => b && b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';
const isPng = (b) => b && b.length > 8 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG';
const isImage = (b) => isJpeg(b) || isWebp(b) || isPng(b);
function rgbaToRgb(data, w, h) { const px = new Uint8Array(w * h * 3); for (let i = 0, j = 0; i < w * h; i++, j += 3) { px[j] = data[i * 4]; px[j + 1] = data[i * 4 + 1]; px[j + 2] = data[i * 4 + 2]; } return { w, h, px }; }
// PNG: 8 бит, серый / RGB / палитра / с прозрачностью (прозрачность отбрасываем), без чересстрочности
function decodePng(buf) {
  const zlib = require('zlib'); let p = 8, w = 0, h = 0, bd = 0, ct = 0, il = 0, pal = null; const idat = [];
  while (p + 8 <= buf.length) {
    const n = buf.readUInt32BE(p), t = buf.toString('latin1', p + 4, p + 8), d = buf.subarray(p + 8, p + 8 + n); p += 12 + n;
    if (t === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); bd = d[8]; ct = d[9]; il = d[12]; } else if (t === 'PLTE') pal = d; else if (t === 'IDAT') idat.push(d); else if (t === 'IEND') break;
  }
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  if (!w || !h || bd !== 8 || il || !ch || w * h > 60e6 || (ct === 3 && !pal)) return null;
  const raw = zlib.inflateSync(Buffer.concat(idat)), st = w * ch, cur = new Uint8Array(st), prev = new Uint8Array(st), px = new Uint8Array(w * h * 3);
  for (let y = 0, q = 0; y < h; y++) {
    const f = raw[q++];
    for (let x = 0; x < st; x++) {
      const v = raw[q++], a = x >= ch ? cur[x - ch] : 0, b = prev[x], c = x >= ch ? prev[x - ch] : 0;
      let r = v; if (f === 1) r += a; else if (f === 2) r += b; else if (f === 3) r += (a + b) >> 1; else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); r += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = r & 255;
    }
    for (let x = 0; x < w; x++) { const o = (y * w + x) * 3, s = x * ch;
      if (ct === 3) { const k = cur[s] * 3; px[o] = pal[k]; px[o + 1] = pal[k + 1]; px[o + 2] = pal[k + 2]; }
      else if (ch <= 2) px[o] = px[o + 1] = px[o + 2] = cur[s];
      else { px[o] = cur[s]; px[o + 1] = cur[s + 1]; px[o + 2] = cur[s + 2]; } }
    prev.set(cur);
  }
  return { w, h, px };
}
function decodeImg(buf) {
  if (isWebp(buf)) { if (!webpDec) return null; try { const r = webpDec(buf); return r && r.width ? rgbaToRgb(r.data, r.width, r.height) : null; } catch { return null; } }
  if (isPng(buf)) { try { return decodePng(buf); } catch { return null; } }
  if (!isJpeg(buf)) return null;
  const decode = require('./vendor/jpeg-js/decoder.js');
  let d; try { d = decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 60, maxMemoryUsageInMB: 500 }); } catch { return null; }
  const w = d.width, h = d.height; if (!w || !h) return null;
  const o = exifOrientation(buf), sw = o >= 5 && o <= 8, W = sw ? h : w, H = sw ? w : h, px = new Uint8Array(W * H * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let X = x, Y = y;
    switch (o) { case 2: X = w - 1 - x; break; case 3: X = w - 1 - x; Y = h - 1 - y; break; case 4: Y = h - 1 - y; break;
      case 5: X = y; Y = x; break; case 6: X = h - 1 - y; Y = x; break; case 7: X = h - 1 - y; Y = w - 1 - x; break; case 8: X = y; Y = w - 1 - x; break; }
    const s = (y * w + x) * 4, t = (Y * W + X) * 3; px[t] = d.data[s]; px[t + 1] = d.data[s + 1]; px[t + 2] = d.data[s + 2];
  }
  return { w: W, h: H, px };
}
function encodeImg(img, side = OUT_SIDE, q = OUT_Q) {
  const encode = require('./vendor/jpeg-js/encoder.js');
  const k = Math.min(1, side / Math.max(img.w, img.h)), dw = Math.max(1, Math.round(img.w * k)), dh = Math.max(1, Math.round(img.h * k));
  const src = k < 1 ? resizeArea(img.px, img.w, img.h, dw, dh, 3) : img.px, rgba = Buffer.alloc(dw * dh * 4);
  for (let i = 0, j = 0; i < dw * dh; i++, j += 3) { rgba[i * 4] = src[j]; rgba[i * 4 + 1] = src[j + 1]; rgba[i * 4 + 2] = src[j + 2]; rgba[i * 4 + 3] = 255; }
  return Buffer.from(encode({ data: rgba, width: dw, height: dh }, q).data);
}

// уменьшение «по площади» с долями пикселя (как INTER_AREA в OpenCV), по осям отдельно
function areaW(sn, dn) {
  const f = sn / dn, out = [];
  for (let d = 0; d < dn; d++) { const a = d * f, b = a + f, ws = []; for (let s = Math.floor(a); s < Math.min(sn, Math.ceil(b)); s++) { const v = Math.min(b, s + 1) - Math.max(a, s); if (v > 1e-6) ws.push(s, v / f); } out.push(ws); }
  return out;
}
function resizeArea(src, sw, sh, dw, dh, ch) {
  const wx = areaW(sw, dw), wy = areaW(sh, dh), tmp = new Float32Array(dw * sh * ch), out = ch === 3 ? new Uint8Array(dw * dh * 3) : new Float32Array(dw * dh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < dw; x++) { const ws = wx[x]; for (let c = 0; c < ch; c++) { let v = 0; for (let k = 0; k < ws.length; k += 2) v += src[(y * sw + ws[k]) * ch + c] * ws[k + 1]; tmp[(y * dw + x) * ch + c] = v; } }
  for (let y = 0; y < dh; y++) { const ws = wy[y]; for (let x = 0; x < dw; x++) for (let c = 0; c < ch; c++) { let v = 0; for (let k = 0; k < ws.length; k += 2) v += tmp[(ws[k] * dw + x) * ch + c] * ws[k + 1]; out[(y * dw + x) * ch + c] = ch === 3 ? Math.max(0, Math.min(255, Math.round(v))) : v; } }
  return out;
}
const gray = (img) => { const g = new Float32Array(img.w * img.h); for (let i = 0, j = 0; i < g.length; i++, j += 3) g[i] = 0.299 * img.px[j] + 0.587 * img.px[j + 1] + 0.114 * img.px[j + 2]; return g; };
const refl = (i, n) => i < 0 ? Math.min(n - 1, -i) : i >= n ? Math.max(0, 2 * n - 2 - i) : i;   // как BORDER_REFLECT_101

function percentile(arr, p) {   // линейная интерполяция, как numpy
  const a = Float32Array.from(arr).sort(), r = (a.length - 1) * p / 100, lo = Math.floor(r), hi = Math.ceil(r);
  return a.length ? a[lo] + (a[hi] - a[lo]) * (r - lo) : 0;
}
// сила контуров (Собель), нормированная по 99-му перцентилю кадра
function edges(g, w, h) {
  const m = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = refl(y - 1, h) * w, y1 = y * w, y2 = refl(y + 1, h) * w;
    for (let x = 0; x < w; x++) {
      const x0 = refl(x - 1, w), x2 = refl(x + 1, w);
      const gx = (g[y0 + x2] + 2 * g[y1 + x2] + g[y2 + x2]) - (g[y0 + x0] + 2 * g[y1 + x0] + g[y2 + x0]);
      const gy = (g[y2 + x0] + 2 * g[y2 + x] + g[y2 + x2]) - (g[y0 + x0] + 2 * g[y0 + x] + g[y0 + x2]);
      m[y1 + x] = Math.sqrt(gx * gx + gy * gy);
    }
  }
  const p = percentile(m, 99) || 1;
  for (let i = 0; i < m.length; i++) m[i] = Math.min(1, m[i] / p);
  return m;
}

// ---------- морфология над масками (Uint8 0/255) ----------
function ellipse(k) {   // как getStructuringElement(MORPH_ELLIPSE, (k, k))
  const r = k >> 1, c = k >> 1, pts = [];
  for (let i = 0; i < k; i++) { const dy = i - r; if (Math.abs(dy) > r) continue; const dx = Math.round(c * Math.sqrt((r * r - dy * dy) / (r * r))); for (let j = Math.max(c - dx, 0); j < Math.min(c + dx + 1, k); j++) pts.push(dy, j - c); }
  return pts;
}
const rect3 = [-1, -1, -1, 0, -1, 1, 0, -1, 0, 0, 0, 1, 1, -1, 1, 0, 1, 1];
function morph(m, w, h, ker, dil) {   // за краем кадра ничего нет: такие точки не учитываются
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = dil ? 0 : 255;
    for (let k = 0; k < ker.length; k += 2) { const yy = y + ker[k], xx = x + ker[k + 1]; if (yy < 0 || yy >= h || xx < 0 || xx >= w) continue; const q = m[yy * w + xx]; if (dil ? q > v : q < v) { v = q; if (dil ? v === 255 : v === 0) break; } }
    out[y * w + x] = v;
  }
  return out;
}
const dilate = (m, w, h, ker) => morph(m, w, h, ker, true), erode = (m, w, h, ker) => morph(m, w, h, ker, false);

function cleanMask(raw, w, h) {
  let m = new Uint8Array(w * h); for (let i = 0; i < m.length; i++) m[i] = raw[i] ? 255 : 0;
  const b = Math.max(2, Math.floor(0.01 * Math.min(h, w)));   // рамка кадра «постоянна» всегда
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (y < b || y >= h - b || x < b || x >= w - b) m[y * w + x] = 0;
  const e9 = ellipse(9); m = erode(dilate(m, w, h, e9), w, h, e9);
  // связные куски (8 соседей), мелочь меньше 25 точек выкидываем
  const lab = new Int32Array(w * h), keep = new Uint8Array(w * h), st = []; let n = 0;
  for (let i = 0; i < m.length; i++) {
    if (!m[i] || lab[i]) continue;
    const pts = []; lab[i] = ++n; st.push(i);
    while (st.length) { const p = st.pop(), y = (p / w) | 0, x = p - y * w; pts.push(p);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy < 0 || yy >= h || xx < 0 || xx >= w) continue; const q = yy * w + xx; if (m[q] && !lab[q]) { lab[q] = n; st.push(q); } } }
    if (pts.length >= 25) for (const p of pts) keep[p] = 255;
  }
  if (!keep.some((v) => v)) return null;
  // заливаем внутренности букв: всё, до чего нельзя дойти от края кадра по пустому, — внутри знака
  const out = new Uint8Array(w * h), q = [];
  for (let x = 0; x < w; x++) { q.push(x, (h - 1) * w + x); } for (let y = 0; y < h; y++) { q.push(y * w, y * w + w - 1); }
  for (const p of q) if (!keep[p]) out[p] = 1;
  for (let k = 0; k < q.length; k++) { const p = q[k]; if (keep[p] || out[p] !== 1) continue; const y = (p / w) | 0, x = p - y * w;
    for (const [dy, dx] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) { const yy = y + dy, xx = x + dx; if (yy < 0 || yy >= h || xx < 0 || xx >= w) continue; const r = yy * w + xx; if (!keep[r] && !out[r]) { out[r] = 1; q.push(r); } } }
  for (let i = 0; i < out.length; i++) out[i] = out[i] === 1 ? 0 : 255;
  const d = dilate(out, w, h, ellipse(7));
  let s = 0; for (let i = 0; i < d.length; i++) s += d[i];
  return s / 255 / d.length > MAX_MASK_SHARE ? null : d;
}

// ---------- что из найденного — знак площадки ----------
// Одинаковыми на всех фото квартиры бывают и подписи камеры телефона («Shot on Redmi», «AI Quad Camera»):
// одним телефоном снята вся квартира. Их не трогаем. Знак площадки отличается тем, что стоит в одном и том же
// месте на фото РАЗНЫХ квартир, а подпись камеры у каждого хозяина своя (или её нет).
// 1) левый нижний угол — место подписи камеры, там ничего не стираем;
// 2) у Авито знак всегда справа внизу — берём только эту зону;
// 3) у остальных — только то, что нашлось на том же месте ещё хотя бы в 2 других квартирах этой площадки.
const ZONE = { avito: (c) => c.cx > 0.55 && c.cy > 0.7 };
const camZone = (c) => c.x1 < 0.5 && c.y0 > 0.78;
function comps(m, w, h) {
  const lab = new Int32Array(w * h), out = [], st = [];
  for (let i = 0; i < m.length; i++) {
    if (!m[i] || lab[i]) continue; const id = out.length + 1, pts = []; lab[i] = id; st.push(i);
    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    while (st.length) { const p = st.pop(), y = (p / w) | 0, x = p - y * w; pts.push(p); if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy < 0 || yy >= h || xx < 0 || xx >= w) continue; const q = yy * w + xx; if (m[q] && !lab[q]) { lab[q] = id; st.push(q); } } }
    out.push({ pts, x0: x0 / w, y0: y0 / h, x1: (x1 + 1) / w, y1: (y1 + 1) / h, cx: (x0 + x1 + 1) / 2 / w, cy: (y0 + y1 + 1) / 2 / h, bw: (x1 - x0 + 1) / w, bh: (y1 - y0 + 1) / h });
  }
  return out;
}
const atlasFile = (dir, pl) => path.join(dir, 'wm' + WM_V + '-' + pl.replace(/[^a-z]/g, '') + '.atlas.json');
const same = (a, b) => Math.abs(a.cx - b.cx) < 0.03 && Math.abs(a.cy - b.cy) < 0.03 && a.bw / b.bw > 0.6 && a.bw / b.bw < 1.66 && a.bh / b.bh > 0.6 && a.bh / b.bh < 1.66;
function pickPlatform(m, w, h, platform, dir, key) {
  const cs = comps(m, w, h).filter((c) => !camZone(c)), zone = ZONE[platform];
  let atlas = {}; if (dir && key != null) { try { atlas = JSON.parse(fs.readFileSync(atlasFile(dir, platform), 'utf8')); } catch {}
    atlas[key] = { at: Date.now(), c: cs.map((c) => [+c.cx.toFixed(4), +c.cy.toFixed(4), +c.bw.toFixed(4), +c.bh.toFixed(4)]) };
    const ks = Object.keys(atlas).sort((a, b) => atlas[b].at - atlas[a].at).slice(0, 60); atlas = Object.fromEntries(ks.map((k) => [k, atlas[k]]));
    try { fs.writeFileSync(atlasFile(dir, platform), JSON.stringify(atlas), { mode: 0o600 }); } catch {} }
  const others = Object.entries(atlas).filter(([k]) => k !== String(key)).map(([, v]) => v.c.map(([cx, cy, bw, bh]) => ({ cx, cy, bw, bh })));
  const keep = cs.filter((c) => zone ? zone(c) : others.filter((o) => o.some((x) => same(c, x))).length >= 2);
  if (!keep.length) return null;
  const out = new Uint8Array(w * h); for (const c of keep) for (const p of c.pts) out[p] = 255;
  return out;
}

function detectGroup(imgs, platform, dir, key) {
  const { w, h } = imgs[0], s = DETECT_SIDE / Math.max(h, w), dw = Math.round(w * s), dh = Math.round(h * s);
  const stack = imgs.map((im) => edges(resizeArea(gray(im), w, h, dw, dh, 1), dw, dh)), n = stack.length, raw = new Uint8Array(dw * dh), v = new Float32Array(n);
  // контур должен быть почти на всех фото; 20-й перцентиль терпит пару похожих кадров
  for (let i = 0; i < raw.length; i++) {
    let p;
    if (n < 5) { p = Infinity; for (const e of stack) p = Math.min(p, e[i]); }
    else { for (let k = 0; k < n; k++) v[k] = stack[k][i]; v.sort(); const r = (n - 1) * 0.2, lo = Math.floor(r); p = v[lo] + (v[Math.min(n - 1, lo + 1)] - v[lo]) * (r - lo); }
    raw[i] = p > EDGE_THR ? 1 : 0;
  }
  const m0 = cleanMask(raw, dw, dh), m = m0 && pickPlatform(m0, dw, dh, platform, dir, key);
  return m ? { m, w: dw, h: dh } : null;
}
function fitNearest(m, sw, sh, dw, dh) {
  const out = new Uint8Array(dw * dh), fx = sw / dw, fy = sh / dh;
  for (let y = 0; y < dh; y++) { const sy = Math.min(sh - 1, Math.floor(y * fy)); for (let x = 0; x < dw; x++) out[y * dw + x] = m[sy * sw + Math.min(sw - 1, Math.floor(x * fx))]; }
  return out;
}
function fitLinear(a, sw, sh, dw, dh) {
  const out = new Float32Array(dw * dh), fx = sw / dw, fy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const yf = Math.max(0, Math.min(sh - 1, (y + 0.5) * fy - 0.5)), y0 = Math.floor(yf), y1 = Math.min(sh - 1, y0 + 1), ty = yf - y0;
    for (let x = 0; x < dw; x++) { const xf = Math.max(0, Math.min(sw - 1, (x + 0.5) * fx - 0.5)), x0 = Math.floor(xf), x1 = Math.min(sw - 1, x0 + 1), tx = xf - x0;
      out[y * dw + x] = (a[y0 * sw + x0] * (1 - tx) + a[y0 * sw + x1] * tx) * (1 - ty) + (a[y1 * sw + x0] * (1 - tx) + a[y1 * sw + x1] * tx) * ty; }
  }
  return out;
}
function fitLinear3(P, sw, sh, dw, dh) {
  const out = new Float32Array(dw * dh * 3);
  for (let c = 0; c < 3; c++) { const one = new Float32Array(sw * sh); for (let i = 0; i < one.length; i++) one[i] = P[i * 3 + c]; const r = fitLinear(one, sw, sh, dw, dh); for (let i = 0; i < r.length; i++) out[i * 3 + c] = r[i]; }
  return out;
}
function bbox(m, w, h, pad) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[y * w + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return x1 < 0 ? null : { x0: Math.max(0, x0 - pad), y0: Math.max(0, y0 - pad), x1: Math.min(w, x1 + pad + 1), y1: Math.min(h, y1 + pad + 1) };
}
// дорисовка закрытого маской: слоями от края внутрь, каждая точка — среднее известных соседей в радиусе r
// (ближние весят больше), как упрощённый INPAINT_TELEA. px — Float32 RGB участка cw×ch, правится на месте
function inpaint(px, cw, chh, mask, r = 5) {
  const known = new Uint8Array(cw * chh); let front = [];
  for (let i = 0; i < known.length; i++) known[i] = mask[i] ? 0 : 1;
  const isFront = (p) => { const y = (p / cw) | 0, x = p - y * cw; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < chh && xx >= 0 && xx < cw && known[yy * cw + xx] === 1) return true; } return false; };
  for (let i = 0; i < known.length; i++) if (!known[i] && isFront(i)) front.push(i);
  while (front.length) {
    const vals = [];
    for (const p of front) {
      const y = (p / cw) | 0, x = p - y * cw; let s0 = 0, s1 = 0, s2 = 0, ws = 0;
      for (let dy = -r; dy <= r; dy++) { const yy = y + dy; if (yy < 0 || yy >= chh) continue; for (let dx = -r; dx <= r; dx++) { const xx = x + dx; if (xx < 0 || xx >= cw) continue; const q = yy * cw + xx, d2 = dx * dx + dy * dy; if (known[q] !== 1 || d2 > r * r || !d2) continue; const wt = 1 / d2; s0 += px[q * 3] * wt; s1 += px[q * 3 + 1] * wt; s2 += px[q * 3 + 2] * wt; ws += wt; } }
      vals.push(ws ? [s0 / ws, s1 / ws, s2 / ws] : null);
    }
    front.forEach((p, k) => { if (vals[k]) { px[p * 3] = vals[k][0]; px[p * 3 + 1] = vals[k][1]; px[p * 3 + 2] = vals[k][2]; } known[p] = 2; });
    front.forEach((p) => { known[p] = 1; });
    const nx = new Set();
    for (const p of front) { const y = (p / cw) | 0, x = p - y * cw; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy < 0 || yy >= chh || xx < 0 || xx >= cw) continue; const q = yy * cw + xx; if (!known[q]) nx.add(q); } }
    front = [...nx];
  }
}
const cropF = (img, b) => { const cw = b.x1 - b.x0, ch = b.y1 - b.y0, out = new Float32Array(cw * ch * 3); for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) for (let c = 0; c < 3; c++) out[(y * cw + x) * 3 + c] = img.px[((y + b.y0) * img.w + x + b.x0) * 3 + c]; return out; };
const cropM = (m, w, b) => { const cw = b.x1 - b.x0, ch = b.y1 - b.y0, out = new Uint8Array(cw * ch); for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) out[y * cw + x] = m[(y + b.y0) * w + x + b.x0]; return out; };
const median = (a) => { if (!a.length) return 0; const s = Float32Array.from(a).sort(), k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };

// модель знака по всем фото: I = (1−a)·J + P, где J — фото без знака, a — непрозрачность, P — «вклад» знака (по каналам).
// Так описывается и белая надпись (P ≈ a·255), и тёмная тень вокруг неё (P ≈ 0): у Авито есть обе —
// старая модель «один цвет на весь знак» тень не снимала, и на фото оставался серый контур надписи.
// J под знаком оцениваем дорисовкой по соседям; a и P — регрессия I по J по всем фото и каналам
function estimateModel(imgs, mask) {
  const { w, h } = imgs[0], b = bbox(mask, w, h, 24), cw = b.x1 - b.x0, ch = b.y1 - b.y0, mc = cropM(mask, w, b), est = [];
  for (const im of imgs) { const crop = cropF(im, b), bg = Float32Array.from(crop); inpaint(bg, cw, ch, mc, 5); est.push([crop, bg]); }
  const n = est.length, alpha = new Float32Array(w * h), P = new Float32Array(w * h * 3);
  for (let i = 0; i < mc.length; i++) {
    if (!mc[i]) continue;
    // знак площадки серый (белая надпись, чёрная тень): вклад P один на три канала — так меньше цветного шума
    let sj = 0, si = 0, sxy = 0, sxx = 0; const m = n * 3;
    for (const [crop, bg] of est) for (let c = 0; c < 3; c++) { sj += bg[i * 3 + c]; si += crop[i * 3 + c]; }
    const jm = sj / m, imn = si / m;
    for (const [crop, bg] of est) for (let c = 0; c < 3; c++) { const dx = bg[i * 3 + c] - jm; sxy += dx * (crop[i * 3 + c] - imn); sxx += dx * dx; }
    // мало разброса фона (одинаковые стены) — наклон плохо определён: тянем к «знака нет» (s = 1)
    const lam = 40 * m, sl = Math.max(0.05, Math.min(1, (sxy + lam) / (sxx + lam)));
    const y = (i / cw) | 0, x = i - y * cw, g = (y + b.y0) * w + x + b.x0, pv = imn - sl * jm;
    alpha[g] = 1 - sl; P[g * 3] = P[g * 3 + 1] = P[g * 3 + 2] = pv;
  }
  // запасная (прежняя) модель: весь знак одного цвета — белый или чёрный, прозрачность — медиана по фото
  const diffs = est.map(([crop, bg]) => { const d = []; for (let i = 0; i < mc.length; i++) if (mc[i]) for (let c = 0; c < 3; c++) d.push(crop[i * 3 + c] - bg[i * 3 + c]); return median(d); });
  const color = median(diffs) >= 0 ? 255 : 0, alphaL = new Float32Array(w * h), PL = new Float32Array(w * h * 3), v = [];
  for (let i = 0; i < mc.length; i++) {
    if (!mc[i]) continue; v.length = 0;
    for (const [crop, bg] of est) for (let c = 0; c < 3; c++) { const den = color - bg[i * 3 + c]; if (Math.abs(den) > 40) v.push((crop[i * 3 + c] - bg[i * 3 + c]) / den); }
    const a = Math.max(0, Math.min(0.95, v.length ? median(v) : 0)), y = (i / cw) | 0, x = i - y * cw, g = (y + b.y0) * w + x + b.x0;
    alphaL[g] = a; PL[g * 3] = PL[g * 3 + 1] = PL[g * 3 + 2] = a * color;
  }
  return { alpha, P, alt: { alpha: alphaL, P: PL } };
}
// ---------- память о знаке площадки ----------
const WM_V = 2;   // 2: надписи камер больше не считаются знаком площадки (атлас мест знака)
const MODEL_V = 3;   // 3: у знака своя прозрачность и свой цвет в каждой точке (белая надпись + тёмная тень)
const cacheFile = (dir, platform) => path.join(dir, 'wm' + MODEL_V + '-' + platform.replace(/[^a-z]/g, '') + '.bin');
function saveCache(dir, platform, w, h, mask, alpha, P) {
  const head = Buffer.alloc(16); head.writeUInt32LE(w, 0); head.writeUInt32LE(h, 4); head.writeUInt32LE(MODEL_V, 8); head.writeUInt32LE(1, 12);
  const f = cacheFile(dir, platform);
  fs.writeFileSync(f + '.tmp', Buffer.concat([head, Buffer.from(mask), Buffer.from(alpha.buffer, alpha.byteOffset, alpha.byteLength), Buffer.from(P.buffer, P.byteOffset, P.byteLength)]), { mode: 0o600 }); fs.renameSync(f + '.tmp', f);
}
function loadLegacy(dir, platform) {   // wm2: маска, прозрачность и один цвет на весь знак
  try {
    const b = fs.readFileSync(path.join(dir, 'wm2-' + platform.replace(/[^a-z]/g, '') + '.bin')), w = b.readUInt32LE(0), h = b.readUInt32LE(4), color = b.readUInt32LE(8), n = w * h;
    if (b.length !== 16 + n * 5) return null;
    const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length), alpha = new Float32Array(ab.slice(16 + n, 16 + n * 5)), P = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) P[i * 3] = P[i * 3 + 1] = P[i * 3 + 2] = alpha[i] * color;
    return { w, h, mask: new Uint8Array(ab, 16, n).slice(), alpha, P };
  } catch { return null; }
}
function loadCache(dir, platform) {
  if (!fs.existsSync(cacheFile(dir, platform))) return loadLegacy(dir, platform);
  try {
    const b = fs.readFileSync(cacheFile(dir, platform)), w = b.readUInt32LE(0), h = b.readUInt32LE(4), n = w * h;
    if (b.length !== 16 + n * 17) return null;
    const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
    return { w, h, mask: new Uint8Array(ab, 16, n).slice(), alpha: new Float32Array(ab.slice(16 + n, 16 + n * 5)), P: new Float32Array(ab.slice(16 + n * 5, 16 + n * 17)) };
  } catch { return null; }
}

// есть ли запомненный знак на этом фото: контуры фото должны идти по краям знака (там, где меняется прозрачность)
// заметно сильнее, чем рядом. Знака нет или он в другом месте — отношение около 1
function fitScore(img, alpha) {
  const { w, h } = img, b = bbox(alpha.map((v) => v > 0.02 ? 1 : 0), w, h, 6); if (!b) return 0;
  const cw = b.x1 - b.x0, ch = b.y1 - b.y0, g = new Float32Array(cw * ch), a = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { const i = (y + b.y0) * w + x + b.x0, j = i * 3; g[y * cw + x] = 0.299 * img.px[j] + 0.587 * img.px[j + 1] + 0.114 * img.px[j + 2]; a[y * cw + x] = alpha[i] * 255; }
  const sob = (m) => { const o = new Float32Array(cw * ch); for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { const y0 = refl(y - 1, ch) * cw, y1 = y * cw, y2 = refl(y + 1, ch) * cw, x0 = refl(x - 1, cw), x2 = refl(x + 1, cw);
    const gx = m[y0 + x2] + 2 * m[y1 + x2] + m[y2 + x2] - m[y0 + x0] - 2 * m[y1 + x0] - m[y2 + x0], gy = m[y2 + x0] + 2 * m[y2 + x] + m[y2 + x2] - m[y0 + x0] - 2 * m[y0 + x] - m[y0 + x2]; o[y1 + x] = Math.sqrt(gx * gx + gy * gy); } return o; };
  const ge = sob(g), ae = sob(a); let mx = 0; for (const v of ae) mx = Math.max(mx, v);
  let s1 = 0, n1 = 0, s0 = 0, n0 = 0;
  for (let i = 0; i < ge.length; i++) { if (ae[i] > 0.3 * mx) { s1 += ge[i]; n1++; } else if (ae[i] < 0.02 * mx) { s0 += ge[i]; n0++; } }
  return n1 && n0 ? (s1 / n1) / Math.max(1, s0 / n0) : 0;
}
const FIT_MIN = +process.env.WM_FIT_MIN || 2.2;   // на пробах: фото со знаком 4–20, без знака до 1.5
const RESID_MAX = +process.env.WM_RESID_MAX || 1.6;   // после чистки контур знака должен пропасть (как на фото без знака)
// снять знак по модели: J = (I − P) / (1 − a)
function unmix(src, si, a, P, pi, out, di) { const d = Math.max(1 - a, 0.05); for (let c = 0; c < 3; c++) out[di + c] = Math.max(0, Math.min(255, Math.round((src[si + c] - P[pi + c]) / d))); }
// оценка по дорисованному фону чуть смазана (JPEG, мало фото): знак выходит то сильнее, то слабее настоящего —
// и остаётся бледный контур. Подбираем множитель k (a и P вместе), при котором контур знака пропадает
function gainFor(imgs, alpha, P) {
  const { w, h } = imgs[0], b = bbox(alpha.map((v) => v > 0.02 ? 1 : 0), w, h, 8); if (!b) return 1;
  const cw = b.x1 - b.x0, ch = b.y1 - b.y0, ac = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) ac[y * cw + x] = alpha[(y + b.y0) * w + x + b.x0];
  let best = 1, bs = Infinity;
  for (const k of [0.7, 0.8, 0.9, 1, 1.1, 1.22, 1.35, 1.5]) {
    let s = 0;
    for (const im of imgs.slice(0, 5)) {
      const px = new Uint8Array(cw * ch * 3), kp = [0, 0, 0];
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { const g = (y + b.y0) * w + x + b.x0, a = Math.min(0.95, alpha[g] * k);
        for (let c = 0; c < 3; c++) kp[c] = P[g * 3 + c] * k; unmix(im.px, g * 3, a, kp, 0, px, (y * cw + x) * 3); }
      s += fitScore({ w: cw, h: ch, px }, ac);
    }
    if (s < bs - 1e-6) { bs = s; best = k; }
  }
  return best;
}
const scaleM = (m, k) => k === 1 ? m : { ...m, alpha: m.alpha.map((v) => Math.min(0.95, v * k)), P: m.P.map((v) => v * k) };

// ---------- ЦИАН: логотип «циан» и строка «ID …» ----------
// Знак ЦИАН бледный (белый, прозрачность ≈0,12), примерно одного размера, у правого нижнего угла, но на каждом фото
// сдвинут на десятки пикселей, а на перезалитых фото их бывает два (разного масштаба). Поэтому каждое фото чистим
// само по себе: ищем логотип по образцу (vendor/cian/logo.json — форма букв, собрана по фото ЦИАН), подгоняем
// положение с точностью до 1/4 точки, толщину букв и размытие, вычитаем белый слой, края букв дорисовываем
// (после сжатия там остаётся тонкий контур, вычитанием его не убрать). Номер «ID …» у каждого объявления свой —
// его тонкие светлые штрихи под логотипом находим «морфологическим открытием» и дорисовываем.
// Потом проверка: на месте логотипа не должно остаться контура букв, и логотип больше нигде не находится.
let CIAN;
function cianTpl() {
  if (CIAN !== undefined) return CIAN;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'vendor', 'cian', 'logo.json'), 'utf8'));
    if (j.v !== 2) throw new Error('старый образец');
    const tb = Buffer.from(j.t, 'base64'), t = new Float32Array(tb.length);
    for (let i = 0; i < tb.length; i++) t[i] = ((tb[i] << 24) >> 24) / 128;
    const fb = Buffer.from(j.f, 'base64'), F2 = new Float32Array(fb.length); for (let i = 0; i < fb.length; i++) F2[i] = fb[i] / 1000;
    const bw = j.fw * 2, bh = j.fh * 2, F = resizeLin(F2, j.fw, j.fh, bw, bh);   // поле на сетке 4× образца
    const B = {};
    for (const th of j.ths) {
      const m = new Uint8Array(bw * bh); for (let i = 0; i < m.length; i++) m[i] = F[i] > th ? 1 : 0;
      for (const c of comps(m, bw, bh)) if (c.pts.length < 40 * 16) for (const p of c.pts) m[p] = 0;   // крошки шума
      B[th] = Float32Array.from(m);
    }
    CIAN = { ...j, t, bw, bh, B };
  } catch (e) { console.error('водяной знак: нет образца ЦИАН:', e.message); CIAN = null; }
  return CIAN;
}
function gblur(src, w, h, s) {
  const r = Math.ceil(s * 4), k = new Float32Array(2 * r + 1); let ks = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-i * i / (2 * s * s)); ks += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= ks;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let v = 0; for (let i = -r; i <= r; i++) v += src[y * w + refl(x + i, w)] * k[i + r]; tmp[y * w + x] = v; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let v = 0; for (let i = -r; i <= r; i++) v += tmp[refl(y + i, h) * w + x] * k[i + r]; out[y * w + x] = v; }
  return out;
}
const hpass = (g, w, h, s = 3) => { const b = gblur(g, w, h, s), o = new Float32Array(g.length); for (let i = 0; i < g.length; i++) o[i] = g[i] - b[i]; return o; };
function resizeLin(src, sw, sh, dw, dh) {
  const out = new Float32Array(dw * dh), fx = sw / dw, fy = sh / dh;
  for (let y = 0; y < dh; y++) { const yf = Math.max(0, Math.min(sh - 1, (y + 0.5) * fy - 0.5)), y0 = Math.floor(yf), y1 = Math.min(sh - 1, y0 + 1), ty = yf - y0;
    for (let x = 0; x < dw; x++) { const xf = Math.max(0, Math.min(sw - 1, (x + 0.5) * fx - 0.5)), x0 = Math.floor(xf), x1 = Math.min(sw - 1, x0 + 1), tx = xf - x0;
      out[y * dw + x] = (src[y0 * sw + x0] * (1 - tx) + src[y0 * sw + x1] * tx) * (1 - ty) + (src[y1 * sw + x0] * (1 - tx) + src[y1 * sw + x1] * tx) * ty; } }
  return out;
}
// нормированная корреляция образца t (tw×th, уже с нулевым средним, tn — его норма) с картинкой R (rw) в точке (x, y)
function ncc(R, rw, x, y, t, tw, th, tn) {
  let s = 0, s1 = 0, s2 = 0;
  for (let v = 0; v < th; v++) { const o = (y + v) * rw + x, ot = v * tw; for (let u = 0; u < tw; u++) { const r = R[o + u]; s += r * t[ot + u]; s1 += r; s2 += r * r; } }
  const n = tw * th, vr = s2 - s1 * s1 / n;
  return vr > 1e-6 ? s / Math.sqrt(vr) / tn : 0;
}
const zeroMean = (t) => { let m = 0; for (const v of t) m += v; m /= t.length; let n = 0; const o = new Float32Array(t.length); for (let i = 0; i < t.length; i++) { o[i] = t[i] - m; n += o[i] * o[i]; } return { t: o, n: Math.sqrt(n) || 1 }; };
const CIAN_SC = []; for (let k = 0.5; k <= 1.3; k += 0.04) CIAN_SC.push(+k.toFixed(2));
// где логотип на фото: { ncc, sc, x, y } — левый верхний угол образца в точках фото и масштаб; excl — уже найденные места
function cianLocate(G, w, h, C, excl = []) {
  const x0 = Math.floor(w * 0.35), y0 = Math.floor(h * 0.5), rw = w - x0, rh = h - y0;
  const g = new Float32Array(rw * rh);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) g[y * rw + x] = G[(y + y0) * w + x + x0];
  const H = hpass(g, rw, rh), qw = Math.max(1, Math.round(rw / 4)), qh = Math.max(1, Math.round(rh / 4)), Q = resizeArea(H, rw, rh, qw, qh, 1);
  const near = (x, y, d) => excl.some((e) => Math.abs(e.x - x) <= d && Math.abs(e.y - y) <= d);
  // грубо — в 4 раза меньше, по всем масштабам; 4 лучших места уточняем в полном размере
  const cand = [];
  for (const sc of CIAN_SC) {
    const tw = Math.round(C.tw * sc / 4), th = Math.round(C.th * sc / 4); if (tw < 4 || th < 4 || tw >= qw || th >= qh) continue;
    const { t, n } = zeroMean(resizeArea(C.t, C.tw, C.th, tw, th, 1));
    for (let y = 0; y + th <= qh; y++) for (let x = 0; x + tw <= qw; x++) { const v = ncc(Q, qw, x, y, t, tw, th, n); if (v > 0.1) cand.push({ v, sc, x: x * 4, y: y * 4 }); }
  }
  cand.sort((a, b) => b.v - a.v);
  // лучшие места отдельно для обычного размера и для мелкого (второй, старый знак на перезалитых фото):
  // иначе мелкие ложные совпадения вытесняют настоящее место
  const top = [], pick = (ok, k) => { let n = 0; for (const c of cand) { if (!ok(c.sc) || !top.every((o) => Math.abs(o.x - c.x) > 8 || Math.abs(o.y - c.y) > 8 || Math.abs(o.sc - c.sc) > 0.06)) continue; top.push(c); if (++n >= k) break; } };
  pick((sc) => sc >= 0.78, 6); pick((sc) => sc < 0.78, 4);
  let best = null; const tcache = new Map();
  const tpl = (sc) => { if (!tcache.has(sc)) tcache.set(sc, zeroMean(resizeArea(C.t, C.tw, C.th, Math.round(C.tw * sc), Math.round(C.th * sc), 1))); return tcache.get(sc); };
  const tryAt = (sc, x, y) => { const tw = Math.round(C.tw * sc), th = Math.round(C.th * sc); if (x < 0 || y < 0 || x + tw > rw || y + th > rh || near(x + x0, y + y0, 5)) return;
    const { t, n } = tpl(sc), v = ncc(H, rw, x, y, t, tw, th, n); if (!best || v > best.ncc) best = { ncc: v, sc, x: x + x0, y: y + y0 }; };
  for (const c of top) for (let ds = -0.04; ds <= 0.041; ds += 0.02) { const sc = +(c.sc + ds).toFixed(3); for (let dy = -6; dy <= 6; dy++) for (let dx = -6; dx <= 6; dx++) tryAt(sc, c.x + dx, c.y + dy); }
  if (best) { const c = { ...best }; for (let sc = c.sc - 0.02; sc <= c.sc + 0.0201; sc += 0.005) for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) tryAt(+sc.toFixed(3), c.x - x0 + dx, c.y - y0 + dy); }
  return best;
}
// форма знака (доля белого 0..1) в рамке фото (rx, ry, rw, rh): образец с левым верхним углом в (x, y), масштаб sc,
// каждая точка — среднее 4×4 под-точек (как уменьшение с запасом), потом размытие bl
function cianRender(C, Bv, sc, x, y, rx, ry, rw, rh, bl) {
  const { bw, bh } = C, a = new Float32Array(rw * rh), U = 4, ox = 4 * (x - rx), oy = 4 * (y - ry);
  const x1 = Math.min(rw, Math.ceil(x - rx + bw / U * sc) + 1), y1 = Math.min(rh, Math.ceil(y - ry + bh / U * sc) + 1);
  for (let py = Math.max(0, Math.floor(y - ry) - 1); py < y1; py++) for (let px = Math.max(0, Math.floor(x - rx) - 1); px < x1; px++) {
    let s = 0;
    for (let j = 0; j < 4; j++) { const v = (4 * py + j - oy) / sc; if (v < 0 || v > bh - 1) continue; const v0 = Math.floor(v), tv = v - v0, v1 = Math.min(bh - 1, v0 + 1);
      for (let i = 0; i < 4; i++) { const u = (4 * px + i - ox) / sc; if (u < 0 || u > bw - 1) continue; const u0 = Math.floor(u), tu = u - u0, u1 = Math.min(bw - 1, u0 + 1);
        s += (Bv[v0 * bw + u0] * (1 - tu) + Bv[v0 * bw + u1] * tu) * (1 - tv) + (Bv[v1 * bw + u0] * (1 - tu) + Bv[v1 * bw + u1] * tu) * tv; } }
    a[py * rw + px] = s / 16;
  }
  return bl > 0 ? gblur(a, rw, rh, bl) : a;
}
const cosIn = (a, b, m) => { let s = 0, sa = 0, sb = 0; for (let i = 0; i < m.length; i++) if (m[i]) { s += a[i] * b[i]; sa += a[i] * a[i]; sb += b[i] * b[i]; } return s / Math.sqrt(sa * sb + 1e-9); };
const sobel = (g, w, h) => { const gx = new Float32Array(w * h), gy = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = (dx, dy) => g[refl(y + dy, h) * w + refl(x + dx, w)];
    gx[y * w + x] = p(1, -1) + 2 * p(1, 0) + p(1, 1) - p(-1, -1) - 2 * p(-1, 0) - p(-1, 1); gy[y * w + x] = p(-1, 1) + 2 * p(0, 1) + p(1, 1) - p(-1, -1) - 2 * p(0, -1) - p(1, -1); }
  return { gx, gy }; };
// контур букв на месте логотипа: перепад яркости поперёк краёв букв против перепада вдоль них.
// Без знака ≈0,9–1,4 (95% мест ≤1,37), со знаком 2,3–8, после хорошей чистки 1,05–1,4.
function cianEdge(g, a, w, h) {
  const G = sobel(g, w, h), A = sobel(a, w, h), am = new Float32Array(w * h); let mx = 0;
  for (let i = 0; i < am.length; i++) { am[i] = Math.hypot(A.gx[i], A.gy[i]); if (am[i] > mx) mx = am[i]; }
  const pr = [], or = [];
  for (let i = 0; i < am.length; i++) if (am[i] > 0.3 * mx) { pr.push(Math.abs(G.gx[i] * A.gx[i] + G.gy[i] * A.gy[i]) / am[i]); or.push(Math.abs(G.gx[i] * A.gy[i] - G.gy[i] * A.gx[i]) / am[i]); }
  return median(pr) / (median(or) + 0.5);
}
const gray3 = (g) => { const o = new Float32Array(g.length * 3); for (let i = 0; i < g.length; i++) o[i * 3] = o[i * 3 + 1] = o[i * 3 + 2] = g[i]; return o; };
const grayF = (px, n) => { const g = new Float32Array(n); for (let i = 0; i < n; i++) g[i] = 0.299 * px[i * 3] + 0.587 * px[i * 3 + 1] + 0.114 * px[i * 3 + 2]; return g; };
// насколько знак ещё светлит основу: медиана (I − фон)/(255 − фон) в середине букв, фон — дорисованный вокруг
function cianKm(g, a, w, h) {
  const zm = new Uint8Array(w * h); for (let i = 0; i < zm.length; i++) zm[i] = a[i] > 0.005 ? 255 : 0;
  const z = dilate(zm, w, h, ellipse(5)), bg = gray3(g); inpaint(bg, w, h, z, 6);
  const r = []; for (let i = 0; i < a.length; i++) if (a[i] > 0.9) { const b = bg[i * 3]; r.push((g[i] - b) / Math.max(255 - b, 1)); }
  return median(r);
}
const CIAN_FOUND = +process.env.WM_CIAN_FOUND || 0.25;   // логотип найден (на фото без знака — до 0,24)
const CIAN_E = +process.env.WM_CIAN_E || 1.45;            // контура букв не осталось (без знака 95% мест ≤1,37)
// одно место знака: подогнать, вычесть, подчистить края и номер. px — Float32 RGB всего фото, меняется на месте
function cianOne(C, px, G, w, h, L) {
  const PAD = 6, rx = Math.floor(L.x) - PAD, ry = Math.floor(L.y) - PAD, rw = Math.ceil(C.bw / 4 * L.sc) + 2 * PAD + 2, rh = Math.ceil(C.bh / 4 * L.sc) + 2 * PAD + 2;
  if (rx < 0 || ry < 0 || rx + rw > w || ry + rh > h) return { why: 'знак у края кадра' };
  const n = rw * rh, g = new Float32Array(n); for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) g[y * rw + x] = G[(y + ry) * w + x + rx];
  const bg = gblur(g, rw, rh, 4), hg = hpass(g, rw, rh, 2);
  const zoneOf = (a) => { const m = new Uint8Array(n); for (let i = 0; i < n; i++) m[i] = a[i] > 0.01 ? 255 : 0; return dilate(m, rw, rh, ellipse(5)); };
  const score = (a, m) => { const t = new Float32Array(n); for (let i = 0; i < n; i++) t[i] = a[i] * (255 - bg[i]); return cosIn(hpass(t, rw, rh, 2), hg, m); };
  // 1) положение и масштаб: шаг 0,5 точки, потом 0,25
  const B0 = C.B[0.055]; let best = { v: -2 }, m0 = zoneOf(cianRender(C, B0, L.sc, L.x, L.y, rx, ry, rw, rh, 0));
  const tryP = (sc, x, y) => { const v = score(cianRender(C, B0, sc, x, y, rx, ry, rw, rh, 0), m0); if (v > best.v) best = { v, sc, x, y }; };
  for (const ds of [-0.01, 0, 0.01]) for (let dy = -1.5; dy <= 1.5; dy += 0.5) for (let dx = -1.5; dx <= 1.5; dx += 0.5) tryP(L.sc + ds, L.x + dx, L.y + dy);
  { const c = best; for (const ds of [-0.005, 0, 0.005]) for (const dy of [-0.25, 0, 0.25]) for (const dx of [-0.25, 0, 0.25]) tryP(c.sc + ds, c.x + dx, c.y + dy); }
  // 2) толщина букв и размытие
  const P = best, mW = zoneOf(cianRender(C, C.B[C.ths[0]], P.sc, P.x, P.y, rx, ry, rw, rh, 0)); let bb = { v: -2 };
  for (const th of C.ths) for (const bl of [0, 0.3, 0.5, 0.7, 0.9]) { const a = cianRender(C, C.B[th], P.sc, P.x, P.y, rx, ry, rw, rh, bl), v = score(a, mW); if (v > bb.v) bb = { v, th, bl, a }; }
  const a = bb.a;
  // 3) сила знака: по середине букв, потом уточняем по остатку
  let k = cianKm(g, a, rw, rh); if (!(k > 0.03)) return { why: 'знак не подтвердился' };
  const base = new Float32Array(n * 3); for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) for (let c = 0; c < 3; c++) base[(y * rw + x) * 3 + c] = px[((y + ry) * w + x + rx) * 3 + c];
  let o = null;
  for (let it = 0; it < 4; it++) {
    o = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { const al = Math.min(0.5, k * a[i]); for (let c = 0; c < 3; c++) o[i * 3 + c] = Math.max(0, Math.min(255, (base[i * 3 + c] - al * 255) / (1 - al))); }
    const kr = cianKm(grayF(o, n), a, rw, rh); if (Math.abs(kr) < 0.008) break; k += 0.9 * kr;
  }
  // 4) края букв дорисовываем — кроме мест, где рядом резкая граница предмета (там дорисовка мажет)
  const band = new Uint8Array(n); for (let i = 0; i < n; i++) band[i] = a[i] > 0.04 && a[i] < 0.96 ? 255 : 0;
  const bandD = dilate(band, rw, rh, [-1, -1, -1, 0, 0, -1, 0, 0]), og = grayF(o, n), S = sobel(og, rw, rh), gm = new Uint8Array(n), near = dilate(bandD, rw, rh, rect3);
  for (let i = 0; i < n; i++) gm[i] = near[i] ? 0 : Math.min(255, Math.hypot(S.gx[i], S.gy[i]));
  const loc = dilate(gm, rw, rh, (() => { const r = []; for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) r.push(dy, dx); return r; })());
  for (let i = 0; i < n; i++) if (loc[i] >= 60) bandD[i] = 0;
  inpaint(o, rw, rh, bandD, 3);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) for (let c = 0; c < 3; c++) px[((y + ry) * w + x + rx) * 3 + c] = o[(y * rw + x) * 3 + c];
  cianIdClean(C, px, w, h, P);
  return { P, k, th: bb.th, bl: bb.bl, rx, ry, rw, rh, a: cianRender(C, B0, P.sc, P.x, P.y, rx, ry, rw, rh, 0) };
}
// номер под логотипом: тонкие светлые штрихи в полосе «ID …» (открытие кругом шире штриха убирает их из «фона»)
function cianIdClean(C, px, w, h, P) {
  const X = (cx) => P.x + (cx - C.ox) * P.sc, Y = (cy) => P.y + (cy - C.oy) * P.sc;
  const [ix0, iy0, ix1, iy1] = C.id, X0 = Math.max(0, Math.floor(X(ix0))), X1 = Math.min(w, Math.ceil(X(ix1))), Y0 = Math.max(0, Math.floor(Y(iy0))), Y1 = Math.min(h, Math.ceil(Y(iy1)));
  if (X1 - X0 < 10 || Y1 - Y0 < 5) return;
  const pad = 8, ax0 = Math.max(X0 - pad, 0), ay0 = Math.max(Y0 - pad, 0), ax1 = Math.min(X1 + pad, w), ay1 = Math.min(Y1 + pad, h), rw = ax1 - ax0, rh = ay1 - ay0, n = rw * rh;
  const roi = new Float32Array(n * 3), g8 = new Uint8Array(n), g = new Float32Array(n);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) { const j = ((y + ay0) * w + x + ax0) * 3, i = y * rw + x; for (let c = 0; c < 3; c++) roi[i * 3 + c] = px[j + c]; g[i] = 0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2]; g8[i] = Math.max(0, Math.min(255, Math.round(g[i]))); }
  const ker = ellipse(Math.round(3.5 * P.sc) * 2 + 1), op = gblur(Float32Array.from(dilate(erode(g8, rw, rh, ker), rw, rh, ker)), rw, rh, 1);
  let m = new Uint8Array(n);
  for (let y = Y0 - ay0; y < Y1 - ay0; y++) for (let x = X0 - ax0; x < X1 - ax0; x++) { const i = y * rw + x; if ((g[i] - op[i]) / Math.max(255 - op[i], 25) > 0.05) m[i] = 1; }
  for (const c of comps(m, rw, rh)) if (c.pts.length < 4) for (const p of c.pts) m[p] = 0;
  for (let i = 0; i < n; i++) m[i] = m[i] ? 255 : 0;
  m = dilate(m, rw, rh, rect3);
  inpaint(roi, rw, rh, m, 3);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) if (m[y * rw + x]) for (let c = 0; c < 3; c++) px[((y + ay0) * w + x + ax0) * 3 + c] = roi[(y * rw + x) * 3 + c];
}
// одно фото ЦИАН: до 3 знаков (перезалитые фото несут и старый знак), потом проверка
function cianClean(img) {
  const C = cianTpl(); if (!C) return { why: 'нет образца ЦИАН' };
  const { w, h } = img, px = Float32Array.from(img.px), found = [];
  for (let it = 0; it < 3; it++) {
    const G = grayF(px, w * h), L = cianLocate(G, w, h, C, found);
    if (!L || L.ncc < CIAN_FOUND) break;
    const r = cianOne(C, px, G, w, h, L); if (r.why) return { why: r.why };
    found.push({ x: L.x, y: L.y, r });
  }
  if (!found.length) return { why: 'знак площадки не найден' };
  const G = grayF(px, w * h), e = found.map(({ r }) => { const g = new Float32Array(r.rw * r.rh); for (let y = 0; y < r.rh; y++) for (let x = 0; x < r.rw; x++) g[y * r.rw + x] = G[(y + r.ry) * w + x + r.rx]; return cianEdge(g, r.a, r.rw, r.rh); });
  const left = Math.max(...e), again = cianLocate(G, w, h, C, found);
  const info = { resid: +left.toFixed(2), marks: found.length, again: again ? +again.ncc.toFixed(2) : 0 };
  if (left > CIAN_E) return { why: 'после очистки остался след знака', ...info };
  if (again && again.ncc >= CIAN_FOUND) return { why: 'на фото ещё один знак ЦИАН', ...info };
  const out = new Uint8Array(px.length); for (let i = 0; i < px.length; i++) out[i] = Math.max(0, Math.min(255, Math.round(px[i])));
  return { img: { w, h, px: out }, ...info };
}

function findMasks(imgs, platform, dir, key) {
  if (platform === 'cian' && cianTpl()) return imgs.map((im) => im ? { how: 'cian', direct: () => cianClean(im) } : null);
  const groups = new Map(), result = imgs.map(() => null), pending = [], pairs = [];
  imgs.forEach((im, i) => { if (!im) return; const k = im.w + 'x' + im.h; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); });
  const byGroup = (idxs) => {   // знак по совпадению между фото одного размера; false — не нашёлся
    const g = idxs.map((i) => imgs[i]), d = detectGroup(g, platform, dir, key);
    if (!d) return false;
    const { w, h } = g[0], mask = fitNearest(d.m, d.w, d.h, w, h), { alpha, P, alt } = estimateModel(g, mask);
    const a = []; for (let i = 0; i < mask.length; i++) if (mask[i]) a.push(alpha[i]);
    if (percentile(a, 90) < MIN_ALPHA_P90) return false;   // «знак» оказался совпадением сюжета
    const md = scaleM({ mask, alpha, P }, gainFor(g, alpha, P)), ad = scaleM({ mask, ...alt }, gainFor(g, alt.alpha, alt.P));
    md.alt = { alpha: ad.alpha, P: ad.P };
    if (dir && g.length >= 3) saveCache(dir, platform, w, h, mask, md.alpha, md.P);   // по 2 фото знак грубее — память площадки им не затираем
    for (const i of idxs) if (!result[i] && fitScore(imgs[i], alpha) >= FIT_MIN) result[i] = { ...md, how: 'found' };   // на этом фото знака нет — не трогаем
    return true;
  };
  for (const idxs of groups.values()) {
    // где знак стоит в известном углу (Авито), хватает и 2 фото одного размера (горизонтальные и обрезанные кадры
    // часто идут парами) — но только если не подошёл запомненный знак: по 2 фото оценка грубее
    if (idxs.length === 2 && ZONE[platform]) pairs.push(idxs);
    if (idxs.length < 3 || !byGroup(idxs)) pending.push(...idxs);
  }
  if (pending.length && dir) {   // мало фото такого размера — берём запомненный знак площадки
    const c = loadCache(dir, platform);
    // только тот же формат кадра (вертикальное ≠ горизонтальное) и только если знак на фото правда виден на этом месте
    if (c) for (const i of pending) {
      const { w, h } = imgs[i]; if (Math.abs(w / h - c.w / c.h) > 0.03 * (c.w / c.h)) continue;
      const f = w === c.w && h === c.h ? { mask: c.mask, alpha: c.alpha, P: c.P, how: 'cache' } : { mask: fitNearest(c.mask, c.w, c.h, w, h), alpha: fitLinear(c.alpha, c.w, c.h, w, h), P: fitLinear3(c.P, c.w, c.h, w, h), how: 'cache' };
      if (fitScore(imgs[i], f.alpha) >= FIT_MIN) result[i] = f;
    }
  }
  for (const idxs of pairs) if (idxs.some((i) => !result[i])) byGroup(idxs);
  return result;
}

function remove(img, mask, alpha, P, edge = 25) {
  const { w, h } = img, out = new Uint8Array(img.px);
  for (let i = 0; i < mask.length; i++) if (mask[i]) unmix(img.px, i * 3, alpha[i], P, i * 3, out, i * 3);
  // на краях букв остаётся тонкий след от сжатия JPEG — подчищаем медианой 5×5
  const a8 = new Uint8Array(w * h); for (let i = 0; i < a8.length; i++) a8[i] = Math.min(255, alpha[i] * 255);
  const dl = dilate(a8, w, h, rect3), er = erode(a8, w, h, rect3), med = new Uint8Array(out), v = new Uint8Array(25);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; if (dl[i] - er[i] <= edge) continue;
    for (let c = 0; c < 3; c++) { let n = 0; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) v[n++] = out[(refl(y + dy, h) * w + refl(x + dx, w)) * 3 + c]; v.sort(); med[i * 3 + c] = v[12]; }
  }
  // почти непрозрачные места и пересветы вычитанием не вернуть — дорисовываем
  let bad = new Uint8Array(w * h), any = false;
  for (let i = 0; i < bad.length; i++) {
    if (!mask[i]) continue;
    const p = img.px, mx = Math.max(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]), mn = Math.min(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
    // светлый знак на пересвете / тёмный на провале — вычитанием не вернуть
    const light = P[i * 3] + P[i * 3 + 1] + P[i * 3 + 2] > alpha[i] * 3 * 128;
    if (alpha[i] > 0.8 || (alpha[i] > 0.04 && (light ? mx >= 250 : mn <= 5))) { bad[i] = 255; any = true; }
  }
  const res = { w, h, px: med };
  if (any) {
    bad = dilate(bad, w, h, rect3);
    const b = bbox(bad, w, h, 48), cw = b.x1 - b.x0, ch = b.y1 - b.y0, crop = cropF(res, b), mc = cropM(bad, w, b);
    inpaint(crop, cw, ch, mc, 5);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (mc[y * cw + x]) for (let c = 0; c < 3; c++) med[((y + b.y0) * w + x + b.x0) * 3 + c] = Math.max(0, Math.min(255, Math.round(crop[(y * cw + x) * 3 + c])));
  }
  // цвет под знаком вычитанием не восстановить: на тёмном и цветном фоне деление на (1 − a) раздувает цветовой шум
  // JPEG в оранжевые пятна (там, где знак плотный, a > 0.4; ниже — свой цвет фото точнее, синтетика A–C). Яркость оставляем вычтенную (в ней текстура), цвет дорисовываем от соседей вокруг знака
  {
    let cm = new Uint8Array(w * h); for (let i = 0; i < cm.length; i++) if (mask[i] && alpha[i] > 0.4) cm[i] = 255;
    cm = dilate(cm, w, h, rect3);
    const b = bbox(cm, w, h, 8);
    if (b) {
      const cw = b.x1 - b.x0, ch = b.y1 - b.y0, c3 = new Float32Array(cw * ch * 3), mc = cropM(cm, w, b);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { const j = ((y + b.y0) * w + x + b.x0) * 3, k = (y * cw + x) * 3, r = med[j], g = med[j + 1], bl = med[j + 2];
        c3[k] = -0.169 * r - 0.331 * g + 0.5 * bl; c3[k + 1] = 0.5 * r - 0.419 * g - 0.081 * bl; }
      inpaint(c3, cw, ch, mc, 5);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { if (!mc[y * cw + x]) continue; const j = ((y + b.y0) * w + x + b.x0) * 3, k = (y * cw + x) * 3;
        const Y = 0.299 * med[j] + 0.587 * med[j + 1] + 0.114 * med[j + 2], cb = c3[k], cr = c3[k + 1];
        med[j] = Math.max(0, Math.min(255, Math.round(Y + 1.402 * cr))); med[j + 1] = Math.max(0, Math.min(255, Math.round(Y - 0.344 * cb - 0.714 * cr))); med[j + 2] = Math.max(0, Math.min(255, Math.round(Y + 1.772 * cb))); }
    }
  }
  return res;
}

// bufs — все фото одной квартиры сразу (знак ищется по совпадению между ними). Вернёт по каждому фото:
// { buf: очищенный JPEG до 2560 px, how: 'found' | 'cache' } или { buf: null, why } — знак не убран, фото клиенту нельзя
function cleanPhotos(bufs, platform, dir, key) {
  const imgs = bufs.map((b) => { try { return decodeImg(Buffer.from(b)); } catch { return null; } });
  const found = findMasks(imgs, platform, dir, key);
  return imgs.map((im, i) => {
    if (!im) return { buf: null, why: isImage(Buffer.from(bufs[i])) ? 'фото не прочиталось' : 'не фото (неизвестный формат)' };
    if (!found[i]) return { buf: null, why: 'знак площадки не найден' };
    try {
      if (found[i].direct) {   // ЦИАН: чистка и проверка по каждому фото отдельно
        const r = found[i].direct();
        if (!r.img) return { buf: null, why: r.why, ...(r.resid !== undefined ? { resid: r.resid } : {}) };
        return { buf: encodeImg(r.img), how: 'cian' + (r.marks > 1 ? '×' + r.marks : ''), resid: r.resid };
      }
      const f = found[i].make ? found[i].make() : found[i];
      if (!f) return { buf: null, why: 'знак площадки не найден' };
      const ok = (o, rr) => rr < RESID_MAX;   // контура знака не осталось
      let out = remove(im, f.mask, f.alpha, f.P, f.edge), r = fitScore(out, f.alpha), how = f.how;
      // запасную модель проверяем и по основной: по своей (смазанной) она не видела ясно оставшийся знак
      if (!ok(out, r) && f.alt) { const o2 = remove(im, f.mask, f.alt.alpha, f.alt.P, f.edge), r2 = Math.max(fitScore(o2, f.alt.alpha), fitScore(o2, f.alpha)); if (ok(o2, r2) || r2 < r) { out = o2; r = r2; how += '-alt'; } }
      if (!ok(out, r)) return { buf: null, why: 'после очистки остался след знака', resid: +r.toFixed(2) };   // клиенту нельзя
      return { buf: encodeImg(out), how, resid: +r.toFixed(2) };
    } catch (e) { return { buf: null, why: e.message }; }
  });
}

// ---------- отдельный поток, по одной квартире за раз ----------
if (!isMainThread && parentPort && workerData === 'wm') {   // только в своём потоке: wm.js подключает thumb.js
  parentPort.on('message', async ({ id, bufs, platform, dir, key }) => {
    await webpReady;
    let out; try { out = cleanPhotos(bufs, platform, dir, key); } catch (e) { out = { error: e.message }; }
    parentPort.postMessage({ id, out });
  });
}
let wk = null, seq = 0;
const wait = new Map();
function worker() {
  if (wk) return wk;
  wk = new Worker(__filename, { workerData: 'wm' }); wk.unref();
  wk.on('message', ({ id, out }) => { const p = wait.get(id); if (p) { wait.delete(id); p(out); } });
  const fail = (e) => { for (const p of wait.values()) p({ error: (e && e.message) || 'поток очистки упал' }); wait.clear(); wk = null; };
  wk.on('error', fail); wk.on('exit', fail);
  return wk;
}
// вернёт массив как у cleanPhotos или { error }
function cleanAsync(bufs, platform, dir, key) {
  return new Promise((ok) => { const id = ++seq; wait.set(id, ok); worker().postMessage({ id, bufs, platform, dir, key }); });
}
const hasCache = (dir, platform) => (platform === 'cian' && !!cianTpl()) || fs.existsSync(cacheFile(dir, platform)) || fs.existsSync(path.join(dir, 'wm2-' + platform.replace(/[^a-z]/g, '') + '.bin'));
const cachePath = cacheFile;

module.exports = { WM_V, OUT_V, webpReady, cleanPhotos, cleanAsync, hasCache, cachePath, _t: { cianTpl, cianLocate, cianClean, fitScore, loadCache, decodeImg, detectGroup, findMasks, estimateModel, edges, resizeArea, gray, ellipse } };
