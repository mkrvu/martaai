'use strict';
// Уменьшенная копия фото для подборки: JPEG → JPEG не больше W px по длинной стороне.
// Без внешних программ: декодер и кодер jpeg-js лежат в vendor/ (лицензия BSD, см. vendor/jpeg-js/LICENSE).
// PNG, WebP и битые файлы не трогаем — вернётся null, и отдаётся оригинал.
// Сжатие занимает до секунды процессора на фото, поэтому идёт в отдельном потоке (thumbAsync), сервер не подвисает.
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

function isJpeg(buf) { return buf && buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8; }

// поворот из EXIF (фото с телефона часто хранятся «лёжа» с пометкой, как их повернуть)
function exifOrientation(buf) {
  let i = 2;
  while (i + 4 < buf.length && buf[i] === 0xff) {
    const mk = buf[i + 1], len = buf.readUInt16BE(i + 2);
    if (mk === 0xe1 && buf.toString('latin1', i + 4, i + 10) === 'Exif\0\0') {
      const t = i + 10, le = buf.toString('latin1', t, t + 2) === 'II';
      const u16 = (p) => le ? buf.readUInt16LE(p) : buf.readUInt16BE(p), u32 = (p) => le ? buf.readUInt32LE(p) : buf.readUInt32BE(p);
      try { const ifd = t + u32(t + 4), n = u16(ifd); for (let k = 0; k < n; k++) { const e = ifd + 2 + k * 12; if (u16(e) === 0x0112) return u16(e + 8); } } catch { return 1; }
      return 1;
    }
    if (mk === 0xda) break;
    i += 2 + len;
  }
  return 1;
}

// усреднение по площади (как «уменьшить» в редакторе): без лесенки, в отличие от выборки ближайшего пикселя
function shrink(src, sw, sh, dw, dh) {
  const out = Buffer.alloc(dw * dh * 4), fx = sw / dw, fy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * fy), y1 = Math.max(y0 + 1, Math.min(sh, Math.floor((y + 1) * fy)));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * fx), x1 = Math.max(x0 + 1, Math.min(sw, Math.floor((x + 1) * fx)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) { let i = (yy * sw + x0) * 4; for (let xx = x0; xx < x1; xx++, i += 4) { r += src[i]; g += src[i + 1]; b += src[i + 2]; n++; } }
      const o = (y * dw + x) * 4; out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
    }
  }
  return out;
}

// поворот/отражение по EXIF: 2 — зеркально, 3 — 180°, 4 — зеркально по вертикали, 5–8 — с поворотом на 90°
function orient(px, w, h, o) {
  if (o < 2 || o > 8) return { px, w, h };
  const sw = o >= 5, W = sw ? h : w, H = sw ? w : h, out = Buffer.alloc(W * H * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let X, Y;
    switch (o) {
      case 2: X = w - 1 - x; Y = y; break;
      case 3: X = w - 1 - x; Y = h - 1 - y; break;
      case 4: X = x; Y = h - 1 - y; break;
      case 5: X = y; Y = x; break;
      case 6: X = h - 1 - y; Y = x; break;
      case 7: X = h - 1 - y; Y = w - 1 - x; break;
      case 8: X = y; Y = w - 1 - x; break;
    }
    const s = (y * w + x) * 4, d = (Y * W + X) * 4;
    out[d] = px[s]; out[d + 1] = px[s + 1]; out[d + 2] = px[s + 2]; out[d + 3] = 255;
  }
  return { px: out, w: W, h: H };
}

// buf — исходный файл; вернёт Buffer уменьшенного JPEG или null (не JPEG, уже маленькое, не получилось)
function thumb(buf, W = 1080, q = 78) {
  if (!isJpeg(buf)) return null;
  const decode = require('./vendor/jpeg-js/decoder.js'), encode = require('./vendor/jpeg-js/encoder.js');
  let img;
  try { img = decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 60, maxMemoryUsageInMB: 400 }); } catch { return null; }
  const { width: w, height: h } = img;
  if (!w || !h) return null;
  const o = exifOrientation(buf), k = Math.min(1, W / Math.max(w, h));
  if (k >= 1 && buf.length < (W < 600 ? 60e3 : 250e3) && o < 2) return null;   // и так небольшое
  const dw = Math.max(1, Math.round(w * k)), dh = Math.max(1, Math.round(h * k));
  const r = orient(k < 1 ? shrink(img.data, w, h, dw, dh) : Buffer.from(img.data), dw, dh, o);
  const out = Buffer.from(encode({ data: r.px, width: r.w, height: r.h }, q).data);
  return out.length < buf.length || o >= 2 ? out : null;
}

// ---------- отдельный поток ----------
if (!isMainThread && parentPort && workerData === 'thumb') {   // только в своём потоке: wm.js подключает thumb.js
  parentPort.on('message', ({ id, buf, W, q }) => {
    let out = null; try { out = thumb(Buffer.from(buf), W, q); } catch { out = null; }
    parentPort.postMessage({ id, out });
  });
}
let wk = null, seq = 0;
const wait = new Map();
function worker() {
  if (wk) return wk;
  wk = new Worker(__filename, { workerData: 'thumb' });
  wk.unref();
  wk.on('message', ({ id, out }) => { const p = wait.get(id); if (p) { wait.delete(id); p(out ? Buffer.from(out) : null); } });
  const fail = () => { for (const p of wait.values()) p(null); wait.clear(); wk = null; };
  wk.on('error', fail); wk.on('exit', fail);
  return wk;
}
// очередь в одном потоке: фото сжимаются по одному, остальной сервер работает как обычно
function thumbAsync(buf, W = 1080, q = 78) {
  if (!isJpeg(buf)) return Promise.resolve(null);
  return new Promise((ok) => { const id = ++seq; wait.set(id, ok); worker().postMessage({ id, buf, W, q }); });
}

module.exports = { thumb, thumbAsync, isJpeg, exifOrientation };
