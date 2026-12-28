'use strict';
// Test only: replaces TelegramStorage with one that keeps "messages" in memory + a folder. Never part of the image.
const fs = require('fs'), path = require('path');
const real = require('../server/lib/telegram');
const DIR = process.env.FAKE_DIR;
const f = (n) => path.join(DIR, n);
const flag = (n) => fs.existsSync(f(n));
const next = () => { let n = 0; try { n = Number(fs.readFileSync(f('next'), 'utf8')); } catch {} fs.writeFileSync(f('next'), String(++n)); return n; };
class Fake {
  constructor(o) { this.o = o; this.key = null; this.acct = (o.session || '').replace('sess-', ''); }
  sessionString() { return 'sess-' + this.acct; }
  async connect() { if (flag('offline')) throw new Error('offline'); }
  async disconnect() {}
  async isAuthorized() { if (flag('offline')) throw new Error('offline'); return !!this.acct && !flag('revoked'); }
  async me() { return { id: this.acct, name: 'Test ' + this.acct }; }
  async sendCode() { return { viaApp: true }; }
  async signIn(code) { if (code === '2fa') return { needPassword: true }; this.acct = String(code); return {}; }
  async checkPassword(p) { if (p !== 'pw') throw Object.assign(new Error('x'), { errorMessage: 'PASSWORD_HASH_INVALID' }); this.acct = 'A'; }
  async logout() {}
  uploadsLimited() { return flag('limited'); }
  async ensureChannel() { const n = f('chan-' + this.acct), created = !fs.existsSync(n); if (created) fs.mkdirSync(n); return { id: this.acct, hash: '1', title: 't', created }; }
  dir(ref) { return f('chan-' + (ref ? ref.id : this.acct)); }
  newUpload({ name, size, encrypt }) {
    const c = encrypt ? require('../server/lib/crypto').newCipher(encrypt) : null, b = []; const me = this; let cancel; const cancelled = new Promise((r) => { cancel = r; });
    return {
      async write(x) { if (flag('stuck')) { fs.appendFileSync(f('waiting'), 'x'); await cancelled; fs.appendFileSync(f('ended'), 'x'); throw new Error('Upload cancelled'); } b.push(Buffer.from(c ? c.encrypt(x) : x)); if (flag('slow')) await new Promise((r) => setTimeout(r, 50)); },
      async finish() { if (flag('failup')) throw new Error('fail'); const d = Buffer.concat(b); if (size >= 0 && d.length !== size) throw new Error('short'); const id = next(); fs.writeFileSync(path.join(me.dir(), id + ''), d); return { msgId: id, size: d.length, iv: c && c.iv }; },
      cancel() { cancel(); },
    };
  }
  async *readRange(p, s, e) { let d = fs.readFileSync(path.join(this.dir(p.chat), p.msgId + '')).subarray(s, e + 1); if (p.iv) d = require('../server/lib/crypto').applyCTR(this.key, p.iv, s, d); for (let o = 0; o < d.length; o += 1048576) yield d.subarray(o, o + 1048576); }
  async deleteMessages(parts, ref) { for (const p of parts) fs.rmSync(path.join(this.dir(ref), p.msgId + ''), { force: true }); }
  async listConversations() { return [{ key: 'c9', title: '../Chat', kind: 'channel', ref: { type: 'channel', id: '9' } }]; }
  async *scanMedia(ref, min) { for (const id of [501, 502]) if (id > min) yield { msg: { id, date: 1700000000, message: '' }, info: { name: 'a/b.txt', size: 3 }, ref }; }
  async backupIndex(j) { if (flag('offline')) throw new Error('offline'); fs.appendFileSync(f('backups-' + this.acct), JSON.stringify(j) + '\n'); return 1; }
  async findLatestIndex() { if (flag('nofind')) throw new Error('network'); try { const l = fs.readFileSync(f('backups-' + this.acct), 'utf8').trim().split('\n'); return { msgId: 1, data: JSON.parse(l.pop()) }; } catch { return null; } }
}
require.cache[require.resolve('../server/lib/telegram')].exports = { ...real, TelegramStorage: Fake, validateKey: async () => true, PART_SIZE: 1024 * 1024 };
