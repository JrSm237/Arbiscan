'use strict';
class Telegram {
  constructor({ token, chatId }) { this.token = token; this.chatId = chatId; this.lastError = null; }
  get linked() { return Boolean(this.token && this.chatId); }
  async send(html) {
    if (!this.linked) return false;
    try {
      const r = await fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ chat_id: this.chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true }),
      });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) throw new Error(j.description || `HTTP ${r.status}`);
      this.lastError = null;
      return true;
    } catch (e) { this.lastError = e.message; return false; }
  }
}
module.exports = { Telegram };
