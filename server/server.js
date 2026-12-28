'use strict';
// Tele2Drive for CasaOS: setup page + API (password) and WebDAV (token) in one Node process.
// The drive itself is mounted on the host by CasaOS's own rclone service, see host/.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { IndexStore, norm, parentOf, baseOf, tagOf } = require('./lib/index-store');
const { createVault, openVault, wrapKey } = require('./lib/crypto');
const { withTimeout, TelegramStorage, validateKey } = require('./lib/telegram');
const { DAV } = require('./lib/webdav');
const { hashPassword, checkPassword, Sessions, SecretBox, bad } = require('./lib/auth');

const VERSION = '1.0.0';
const DATA = process.env.T2D_DATA || '/data';
const SECRETS = process.env.T2D_SECRETS || '/run/tele2drive';
const PORT = Number(process.env.T2D_PORT || 8978);
const UI = process.env.T2D_UI || path.join(__dirname, '..', 'ui');
const BACKUP_MS = Number(process.env.T2D_BACKUP_MS || 5 * 60 * 1000);
const RETRY_MS = Number(process.env.T2D_RETRY_MS || 30 * 1000);
// Host names the page answers to: stops other web sites from reaching it through DNS tricks.
const HOSTS = new Set(['localhost', '127.0.0.1', ...String(process.env.T2D_ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)]);
const CONFIG_FILE = path.join(DATA, 'config.json');
const INDEX_FILE = path.join(DATA, 'index.json');
const SECRET_KEYS = ['apiHash', 'session'];

fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });

// ---------- log (also shown on the page)
const logLines = [];
function log(...a) {
  const line = new Date().toISOString() + ' ' + a.map((x) => (typeof x === 'string' ? x : String(x))).join(' ');
  console.log(line);
  logLines.push(line);
  if (logLines.length > 300) logLines.shift();
}

// ---------- secrets and configuration
const box = new SecretBox(Buffer.from(fs.readFileSync(path.join(SECRETS, 'secret.key'), 'utf8').trim(), 'hex'));
const davToken = fs.readFileSync(path.join(SECRETS, 'webdav.token'), 'utf8').trim();
if (davToken.length < 32) throw new Error('webdav.token is missing or too short');

function loadConfig() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw new Error('config.json is unreadable: ' + e.message); }
  for (const k of SECRET_KEYS) if (raw[k]) raw[k] = box.open(raw[k]);
  return raw;
}
const config = loadConfig();
function saveConfig() {
  const out = { ...config };
  for (const k of SECRET_KEYS) if (out[k]) out[k] = box.seal(out[k]);
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
}

const index = new IndexStore(INDEX_FILE);
const indexState = index.load();
if (indexState !== 'ok') config.indexChannel = null; // restore it from Telegram at sign-in
if (indexState === 'corrupt') log('[index] unreadable file list set aside; it will be restored from Telegram');

// ---------- state
let storage = null;       // connected TelegramStorage of the signed-in account
let ready = false;        // signed in, channel known, index reconciled
let user = null;
let problem = null;       // why we are not ready although a session exists
let encKey = null;        // file encryption key, memory only
let login = null;         // { storage, step: 'qr'|'code'|'password', qr, error, cancel }
let connecting = null;
let backedUpRev = -1;
const sync = { running: false, title: null, error: null };
const sessions = new Sessions();
const enc = () => index.meta.encryption || {};

function newStorage(session) {
  return new TelegramStorage({ apiId: config.apiId, apiHash: config.apiHash, session, log: (...a) => log('[telegram]', ...a) });
}
const requireReady = () => { if (!ready) throw bad(problem || 'Not signed in to Telegram', 'EUNAVAILABLE'); };

/** Each Telegram account has its own channel, and the index must always match that channel. */
async function reconcileIndex(st, ch) {
  if (config.indexChannel === ch.id) return;
  if (!index.empty && config.indexChannel) {
    index.saveNow();
    fs.copyFileSync(INDEX_FILE, path.join(DATA, `index-${config.indexChannel}.json`));
    log('[index] another account signed in: the previous file list was set aside');
  }
  if (config.indexChannel || index.empty) {
    // Throws on network trouble: then we are not "ready", so an empty list can never replace a good backup.
    const found = ch.created ? null : await st.findLatestIndex(null);
    index.fromJSON(found && found.data ? found.data : { nodes: [] });
    if (found && found.data) log('[index] file list restored from Telegram:', index.stats().files, 'files');
  }
  index.saveNow();
  encKey = null;
  config.syncChats = config.indexChannel ? [] : config.syncChats || [];
  config.syncCursor = config.indexChannel ? {} : config.syncCursor || {};
  config.indexChannel = ch.id;
  backedUpRev = index.rev;
}

/** Takes a signed-in storage into use. */
async function adopt(st) {
  const me = await st.me();
  const same = config.userId === me.id;
  const ch = await st.ensureChannel(same ? config.channel : null);
  await reconcileIndex(st, ch);
  const old = storage;
  config.session = st.sessionString();
  config.userId = me.id;
  config.channel = { id: ch.id, hash: ch.hash, title: ch.title };
  saveConfig();
  st.key = encKey;
  storage = st; user = me; ready = true; problem = null;
  if (old && old !== st) old.disconnect();
  log('[telegram] connected');
}

/** Connects with the saved session. Called at start and again every RETRY_MS while it fails. */
function connect() {
  if (connecting || ready || login || !config.session || !config.apiId) return connecting;
  connecting = (async () => {
    const st = newStorage(config.session);
    try {
      await withTimeout(st.connect(), 60000, 'connect');
      if (!(await st.isAuthorized())) {
        config.session = ''; saveConfig();
        problem = 'The Telegram session was ended. Sign in again.';
        log('[telegram]', problem);
        return st.disconnect();
      }
      await adopt(st);
    } catch (e) {
      problem = 'Cannot reach Telegram, retrying: ' + e.message;
      log('[telegram]', problem);
      st.disconnect();
    }
  })().finally(() => { connecting = null; });
  return connecting;
}

let probeFails = 0;
async function probe() {
  if (!ready) return connect();
  const st = storage;
  try {
    const ok = await st.isAuthorized();
    if (st !== storage) return;
    probeFails = 0;
    if (!ok) { ready = false; user = null; config.session = ''; saveConfig(); problem = 'The Telegram session was ended. Sign in again.'; log('[telegram]', problem); }
  } catch (e) {
    if (st !== storage || ++probeFails < 4) return;
    probeFails = 0; ready = false; problem = 'Connection lost, reconnecting';
    log('[telegram]', problem);
    st.disconnect(); storage = null;
    connect();
  }
}

// ---------- index backup in the channel
let backupRunning = false;
async function backup(force) {
  if (!ready || backupRunning || (!force && index.rev === backedUpRev)) return;
  backupRunning = true;
  const rev = index.rev;
  try { await storage.backupIndex(index.toJSON()); backedUpRev = rev; log('[backup] file list saved to Telegram'); }
  finally { backupRunning = false; }
}

// ---------- importing files that already are in Telegram
const INDEX_RE = /(tele2drive-(casaos-)?index|teledisco-indice).*\.json$/i;
const isIndexBackup = (x) => INDEX_RE.test(x.info.name) || /#(tele2drive|teledisco)[\w-]*-v1\b.*index/i.test(x.msg.message || '');

function uniqueName(dir, name) {
  name = String(name).replace(/[/\0]/g, '_');
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
  let c = name;
  for (let i = 2; index.get(dir + '/' + c); i++) c = `${stem} (${i})${ext}`;
  return c;
}
const folderName = (t) => String(t || '').replace(/[\\/:*?"<>|\0]/g, '_').trim().replace(/^\.+$/, '_') || 'Telegram';

async function runSync() {
  requireReady();
  if (sync.running) throw bad('An import is already running');
  const chats = config.syncChats || [];
  if (!chats.length) throw bad('Choose at least one chat first');
  sync.running = true; sync.error = null;
  try {
    for (const c of chats) {
      sync.title = c.title;
      try {
        const dir = norm('/' + folderName(c.title));
        index.mkdirp(dir);
        const known = index.usedTags();
        const cursors = (config.syncCursor = config.syncCursor || {});
        let max = Number(cursors[c.key] || 0), added = 0;
        for await (const x of storage.scanMedia(c.ref, max)) {
          if (x.msg.id > max) max = x.msg.id;
          const part = { msgId: x.msg.id, size: x.info.size, chat: c.ref, thumb: x.info.thumb };
          if (isIndexBackup(x) || known.has(tagOf(part))) continue;
          index.putFile(dir + '/' + uniqueName(dir, x.info.name), { size: x.info.size, parts: [part], mtime: (x.msg.date || 0) * 1000 });
          added++;
        }
        cursors[c.key] = max;
        log('[import]', added, 'new files');
      } catch (e) { sync.error = `${c.title}: ${e.message}`; log('[import] failed:', e.message); }
    }
    config.syncLast = Date.now();
    index.saveNow(); saveConfig();
  } finally { sync.running = false; sync.title = null; }
}
function syncTick() {
  if (!config.syncAuto || !ready || sync.running || !(config.syncChats || []).length) return;
  if (Date.now() - (config.syncLast || 0) >= Math.max(5, Number(config.syncEvery) || 60) * 60000) runSync().catch((e) => log('[import]', e.message));
}

// ---------- WebDAV
/** Deletes only messages this app uploaded and nothing uses any more. Imported files are never deleted. */
function deleteUnused(parts) {
  if (!storage) return;
  const used = index.usedTags();
  const groups = new Map();
  for (const p of parts) {
    if ((p.chat && !p.owner) || used.has(tagOf(p))) continue;
    const k = JSON.stringify(p.chat || null);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  for (const [k, items] of groups) storage.deleteMessages(items, JSON.parse(k)).catch((e) => log('[delete]', e.message));
}

const dav = new DAV({
  index,
  storage: { uploadsLimited: () => !!storage && storage.uploadsLimited(), newUpload: (o) => { requireReady(); return storage.newUpload(o); }, readRange: (...a) => { requireReady(); return storage.readRange(...a); }, deleteMessages: async (...a) => storage && storage.deleteMessages(...a) },
  prefix: '/dav',
  token: davToken,
  log: (...a) => log('[drive]', ...a),
  hooks: {
    encryptKey: () => {
      if (!enc().enabled) return null;
      if (!encKey) throw bad('Encryption is on but locked: enter the encryption password in Tele2Drive', 'EUNAVAILABLE');
      return encKey;
    },
    canDecrypt: () => !!encKey,
    onCommit: () => index.saveNow(), // on disk before old Telegram messages are removed
    deleteUnused,
  },
});

// ---------- HTTP helpers
const HEAD = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
function json(res, code, obj, extra) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { ...HEAD, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, ...extra });
  res.end(body);
}
async function readJson(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw bad('Expected JSON');
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > 2 * 1024 * 1024) throw bad('Request too large'); chunks.push(c); }
  try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); return v && typeof v === 'object' ? v : {}; }
  catch { throw bad('Invalid JSON'); }
}
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'], '/icon.png': ['icon.png', 'image/png'] };

function view() {
  return {
    version: VERSION, hasKey: !!(config.apiId && config.apiHash), ready, user, problem: ready ? null : problem,
    connecting: !!connecting || (!ready && !login && !!config.session),
    login: login && { step: login.step, qr: login.qr, error: login.error },
    stats: index.stats(), transfers: [...dav.transfers.values()],
    backupPending: ready && index.rev !== backedUpRev,
    encryption: { exists: !!enc().vault, enabled: !!enc().enabled, unlocked: !!encKey },
    sync: { ...sync, last: config.syncLast || null, auto: !!config.syncAuto, every: config.syncEvery || 60, keys: (config.syncChats || []).map((c) => c.key) },
    log: logLines.slice(-150),
  };
}

function dropLogin() {
  const l = login; login = null;
  if (!l) return;
  if (l.cancel) { l.cancel.cancelled = true; if (l.cancel.wake) l.cancel.wake(); }
  l.storage.disconnect();
}
async function beginLogin(step) {
  if (!config.apiId || !config.apiHash) throw bad('Enter your Telegram app key first');
  if (ready) throw bad('Already signed in');
  dropLogin();
  const l = { storage: newStorage(''), step, qr: null, error: null, cancel: { cancelled: false } };
  login = l;
  try { await withTimeout(l.storage.connect(), 45000, 'connect'); }
  catch (e) { if (login === l) dropLogin(); throw e; }
  return l;
}
async function finishLogin(l) {
  try { await adopt(l.storage); login = null; }
  catch (e) { l.error = e.message; throw e; }
}

const routes = {
  'GET /api/state': () => view(),
  'POST /api/key': async (b) => {
    const id = String(b.apiId || '').trim(), hash = String(b.apiHash || '').trim().toLowerCase();
    if (ready) throw bad('Sign out before changing the app key');
    await validateKey(id, hash);
    config.apiId = Number(id); config.apiHash = hash; config.session = '';
    saveConfig();
  },
  'POST /api/login/qr': async () => {
    const l = await beginLogin('qr');
    l.storage.qrLogin((url) => {
      QRCode.toDataURL(url, { width: 320, margin: 2 }).then((d) => { l.qr = d; }).catch((e) => { l.error = e.message; });
    }, l.cancel).then(async (r) => {
      l.qr = null;
      if (r.needPassword) l.step = 'password'; else await finishLogin(l);
    }).catch((e) => { l.qr = null; if (login === l) { l.error = e.message; log('[login]', e.message); } });
  },
  'POST /api/login/phone': async (b) => {
    const l = await beginLogin('code');
    try { return await l.storage.sendCode(b.phone); } catch (e) { dropLogin(); throw e; }
  },
  'POST /api/login/code': async (b) => {
    if (!login || login.step !== 'code') throw bad('Start again');
    const r = await login.storage.signIn(b.code);
    if (r.needPassword) login.step = 'password'; else await finishLogin(login);
  },
  'POST /api/login/password': async (b) => {
    if (!login || login.step !== 'password') throw bad('Start again');
    await login.storage.checkPassword(b.password);
    await finishLogin(login);
  },
  'POST /api/login/cancel': () => dropLogin(),
  'POST /api/telegram/logout': async () => {
    requireReady();
    await backup().catch((e) => log('[backup]', e.message));
    const st = storage;
    ready = false; storage = null; user = null; encKey = null; problem = null;
    config.session = ''; saveConfig();
    await st.logout(); st.disconnect();
  },
  'GET /api/chats': async () => { requireReady(); return { items: await storage.listConversations() }; },
  'POST /api/sync/config': async (b) => {
    if (Array.isArray(b.chats)) {
      requireReady();
      const want = new Set(b.chats.map(String)); // only keys are accepted; the rest comes from Telegram
      config.syncChats = (await storage.listConversations()).filter((c) => want.has(c.key));
    }
    if ('auto' in b) config.syncAuto = !!b.auto;
    if (b.every) config.syncEvery = Math.max(5, Number(b.every) || 60);
    saveConfig();
  },
  'POST /api/sync/run': () => { requireReady(); if (!(config.syncChats || []).length) throw bad('Choose at least one chat first'); runSync().catch((e) => log('[import]', e.message)); },
  'POST /api/backup': async () => { requireReady(); await backup(true); },
  'POST /api/encryption/setup': async (b) => {
    requireReady();
    if (enc().vault) throw bad('Encryption is already set up'); // a second key would make existing files unreadable
    const { key, vault } = createVault(b.password);
    index.meta.encryption = { vault, enabled: true };
    index.changed(); index.saveNow();
    encKey = storage.key = key;
    backup().catch((e) => log('[backup]', e.message));
  },
  'POST /api/encryption/unlock': (b) => {
    requireReady();
    if (!enc().vault) throw bad('Encryption is not set up');
    encKey = storage.key = openVault(enc().vault, b.password);
  },
  'POST /api/encryption/enabled': (b) => {
    if (!enc().vault) throw bad('Encryption is not set up');
    enc().enabled = !!b.enabled; index.changed();
  },
  'POST /api/encryption/password': (b) => {
    if (!enc().vault) throw bad('Encryption is not set up');
    enc().vault = wrapKey(openVault(enc().vault, b.current), b.password);
    index.changed(); index.saveNow();
  },
  'POST /api/password': (b) => {
    if (!checkPassword(b.current, config.password)) throw bad('Wrong password', 'EAUTH');
    config.password = hashPassword(b.password); saveConfig();
    sessions.map.clear();
  },
};

async function route(req, res) {
  const { pathname } = new URL(req.url, 'http://x');
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  if (!HOSTS.has(host)) return json(res, 421, { error: 'Unknown host name' });

  if (pathname === '/dav' || pathname.startsWith('/dav/')) {
    // Only the file list needs no Telegram; everything else waits until we are connected.
    if (!ready && !['OPTIONS', 'PROPFIND', 'HEAD'].includes(req.method)) {
      res.writeHead(503, { 'Retry-After': '30', Connection: 'close' });
      return res.end('Tele2Drive is not connected to Telegram');
    }
    return dav.handle(req, res);
  }
  if (pathname === '/healthz') return json(res, 200, { ok: true, version: VERSION, ready });
  if (FILES[pathname] && (req.method === 'GET' || req.method === 'HEAD')) {
    const [f, type] = FILES[pathname];
    const data = await fs.promises.readFile(path.join(UI, f));
    res.writeHead(200, { ...HEAD, 'Content-Type': type, 'Content-Length': data.length });
    return res.end(req.method === 'HEAD' ? undefined : data);
  }
  if (!pathname.startsWith('/api/')) return json(res, 404, { error: 'Not found' });

  if (req.method !== 'GET') {
    const o = req.headers.origin;
    if (o && new URL(o).host !== String(req.headers.host).toLowerCase()) return json(res, 403, { error: 'Cross-site request refused' });
  }
  if (pathname === '/api/session' && req.method === 'GET') return json(res, 200, { setup: !config.password, signedIn: sessions.valid(req) });
  if (pathname === '/api/setup' && req.method === 'POST') {
    if (config.password) return json(res, 409, { error: 'A password is already set' });
    const b = await readJson(req);
    if (config.password) return json(res, 409, { error: 'A password is already set' });
    config.password = hashPassword(b.password); saveConfig();
    return json(res, 200, { ok: true }, { 'Set-Cookie': sessions.cookie(sessions.create()) });
  }
  if (pathname === '/api/session' && req.method === 'POST') {
    const b = await readJson(req);
    if (!config.password) throw bad('Choose a password first');
    return json(res, 200, { ok: true }, { 'Set-Cookie': sessions.cookie(sessions.login(b.password, config.password)) });
  }
  if (!sessions.valid(req)) return json(res, 401, { error: 'Sign in first' });
  if (pathname === '/api/session' && req.method === 'DELETE') {
    sessions.map.delete(sessions.idOf(req));
    return json(res, 200, { ok: true }, { 'Set-Cookie': sessions.cookie('') });
  }
  const h = routes[`${req.method} ${pathname}`];
  if (!h) return json(res, 404, { error: 'Not found' });
  const r = await h(req.method === 'GET' ? null : await readJson(req));
  return json(res, 200, r === undefined ? { ok: true } : r);
}

// ---------- start / stop
const FRIENDLY = {
  PHONE_NUMBER_INVALID: 'Invalid phone number. Include the country code, e.g. +15550000000', PHONE_CODE_INVALID: 'Wrong code',
  PHONE_CODE_EXPIRED: 'The code expired. Request a new one.', PASSWORD_HASH_INVALID: 'Wrong two-step verification password',
};
const STATUS = { EINVAL: 400, EAUTH: 401, EACCES: 403, EPERM: 403, ENOENT: 404, EEXIST: 409, ERATE: 429, EUNAVAILABLE: 503 };
const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    const status = STATUS[e.code] || (e.errorMessage ? 400 : 500);
    if (status === 500) log('[error]', e.stack || e.message);
    if (res.headersSent) return res.destroy();
    json(res, status, { error: FRIENDLY[e.errorMessage] || e.message || 'Error' });
  });
});
server.requestTimeout = 0; // uploads may take hours
server.headersTimeout = 60000;

async function stop() {
  server.close();
  try { index.saveNow(); saveConfig(); } catch (e) { log('[stop]', e.message); }
  await Promise.race([backup().catch(() => {}), new Promise((r) => setTimeout(r, 6000))]);
  if (storage) await Promise.race([storage.disconnect(), new Promise((r) => setTimeout(r, 1500))]);
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('unhandledRejection', (e) => log('[error] unhandled:', (e && e.message) || e));

server.listen(PORT, () => log('[server] Tele2Drive for CasaOS', VERSION, 'on port', PORT));
connect();
setInterval(() => { probe(); }, RETRY_MS);
setInterval(() => backup().catch((e) => log('[backup] failed, will retry:', e.message)), BACKUP_MS);
setInterval(syncTick, 60000);
