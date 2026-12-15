'use strict';
// Telegram Bot API через туннель (TG_API). Повтор при 429 (retry_after), очередь отправки, чтобы не упереться в лимиты.
function createTg({ cfg, log = console.log }) {
  const base = cfg.TG_API + '/bot' + cfg.BOT_TOKEN + '/';
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  async function call(method, body = {}, timeout = 40000) {
    for (let i = 0; i < 4; i++) {
      let d;
      try {
        const r = await fetch(base + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
        d = await r.json();
      } catch (e) { if (i === 3) throw e; await sleep(2000 * (i + 1)); continue; }
      if (d.ok) return d.result;
      if (d.error_code === 429) { await sleep(((d.parameters && d.parameters.retry_after) || 3) * 1000 + 200); continue; }
      const e = new Error(method + ': ' + (d.description || d.error_code)); e.code = d.error_code; throw e;
    }
    throw new Error(method + ': не удалось');
  }
  // Очередь отправки: не чаще ~20 сообщений в секунду всего и одного в 400 мс в один чат
  let chain = Promise.resolve();
  const lastByChat = new Map();
  function send(method, body) {
    const p = chain.then(async () => {
      const last = lastByChat.get(body.chat_id) || 0, w = last + 400 - Date.now();
      if (w > 0) await sleep(w);
      lastByChat.set(body.chat_id, Date.now());
      if (lastByChat.size > 5000) lastByChat.clear();
      return call(method, body);
    });
    chain = p.catch(() => {}).then(() => sleep(50));
    return p;
  }
  const msg = (chat_id, text, extra = {}) => send('sendMessage', { chat_id, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra })
    .catch((e) => { if (e.code === 403) return null; log('sendMessage: ' + e.message); return null; });   // 403 — пользователь заблокировал бота
  return { call, send, msg };
}
module.exports = { createTg };
