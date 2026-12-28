'use strict';
const bigInt = require('big-integer');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');
const { applyCTR, newCipher } = require('./crypto');

const CHANNEL_TITLE = 'Tele2Drive CasaOS';
// Own mark and names: the Windows app on the same account keeps its own channel and index.
const CHANNEL_MARK = '#tele2drive-casaos-v1';
const INDEX_FILE_NAME = 'tele2drive-casaos-index.json';
const INDEX_KEEP = 3; // index backups kept in the channel
const NO_ANSWER_MS = 120 * 1000; // a piece without an answer for this long is sent again
const CHUNK = 1024 * 1024;
const UP_PART = 512 * 1024;
const UP_BIG = 10 * 1024 * 1024;
const UP_PARALLEL = 6; // pieces on their way at once, all uploads together
const DOWN_PARALLEL = 16;
const DOWN_WAIT_MS = 4 * 60 * 1000; // a reader is told about a failure after waiting this long
const PART_SIZE = 1900 * 1024 * 1024;

const EXT_MIME = {
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/webm': '.webm',
  'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'audio/x-flac': '.flac', 'audio/flac': '.flac',
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf',
  'application/zip': '.zip', 'application/vnd.android.package-archive': '.apk',
};

/** Rejects when `p` takes longer than `ms` (a dead connection otherwise waits forever). */
function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => {
    t = setTimeout(() => rej(Object.assign(new Error(`No answer from Telegram (${what})`), { stalled: true })), ms);
  })]).finally(() => clearTimeout(t));
}

/**
 * Keeps to the speed Telegram allows. When it answers "wait N seconds", everything in the queue waits, not only the
 * piece that got the answer: pieces sent meanwhile are refused too and only make the wait longer.
 */
class Pace {
  constructor(parallel, onWait) { this.max = this.slots = parallel; this.onWait = onWait; this.busy = 0; this.good = 0; this.until = 0; this.queue = []; this.timer = null; }
  turn() { return new Promise((r) => { this.queue.push(r); this._next(); }); }
  done(ok) {
    this.busy--;
    if (ok && this.slots < this.max && ++this.good >= 40) { this.slots++; this.good = 0; }
    this._next();
  }
  wait(seconds) {
    const now = Date.now();
    if (now >= this.until) this.slots = Math.max(1, Math.floor(this.slots / 2)); // once per pause
    this.good = 0;
    this.until = Math.max(this.until, now + seconds * 1000 + 250);
    if (this.onWait) this.onWait(seconds);
  }
  _next() {
    while (this.queue.length && this.busy < this.slots) {
      const ms = this.until - Date.now();
      if (ms > 0) {
        if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this._next(); }, ms);
        return;
      }
      this.busy++;
      this.queue.shift()();
    }
  }
}

/**
 * Closes a client for good. The library's disconnect() leaves its ping loop running, which reconnects later,
 * and it forgets to close the extra connections used for transfers.
 */
async function closeClient(client) {
  const extra = [...(client._exportedSenderPromises || new Map()).values()];
  try { await client.destroy(); } catch {}
  for (const p of extra) Promise.resolve(p).then((s) => s && s.disconnect()).catch(() => {});
}

function dateName(msg) {
  const d = new Date((msg.date || 0) * 1000);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

function largestPhoto(photo) {
  let best = { type: 'x', size: 0 };
  for (const s of photo.sizes || []) {
    if (s instanceof Api.PhotoStrippedSize || s instanceof Api.PhotoPathSize || s instanceof Api.PhotoCachedSize) continue;
    const size = s.sizes ? Math.max(...s.sizes) : s.size || 0;
    if (s.type && size >= best.size) best = { type: s.type, size };
  }
  return best;
}

function mediaInfo(msg, { includeShort = false } = {}) {
  const m = msg && msg.media;
  if (!m) return null;
  if (m.photo && m.photo.sizes) {
    const f = largestPhoto(m.photo);
    if (!f.size) return null;
    return { name: `photo_${dateName(msg)}_${msg.id}.jpg`, size: f.size, mime: 'image/jpeg', thumb: f.type };
  }
  const doc = m.document;
  if (!doc || !doc.attributes) return null;
  const at = (cls) => doc.attributes.find((a) => a instanceof cls);
  if (at(Api.DocumentAttributeSticker)) return null;
  const animated = at(Api.DocumentAttributeAnimated);
  if (!includeShort && animated) return null;
  const audio = at(Api.DocumentAttributeAudio);
  if (!includeShort && audio && audio.voice) return null;
  const video = at(Api.DocumentAttributeVideo);
  if (!includeShort && video && video.roundMessage) return null;
  const mime = (doc.mimeType || '').split(';')[0].trim().toLowerCase();
  let name = at(Api.DocumentAttributeFilename) && at(Api.DocumentAttributeFilename).fileName;
  if (!name && audio && (audio.performer || audio.title)) {
    name = [audio.performer, audio.title].filter(Boolean).join(' - ') + (EXT_MIME[mime] || '.mp3');
  }
  if (!name) name = `${video ? 'video' : animated ? 'gif' : audio ? 'audio' : 'file'}_${dateName(msg)}_${msg.id}${EXT_MIME[mime] || ''}`;
  return { name, size: Number(doc.size), mime };
}

class TelegramStorage {
  constructor({ apiId, apiHash, session, log }) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.log = log || (() => {});
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, {
      connectionRetries: 8,
      autoReconnect: true,
      deviceModel: 'Tele2Drive CasaOS',
      appVersion: '1.0.0',
      systemVersion: 'Linux',
    });
    this.client.setLogLevel('error');
    this.peer = null;
    this.key = null;
    this._msgCache = new Map();
    this._login = null;
    const said = {};
    const note = (what) => (s) => {
      if (Date.now() - (said[what] || 0) < 600000) return;
      said[what] = Date.now();
      this.log(`Telegram is limiting the ${what} speed of this account, waiting as asked (${s} s this time)`);
    };
    this._up = new Pace(UP_PARALLEL, note('upload'));
    this._down = new Pace(DOWN_PARALLEL, note('download'));
  }

  /** True while Telegram is making uploads wait (and for a minute after). */
  uploadsLimited() { return this._up.until > 0 && Date.now() < this._up.until + 60000; }

  sessionString() { return this.client.session.save(); }
  async connect() { await this.client.connect(); }
  async disconnect() { await closeClient(this.client); }
  /** true/false when Telegram answered; throws on network trouble (which is not a sign-out). */
  async isAuthorized() {
    try {
      await withTimeout(this.client.invoke(new Api.updates.GetState()), 30000, 'session check');
      return true;
    } catch (e) {
      if (e.code === 401 || /^(AUTH_KEY|SESSION_|USER_DEACTIVATED)/.test(e.errorMessage || '')) return false;
      throw e;
    }
  }

  /** A piece got no answer: ask for a reconnect first, then drop that connection so the next piece opens a new one. */
  _stalled(sender) {
    const now = Date.now();
    if (!sender || sender._t2dDropped || now - (this._lastStall || 0) < 30000) return;
    this._lastStall = now;
    if (!sender._t2dReconnected && typeof sender.reconnect === 'function') {
      sender._t2dReconnected = true;
      this.log('no answer from Telegram, reconnecting');
      try { sender.reconnect(); } catch (e) { this.log('reconnect failed:', e.message); }
      return;
    }
    this.log('still no answer, opening a new connection');
    sender._t2dDropped = true;
    for (const [dc, p] of this.client._exportedSenderPromises || []) {
      Promise.resolve(p).then((s) => { if (s === sender) this.client._exportedSenderPromises.delete(dc); }).catch(() => {});
    }
    if (sender !== this.client._sender) Promise.resolve(sender.disconnect && sender.disconnect()).catch(() => {});
  }

  async me() {
    const u = await this.client.getMe();
    return { id: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(' '), username: u.username || '', phone: u.phone || '' };
  }

  async sendCode(phone) {
    const r = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, String(phone).trim());
    this._login = { phone: String(phone).trim(), hash: r.phoneCodeHash };
    return { viaApp: !!r.isCodeViaApp };
  }

  async signIn(code) {
    if (!this._login) throw new Error('Request a code first');
    try {
      await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this._login.phone,
        phoneCodeHash: this._login.hash,
        phoneCode: String(code).trim(),
      }));
      return { needPassword: false };
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  async checkPassword(password) {
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd, String(password));
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    return true;
  }

  async qrLogin(onToken, cancel) {
    const creds = { apiId: this.apiId, apiHash: this.apiHash };
    let scanned = false, wake = null;
    const handler = (u) => { if (u instanceof Api.UpdateLoginToken) { scanned = true; if (wake) wake(); } };
    this.client.addEventHandler(handler);
    const exportToken = () => this.client.invoke(new Api.auth.ExportLoginToken({ apiId: creds.apiId, apiHash: creds.apiHash, exceptIds: [] }));
    const normalize = async (r) => {
      if (r instanceof Api.auth.LoginTokenMigrateTo) {
        await this.client._switchDC(r.dcId);
        r = await this.client.invoke(new Api.auth.ImportLoginToken({ token: r.token }));
      }
      if (r instanceof Api.auth.LoginTokenSuccess) return { done: true };
      return { done: false, token: r };
    };
    try {
      while (!cancel.cancelled) {
        let r;
        try { r = await exportToken(); }
        catch (e) {
          if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
          throw e;
        }
        const t = await normalize(r);
        if (t.done) return { needPassword: false };
        const url = 'tg://login?token=' + Buffer.from(t.token.token).toString('base64url');
        onToken(url, t.token.expires * 1000);
        const wait = Math.max(5000, Math.min(t.token.expires * 1000 - Date.now() - 2000, 30000));
        await new Promise((resolve) => { wake = resolve; cancel.wake = resolve; setTimeout(resolve, wait); });
        wake = null;
        if (scanned) {
          scanned = false;
          try {
            const t2 = await normalize(await exportToken());
            if (t2.done) return { needPassword: false };
          } catch (e) {
            if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
            throw e;
          }
        }
      }
      throw Object.assign(new Error('QR sign-in cancelled'), { cancelled: true });
    } finally {
      this.client.removeEventHandler(handler);
      cancel.wake = null;
    }
  }

  async logout() { try { await this.client.invoke(new Api.auth.LogOut()); } catch {} }

  async ensureChannel(saved) {
    if (saved && saved.id && saved.hash) {
      this.peer = new Api.InputPeerChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) });
      try {
        await this.client.invoke(new Api.channels.GetChannels({
          id: [new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) })],
        }));
        return { ...saved, created: false };
      } catch (e) {
        // Only a channel Telegram says is gone may be replaced. On network trouble: fail and retry later.
        if (!/^CHANNEL_(INVALID|PRIVATE)/.test(e.errorMessage || '')) throw e;
        this.log('saved channel is not available, searching again:', e.message);
        this.peer = null;
      }
    }
    for await (const d of this.client.iterDialogs({})) {
      const ent = d.entity;
      if (ent instanceof Api.Channel && ent.creator && ent.title === CHANNEL_TITLE) {
        // An error here must not lead to a second, empty storage channel: let it propagate.
        const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
        if ((full.fullChat.about || '').includes(CHANNEL_MARK)) {
          this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
          return { id: ent.id.toString(), hash: ent.accessHash.toString(), title: ent.title, created: false };
        }
      }
    }
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: CHANNEL_TITLE,
      about: `Tele2Drive storage. Do not delete messages here. ${CHANNEL_MARK}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    return { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
  }

  async createChannel(title) {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: String(title).slice(0, 120),
      about: 'Tele2Drive folder channel. #tele2drive-folder',
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    return { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title };
  }

  async renameChannel(ref, title) {
    await this.client.invoke(new Api.channels.EditTitle({
      channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }),
      title: String(title).slice(0, 120),
    }));
  }

  peerOf(ref) {
    if (!ref) return this.peer;
    if (ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    throw new Error('Unknown chat type');
  }

  newUpload({ name, size, ref, encrypt, onProgress }) {
    const tg = this;
    const fileId = bigInt.randBetween(bigInt(1), bigInt('9223372036854775807'));
    const cipher = encrypt ? newCipher(encrypt) : null;
    const known = Number.isFinite(size) && size >= 0;
    let big = known ? size > UP_BIG : null;
    const totalKnown = known ? Math.max(1, Math.ceil(size / UP_PART)) : -1;
    let pending = [], pendingSize = 0, idx = 0, received = 0, sent = 0, error = null, cancelled = false;
    const flying = new Set();

    const sendPart = (i, bytes, total) => {
      const p = (async () => {
        for (let attempt = 0; ; attempt++) {
          let sender, ok = false;
          await tg._up.turn();
          try {
            if (cancelled) throw new Error('Upload cancelled');
            sender = await withTimeout(tg.client.getSender(tg.client.session.dcId), NO_ANSWER_MS, 'connect');
            const r = await withTimeout(sender.send(big
              ? new Api.upload.SaveBigFilePart({ fileId, filePart: i, fileTotalParts: total, bytes })
              : new Api.upload.SaveFilePart({ fileId, filePart: i, bytes })), NO_ANSWER_MS, 'upload');
            if (r === false) throw new Error('Telegram did not keep a piece');
            ok = true;
            sent += bytes.length;
            if (onProgress) onProgress(sent);
            return;
          } catch (e) {
            if (cancelled) throw e;
            if (e.stalled) tg._stalled(sender);
            if (e.seconds) { tg._up.wait(e.seconds); attempt--; continue; }
            if (attempt >= 6) throw e;
          } finally {
            tg._up.done(ok);
          }
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        }
      })();
      flying.add(p);
      p.catch((e) => { error = error || e; }).finally(() => flying.delete(p));
      return p;
    };

    const take = (n) => {
      const out = Buffer.allocUnsafe(n);
      let o = 0;
      while (o < n) {
        const b = pending[0];
        const k = Math.min(b.length, n - o);
        b.copy(out, o, 0, k);
        o += k;
        if (k === b.length) pending.shift(); else pending[0] = b.subarray(k);
      }
      pendingSize -= n;
      return out;
    };

    const flush = async (last) => {
      const ready = () => {
        if (big === null || pendingSize === 0) return false;
        return known ? pendingSize >= UP_PART || last : pendingSize > UP_PART;
      };
      while (ready()) {
        while (flying.size >= UP_PARALLEL) await Promise.race(flying).catch(() => {});
        if (error) throw error;
        const n = Math.min(UP_PART, pendingSize);
        sendPart(idx++, take(n), totalKnown);
      }
    };

    return {
      async write(buf) {
        if (error) throw error;
        if (!buf || !buf.length) return;
        const out = cipher ? cipher.encrypt(buf) : buf;
        const b = Buffer.from(out);
        pending.push(b);
        pendingSize += b.length;
        received += b.length;
        if (big === null && received > UP_BIG) big = true;
        await flush(false);
      },
      async finish(caption) {
        if (big === null) big = false;
        await flush(true);
        if (!known && pendingSize > 0) {
          await Promise.all([...flying]).catch(() => {});
          if (error) throw error;
          const total = idx + 1;
          await sendPart(idx++, take(pendingSize), big ? total : -1);
        }
        await Promise.all([...flying]).catch(() => {});
        if (error) throw error;
        if (known && received !== size) throw new Error(`Incomplete upload: ${received} of ${size} bytes`);
        if (!received) throw new Error('Empty files are not sent to Telegram');
        const parts = Math.max(idx, 1);
        const file = big
          ? new Api.InputFileBig({ id: fileId, parts, name })
          : new Api.InputFile({ id: fileId, parts, name, md5Checksum: '' });
        const msg = await tg.client.sendFile(ref ? tg.peerOf(ref) : tg.peer, {
          file,
          caption: String(caption || '').slice(0, 1000),
          parseMode: false, // file names are not markdown
          forceDocument: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName: name })],
        });
        // Never report success unless Telegram really holds every byte.
        const stored = msg && msg.media && msg.media.document ? Number(msg.media.document.size) : -1;
        if (stored !== received) {
          if (msg && msg.id) tg.deleteMessages([{ msgId: msg.id }], ref).catch(() => {});
          throw new Error(`Telegram stored ${stored} of ${received} bytes`);
        }
        const ck = (ref ? `${ref.type}${ref.id || ''}` : 'main') + ':' + msg.id;
        if (tg._msgCache.size > 5000) tg._msgCache.clear();
        tg._msgCache.set(ck, { msg, at: Date.now() });
        return { msgId: msg.id, size: received, iv: cipher ? cipher.iv : null };
      },
      cancel() { cancelled = true; },
      get received() { return received; },
    };
  }

  async uploadBuffer({ name, buffer, ref, encrypt, caption }) {
    const up = this.newUpload({ name, size: buffer.length, ref, encrypt });
    for (let o = 0; o < buffer.length; o += UP_PART) await up.write(buffer.subarray(o, o + UP_PART));
    return up.finish(caption);
  }

  async deleteMessages(parts, ref) {
    const ids = [...new Set((parts || []).map((p) => p.msgId).filter(Number.isInteger))];
    if (!ids.length) return;
    if (ref && ref.type !== 'channel') return;
    const channel = ref ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }) : this.peer;
    for (let i = 0; i < ids.length; i += 100) {
      const slice = ids.slice(i, i + 100);
      try {
        await this.client.invoke(new Api.channels.DeleteMessages({ channel, id: slice }));
      } catch (e) {
        this.log('could not delete Telegram messages:', e.message);
      }
      for (const id of slice) this._msgCache.delete((ref ? `${ref.type}${ref.id || ''}` : 'main') + ':' + id);
    }
  }

  _open(part, offset, buf) {
    if (!part || !part.iv) return buf;
    if (!this.key) throw Object.assign(new Error('This file is encrypted: unlock encryption in Tele2Drive first'), { code: 'EACCES' });
    return applyCTR(this.key, part.iv, offset, buf);
  }

  async _message(part, fresh) {
    const ref = part && typeof part === 'object' ? part.chat : null;
    const msgId = part && typeof part === 'object' ? part.msgId : part;
    const ck = (ref ? `${ref.type}${ref.id || ''}` : 'main') + ':' + msgId;
    const cached = this._msgCache.get(ck);
    if (!fresh && cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.msg;
    const [msg] = await this.client.getMessages(this.peerOf(ref), { ids: [msgId] });
    if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
      throw Object.assign(new Error(`Telegram message ${msgId} no longer exists`), { code: 'ENOENT' });
    }
    if (this._msgCache.size > 5000) this._msgCache.clear();
    this._msgCache.set(ck, { msg, at: Date.now() });
    return msg;
  }

  _location(msg, part) {
    if (msg.media.document) {
      const d = msg.media.document;
      return {
        dcId: d.dcId,
        loc: new Api.InputDocumentFileLocation({ id: d.id, accessHash: d.accessHash, fileReference: d.fileReference, thumbSize: '' }),
      };
    }
    const ph = msg.media.photo;
    const thumb = (part && part.thumb) || largestPhoto(ph).type;
    return {
      dcId: ph.dcId,
      loc: new Api.InputPhotoFileLocation({ id: ph.id, accessHash: ph.accessHash, fileReference: ph.fileReference, thumbSize: thumb }),
    };
  }

  async _getChunk(part, offset, state) {
    const started = Date.now();
    for (let attempt = 0; attempt < 5; attempt++) {
      let sender, ok = false;
      await this._down.turn();
      try {
        const msg = await this._message(part, attempt > 0 && !!state.refRefresh);
        const { dcId: docDc, loc } = this._location(msg, part);
        sender = await withTimeout(this.client.getSender(state.dcId || docDc), 60000, 'connect');
        const r = await withTimeout(this.client.invokeWithSender(new Api.upload.GetFile({
          location: loc,
          offset: bigInt(offset),
          limit: CHUNK,
          precise: false,
          cdnSupported: false,
        }), sender), 60000, 'download');
        ok = true;
        return Buffer.from(r.bytes);
      } catch (e) {
        const m = e.errorMessage || '';
        if (e.code === 'ENOENT') throw e;
        if (e.stalled) this._stalled(sender);
        if (m.startsWith('FILE_REFERENCE')) { state.refRefresh = true; continue; }
        if (e.newDc || m.startsWith('FILE_MIGRATE')) { state.dcId = e.newDc; continue; }
        if (e.seconds) {
          this._down.wait(e.seconds);
          if (Date.now() - started + e.seconds * 1000 > DOWN_WAIT_MS) throw e;
          attempt--;
          continue;
        }
        if (attempt >= 4) throw e;
      } finally {
        this._down.done(ok);
      }
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
    throw new Error('Download failed');
  }

  async *readRange(part, start, end) {
    if (end < start) return;
    if (part && part.iv && !this.key) this._open(part, 0, Buffer.alloc(0));
    const first = Math.floor(start / CHUNK) * CHUNK;
    const offsets = [];
    for (let o = first; o <= end; o += CHUNK) offsets.push(o);
    const state = {};
    const pending = [];
    let next = 0, parallel = 1, read = 0;
    const launch = () => { while (pending.length < parallel && next < offsets.length) { const o = offsets[next++]; const p = this._getChunk(part, o, state); p.catch(() => {}); pending.push({ o, p }); } };
    launch();
    while (pending.length) {
      const { o, p } = pending.shift();
      const buf = this._open(part, o, await p);
      if (++read >= 2) parallel = 4;
      launch();
      const s = Math.max(start - o, 0);
      const e = Math.min(end - o + 1, buf.length);
      if (s < e) yield buf.subarray(s, e);
      if (buf.length < CHUNK && o + buf.length <= end) throw new Error('Telegram returned less data than expected');
    }
  }

  async listConversations() {
    const mine = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const list = [{ key: 'self', title: 'Saved Messages', kind: 'self', ref: { type: 'self' } }];
    for await (const d of this.client.iterDialogs({})) {
      const e = d.entity;
      if (e instanceof Api.Channel) {
        if (e.left || e.id.toString() === mine) continue;
        list.push({ key: 'c' + e.id, title: e.title || 'Untitled', kind: e.megagroup ? 'group' : 'channel', ref: { type: 'channel', id: e.id.toString(), hash: e.accessHash.toString() } });
      } else if (e instanceof Api.Chat) {
        if (e.deactivated || e.left || e.migratedTo) continue;
        list.push({ key: 'g' + e.id, title: e.title || 'Untitled', kind: 'group', ref: { type: 'chat', id: e.id.toString() } });
      }
    }
    return list;
  }

  async *scanMedia(ref, minId) {
    const peer = ref.type === 'self' ? 'me' : this.peerOf(ref);
    const seen = new Set();
    const filters = [new Api.InputMessagesFilterPhotoVideo(), new Api.InputMessagesFilterDocument(), new Api.InputMessagesFilterMusic()];
    for (const filter of filters) {
      for await (const msg of this.client.iterMessages(peer, { filter, minId: minId || 0, waitTime: 1 })) {
        if (!msg || seen.has(msg.id)) continue;
        seen.add(msg.id);
        const info = mediaInfo(msg);
        if (info) yield { msg, info, ref };
      }
    }
  }

  async backupIndex(json) {
    const buf = Buffer.from(JSON.stringify(json));
    const r = await this.uploadBuffer({ name: INDEX_FILE_NAME, buffer: buf, caption: `${CHANNEL_MARK} index rev ${json.rev}` });
    try {
      await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer, id: r.msgId, silent: true }));
    } catch {}
    try {
      const olds = [];
      for await (const m of this.client.iterMessages(this.peer, { limit: 200, search: INDEX_FILE_NAME })) {
        if (!m || m.id === r.msgId) continue;
        const name = m.media && m.media.document && m.media.document.attributes
          ? m.media.document.attributes.find((a) => a.fileName)?.fileName : null;
        if (name === INDEX_FILE_NAME) olds.push(m.id);
      }
      olds.sort((a, b) => b - a).splice(0, INDEX_KEEP - 1); // keep the newest ones as a safety net
      if (olds.length) {
        for (let i = 0; i < olds.length; i += 100) {
          await this.client.invoke(new Api.channels.DeleteMessages({ channel: this.peer, id: olds.slice(i, i + 100) }));
        }
        for (const id of olds) this._msgCache.delete('main:' + id);
      }
    } catch (e) {
      this.log('could not remove old index backups:', e.message);
    }
    return r.msgId;
  }

  async findLatestIndex(knownMsgId) {
    const pick = (msgs) => {
      let best = null;
      for (const m of msgs || []) {
        const name = m.media && m.media.document && m.media.document.attributes
          ? m.media.document.attributes.find((a) => a.fileName)?.fileName : null;
        if (name !== INDEX_FILE_NAME) continue;
        if (!best || m.id > best.id) best = m;
      }
      return best;
    };
    let best = pick(await this.client.getMessages(this.peer, { limit: 30 }));
    if (!best) best = pick(await this.client.getMessages(this.peer, { limit: 30, search: INDEX_FILE_NAME }));
    if (!best) return null;
    if (knownMsgId && best.id <= knownMsgId) return { msgId: best.id, same: true };
    const buf = await this.client.downloadMedia(best, {});
    return { msgId: best.id, data: JSON.parse(Buffer.from(buf).toString('utf8')) };
  }
}

async function validateKey(apiId, apiHash) {
  const id = Number(String(apiId || '').trim());
  const hash = String(apiHash || '').trim().toLowerCase();
  if (!Number.isInteger(id) || id <= 0) throw new Error('api_id must be a number');
  if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('api_hash must be 32 hexadecimal characters');
  const c = new TelegramClient(new StringSession(''), id, hash, {
    connectionRetries: 1, autoReconnect: false, deviceModel: 'Tele2Drive CasaOS', appVersion: '1.0.0', systemVersion: 'Linux',
  });
  c.setLogLevel('error');
  try {
    await withTimeout(c.connect(), 30000, 'connect');
    await withTimeout(c.invoke(new Api.auth.ExportLoginToken({ apiId: id, apiHash: hash, exceptIds: [] })), 30000, 'key check');
    return true;
  } catch (e) {
    const msg = String((e && (e.errorMessage || e.message)) || e);
    if (/API_ID/i.test(msg)) throw new Error('Telegram rejected this key (API_ID_INVALID). Check both values at my.telegram.org');
    if (/FLOOD/i.test(msg)) throw new Error('Telegram asked to wait. Try again in a few minutes.');
    throw new Error('Could not reach Telegram to check the key: ' + msg);
  } finally {
    await closeClient(c);
  }
}

module.exports = { withTimeout, Pace, TelegramStorage, validateKey, mediaInfo, CHANNEL_TITLE, CHANNEL_MARK, INDEX_FILE_NAME, PART_SIZE };
