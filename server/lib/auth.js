'use strict';
// Password for the setup page (scrypt), in-memory sessions, and encryption of secrets kept on disk.
const crypto = require('crypto');

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SESSION_MS = 12 * 60 * 60 * 1000;
const COOKIE = 't2d_sid';
const bad = (msg, code = 'EINVAL') => Object.assign(new Error(msg), { code });

function hashPassword(password) {
  const p = String(password || '');
  if (p.length < 10) throw bad('The password needs at least 10 characters');
  const salt = crypto.randomBytes(16);
  return { salt: salt.toString('base64'), hash: crypto.scryptSync(p.normalize('NFC'), salt, 32, SCRYPT).toString('base64') };
}
function checkPassword(password, rec) {
  const h = crypto.scryptSync(String(password || '').normalize('NFC'), Buffer.from(rec.salt, 'base64'), 32, SCRYPT);
  return crypto.timingSafeEqual(h, Buffer.from(rec.hash, 'base64'));
}

class Sessions {
  constructor() { this.map = new Map(); this.fails = 0; this.blockedUntil = 0; }
  create() {
    const id = crypto.randomBytes(32).toString('hex');
    this.map.set(id, Date.now() + SESSION_MS);
    return id;
  }
  cookie(id) { return `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${id ? SESSION_MS / 1000 : 0}`; }
  idOf(req) {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})`).exec(req.headers.cookie || '');
    return m ? m[1] : null;
  }
  valid(req) {
    const id = this.idOf(req), until = id && this.map.get(id);
    if (!until) return false;
    if (until < Date.now()) { this.map.delete(id); return false; }
    return true;
  }
  /** Five wrong passwords in a row: wait 30 s, doubling up to 15 min. */
  login(password, rec) {
    const wait = Math.ceil((this.blockedUntil - Date.now()) / 1000);
    if (wait > 0) throw bad(`Too many attempts. Try again in ${wait} s.`, 'ERATE');
    if (!checkPassword(password, rec)) {
      this.fails++;
      if (this.fails >= 5) this.blockedUntil = Date.now() + Math.min(30000 * 2 ** (this.fails - 5), 900000);
      throw bad('Wrong password', 'EAUTH');
    }
    this.fails = 0;
    return this.create();
  }
}

/** AES-256-GCM box for the Telegram session and app key inside config.json. */
class SecretBox {
  constructor(key) { if (key.length !== 32) throw new Error('secret.key must hold 32 bytes'); this.key = key; }
  seal(text) {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const d = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
    return 'g1:' + Buffer.concat([iv, c.getAuthTag(), d]).toString('base64');
  }
  open(box) {
    if (!String(box).startsWith('g1:')) throw new Error('unknown secret format');
    const b = Buffer.from(box.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  }
}

module.exports = { hashPassword, checkPassword, Sessions, SecretBox, bad };
