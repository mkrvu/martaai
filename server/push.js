'use strict';
// Web Push без зависимостей: VAPID (RFC 8292) и шифрование aes128gcm (RFC 8291)
const crypto = require('crypto');
const https = require('https');
const http = require('http');

const b64u = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// ключи VAPID: публичный (65 байт, несжатая точка P-256) уходит браузеру, приватный хранится только на сервере
function makeVapid() {
  const e = crypto.createECDH('prime256v1'); e.generateKeys();
  return { pub: b64u(e.getPublicKey()), priv: b64u(e.getPrivateKey()) };
}
function vapidJwt(aud, v, subject) {
  const pub = unb64u(v.pub);
  const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: v.priv, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) }, format: 'jwk' });
  const h = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const p = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const sig = crypto.sign('sha256', Buffer.from(h + '.' + p), { key, dsaEncoding: 'ieee-p1363' });
  return h + '.' + p + '.' + b64u(sig);
}
const hkdf = (salt, ikm, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));
function encrypt(sub, payload) {
  const ua = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const e = crypto.createECDH('prime256v1'); e.generateKeys();
  const as = e.getPublicKey(), secret = e.computeSecret(ua), salt = crypto.randomBytes(16);
  const ikm = hkdf(auth, secret, Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head, 0); head.writeUInt32BE(4096, 16); head[20] = 65;
  return Buffer.concat([head, as, body]);
}
// → код ответа push-сервиса (201 — доставлено; 404/410 — подписка больше не действует)
function sendPush(sub, data, v, subject) {
  return new Promise((ok) => {
    let u; try { u = new URL(sub.endpoint); } catch (e) { return ok(0); }
    let body; try { body = encrypt(sub, JSON.stringify(data)); } catch (e) { return ok(0); }
    const req = (u.protocol === 'http:' ? http : https).request(u, { method: 'POST', timeout: 15000, headers: {
      'content-type': 'application/octet-stream', 'content-encoding': 'aes128gcm', 'content-length': body.length, ttl: '86400', urgency: 'high',
      authorization: 'vapid t=' + vapidJwt(u.origin, v, subject) + ', k=' + v.pub,
    } }, (res) => { res.resume(); ok(res.statusCode); });
    req.on('error', () => ok(0)); req.on('timeout', () => { req.destroy(); ok(0); });
    req.end(body);
  });
}
module.exports = { makeVapid, sendPush, encrypt, vapidJwt, b64u, unb64u };
