'use strict';
// Голосовое из браузера (WebM/Opus от MediaRecorder) → OGG/Opus, который Telegram показывает как голосовое сообщение.
// Перекладываем те же пакеты Opus в другой контейнер, без перекодирования и без внешних программ.

const ID = { SEGMENT: 0x18538067, TRACKS: 0x1654ae6b, TRACK: 0xae, CODEC_ID: 0x86, CODEC_PRIV: 0x63a2, AUDIO: 0xe1, CHANNELS: 0x9f,
  CLUSTER: 0x1f43b675, SIMPLE: 0xa3, GROUP: 0xa0, BLOCK: 0xa1, TRACK_NUM: 0xd7 };
const MASTER = new Set([ID.SEGMENT, ID.TRACKS, ID.TRACK, ID.AUDIO, ID.CLUSTER, ID.GROUP]);

function vint(b, p, keepMarker) {
  const first = b[p];
  if (first === undefined) return null;
  let len = 1, mask = 0x80;
  while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
  if (len > 8 || p + len > b.length) return null;
  let v = keepMarker ? first : first & (mask - 1), allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < len; i++) { v = v * 256 + b[p + i]; if (b[p + i] !== 0xff) allOnes = false; }
  return { v, len, unknown: !keepMarker && allOnes };
}

// длительность пакета Opus в отсчётах 48 кГц (по байту TOC)
function samples(pkt) {
  if (!pkt.length) return 0;
  const toc = pkt[0], cfg = toc >> 3;
  const ms = cfg < 12 ? [10, 20, 40, 60][cfg & 3] : cfg < 16 ? [10, 20][cfg & 1] : [2.5, 5, 10, 20][cfg & 3];
  const c = toc & 3, frames = c === 0 ? 1 : c < 3 ? 2 : (pkt[1] || 0) & 0x3f;
  return Math.round(frames * ms * 48);
}

function parseWebm(b) {
  let p = 0, codec = '', priv = null, channels = 1, track = null, cur = {};
  const pkts = [];
  while (p < b.length) {
    const id = vint(b, p, true); if (!id) break;
    const sz = vint(b, p + id.len, false); if (!sz) break;
    const start = p + id.len + sz.len;
    if (MASTER.has(id.v)) {
      if (id.v === ID.TRACK) { cur = {}; }
      p = start; continue;
    }
    const end = sz.unknown ? b.length : Math.min(b.length, start + sz.v);
    const d = b.subarray(start, end);
    if (id.v === ID.CODEC_ID) { cur.codec = d.toString('latin1'); if (/OPUS/.test(cur.codec)) codec = cur.codec; }
    else if (id.v === ID.TRACK_NUM) { cur.num = d.reduce((a, x) => a * 256 + x, 0); if (track == null) track = cur.num; }
    else if (id.v === ID.CODEC_PRIV) priv = Buffer.from(d);
    else if (id.v === ID.CHANNELS) channels = d.reduce((a, x) => a * 256 + x, 0) || 1;
    else if (id.v === ID.SIMPLE || id.v === ID.BLOCK) {
      const tn = vint(d, 0, false); if (!tn) break;
      const flags = d[tn.len + 2];
      if (flags & 0x06) throw new Error('голосовое в неожиданном формате (lacing)');
      if (track == null || tn.v === track) pkts.push(Buffer.from(d.subarray(tn.len + 3)));
    }
    p = end;
  }
  if (!/OPUS/.test(codec)) throw new Error('голосовое не в Opus');
  return { pkts, priv, channels };
}

const CRC = (() => { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let r = i << 24; for (let k = 0; k < 8; k++) r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0; t[i] = r >>> 0; } return t; })();
function crc(buf) { let c = 0; for (let i = 0; i < buf.length; i++) c = ((c << 8) ^ CRC[((c >>> 24) ^ buf[i]) & 0xff]) >>> 0; return c >>> 0; }

function page(data, granule, serial, seq, type) {
  const segs = []; let n = data.length;
  while (n >= 255) { segs.push(255); n -= 255; }
  segs.push(n);
  const h = Buffer.alloc(27 + segs.length);
  h.write('OggS', 0, 'latin1'); h[4] = 0; h[5] = type;
  h.writeBigInt64LE(BigInt(granule), 6); h.writeUInt32LE(serial, 14); h.writeUInt32LE(seq, 18); h.writeUInt32LE(0, 22);
  h[26] = segs.length; segs.forEach((s, i) => { h[27 + i] = s; });
  const pg = Buffer.concat([h, data]);
  pg.writeUInt32LE(crc(pg), 22);
  return pg;
}

// → { ogg: Buffer, duration: секунды }
function webmToOgg(buf) {
  const { pkts, priv, channels } = parseWebm(buf);
  if (!pkts.length) throw new Error('голосовое пустое');
  let head = priv && priv.subarray(0, 8).toString('latin1') === 'OpusHead' ? priv : null;
  if (!head) {
    head = Buffer.alloc(19); head.write('OpusHead', 0, 'latin1'); head[8] = 1; head[9] = channels;
    head.writeUInt16LE(312, 10); head.writeUInt32LE(48000, 12); head.writeInt16LE(0, 16); head[18] = 0;
  }
  const preskip = head.readUInt16LE(10);
  const vendor = Buffer.from('marta', 'latin1'), tags = Buffer.alloc(8 + 4 + vendor.length + 4);
  tags.write('OpusTags', 0, 'latin1'); tags.writeUInt32LE(vendor.length, 8); vendor.copy(tags, 12); tags.writeUInt32LE(0, 12 + vendor.length);
  const serial = (Math.random() * 0xffffffff) >>> 0, out = [page(head, 0, serial, 0, 0x02), page(tags, 0, serial, 1, 0)];
  let gran = preskip, seq = 2;
  pkts.forEach((pk, i) => { gran += samples(pk); out.push(page(pk, gran, serial, seq++, i === pkts.length - 1 ? 0x04 : 0)); });
  return { ogg: Buffer.concat(out), duration: Math.max(1, Math.round((gran - preskip) / 48000)) };
}

module.exports = { webmToOgg };
