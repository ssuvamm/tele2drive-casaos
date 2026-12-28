'use strict';
const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const TOKEN = 'a'.repeat(64), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let port = 20000 + (process.pid % 20000);
const running = new Set();
after(() => { for (const p of running) p.kill(); });

function box() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't2d-'));
  for (const d of ['data', 'sec', 'fake']) fs.mkdirSync(path.join(root, d));
  fs.writeFileSync(path.join(root, 'sec/secret.key'), crypto.randomBytes(32).toString('hex'));
  fs.writeFileSync(path.join(root, 'sec/webdav.token'), TOKEN);
  return root;
}
async function start(root) {
  const p = ++port;
  const proc = spawn(process.execPath, ['-r', path.join(__dirname, 'fake-telegram.js'), path.join(__dirname, '../server/server.js')], {
    env: { ...process.env, T2D_DATA: path.join(root, 'data'), T2D_SECRETS: path.join(root, 'sec'), FAKE_DIR: path.join(root, 'fake'), T2D_PORT: p, T2D_BACKUP_MS: 300, T2D_RETRY_MS: 300 },
  });
  running.add(proc);
  const s = { root, proc, port: p, out: '', cookie: '' };
  proc.stdout.on('data', (d) => { s.out += d; }); proc.stderr.on('data', (d) => { s.out += d; });
  s.raw = (method, url, body, headers = {}) => new Promise((res, rej) => {
    const r = http.request({ port: p, host: '127.0.0.1', method, path: url, headers }, (m) => { const c = []; m.on('data', (x) => c.push(x)); m.on('end', () => res({ status: m.statusCode, headers: m.headers, body: Buffer.concat(c) })); m.on('error', rej); });
    r.on('error', rej); r.end(body);
  });
  s.api = async (method, url, body, h) => {
    const r = await s.raw(method, '/api' + url, method === 'GET' ? undefined : JSON.stringify(body || {}), { 'Content-Type': 'application/json', Cookie: s.cookie, ...h });
    if (r.headers['set-cookie']) s.cookie = r.headers['set-cookie'][0].split(';')[0];
    return { ...r, json: JSON.parse(r.body.toString()) };
  };
  s.dav = (method, url, body, h) => s.raw(method, '/dav' + url, body, { Authorization: 'Bearer ' + TOKEN, ...h });
  s.put = (url, b) => s.dav('PUT', url, b, { 'Content-Length': Buffer.byteLength(b) });
  s.mv = (method, a, b) => s.dav(method, a, undefined, { Destination: `http://127.0.0.1:${p}/dav${b}`, Overwrite: 'T' });
  s.until = async (fn, what) => { for (let i = 0; i < 100; i++) { if (await fn()) return; await sleep(50); } assert.fail('timeout: ' + what + '\n' + s.out); };
  s.kill = async () => { const e = new Promise((r) => proc.once('exit', r)); proc.kill('SIGKILL'); await e; running.delete(proc); };
  s.flag = (n, on) => (on ? fs.writeFileSync(path.join(root, 'fake', n), '') : fs.rmSync(path.join(root, 'fake', n), { force: true }));
  s.msgs = (a = 'A') => fs.readdirSync(path.join(root, 'fake/chan-' + a));
  s.ready = () => s.until(async () => JSON.parse((await s.raw('GET', '/healthz')).body).ready, 'ready');
  await s.until(() => s.raw('GET', '/healthz').then(() => true, () => false), 'start');
  return s;
}
async function signedIn(root = box(), code = 'A') {
  const s = await start(root);
  const r = await s.api('GET', '/session');
  assert.equal((await s.api('POST', r.json.setup ? '/setup' : '/session', { password: 'long password' })).status, 200);
  await s.api('POST', '/key', { apiId: 1, apiHash: 'secrethash' });
  await s.api('POST', '/login/phone', { phone: '1' });
  const l = await s.api('POST', '/login/code', { code }); assert.equal(l.status, 200, l.body.toString());
  return s;
}

describe('server', { concurrency: 4 }, () => {
test('security: nothing is reachable without the password or token', async () => {
  const s = await signedIn(), jar = s.cookie;
  for (const u of ['/', '/app.js', '/token.js', '/healthz', '/api/session', '/api/state']) assert.ok(!(await s.raw('GET', u)).body.toString().includes(TOKEN), u);
  s.cookie = '';
  for (const [m, u] of [['GET', '/state'], ['GET', '/chats'], ['POST', '/key'], ['POST', '/telegram/logout'], ['POST', '/backup'], ['POST', '/password']]) assert.equal((await s.api(m, u)).status, 401, u);
  assert.equal((await s.api('POST', '/setup', { password: 'another password' })).status, 409);
  for (const h of [{}, { Authorization: 'Bearer x' }, { Authorization: 'Basic ' + Buffer.from('a:b').toString('base64') }]) assert.equal((await s.raw('PROPFIND', '/dav/', '', h)).status, 401);
  assert.equal((await s.raw('PROPFIND', '/dav/?token=' + TOKEN, '')).status, 401);
  assert.equal((await s.raw('GET', '/', undefined, { Host: 'evil.example' })).status, 421);
  assert.equal((await s.api('POST', '/backup', {}, { Cookie: jar, Origin: 'http://evil.example' })).status, 403);
  assert.equal((await s.raw('POST', '/api/backup', '{}', { Cookie: jar, 'Content-Type': 'text/plain' })).status, 400);
  for (const u of ['/../server/server.js', '/..%2fserver.js', '/config.json']) assert.equal((await s.raw('GET', u)).status, 404);
  const cfg = fs.readFileSync(path.join(s.root, 'data/config.json'), 'utf8');
  assert.ok(!/sess-A|secrethash|long password/.test(cfg), 'secrets on disk are encrypted');
  for (let i = 0; i < 5; i++) assert.equal((await s.api('POST', '/session', { password: 'nope' })).status, 401);
  assert.equal((await s.api('POST', '/session', { password: 'long password' })).status, 429);
  assert.ok(!s.out.includes(TOKEN) && !s.out.includes('secrethash'));
  await s.kill();
});

test('files: write, read ranges, overwrite, rename, copy, delete', async () => {
  const s = await signedIn(), big = crypto.randomBytes(3 * 1024 * 1024 + 17);
  assert.equal((await s.put('/a%20%C3%A9%23.bin', big)).status, 201);
  assert.deepEqual((await s.dav('GET', '/a%20%C3%A9%23.bin')).body, big);
  assert.equal(s.msgs().length, 4, 'split into parts');
  const r = await s.dav('GET', '/a%20%C3%A9%23.bin', undefined, { Range: 'bytes=1048570-1048600' });
  assert.equal(r.status, 206); assert.deepEqual(r.body, big.subarray(1048570, 1048601));
  assert.equal((await s.put('/empty', '')).status, 201); assert.equal((await s.dav('GET', '/empty')).body.length, 0);
  await s.dav('PUT', '/dated', 'd', { 'Content-Length': 1, 'X-OC-Mtime': '1600000000.5' });
  assert.equal((await s.dav('HEAD', '/dated')).headers['last-modified'], 'Sun, 13 Sep 2020 12:26:40 GMT');
  await s.put('/x', 'one'); const n = s.msgs().length; await s.put('/x', 'two');
  assert.equal((await s.dav('GET', '/x')).body.toString(), 'two');
  await s.until(() => s.msgs().length === n, 'old version deleted');
  assert.equal((await s.mv('COPY', '/x', '/y')).status, 201);
  await s.dav('DELETE', '/x'); await sleep(200);
  assert.equal((await s.dav('GET', '/y')).body.toString(), 'two', 'a copy keeps the shared message');
  assert.equal((await s.dav('GET', '/x')).status, 404);
  await s.dav('MKCOL', '/d'); assert.equal((await s.mv('MOVE', '/y', '/d/z')).status, 201);
  await s.kill();
  const t = await start(s.root); await t.ready(); // killed without warning: nothing lost
  assert.equal((await t.dav('GET', '/d/z')).body.toString(), 'two');
  assert.ok((await t.dav('PROPFIND', '/', '', { Depth: '1' })).body.toString().includes('a%20%C3%A9%23.bin'));
  await t.kill();
});

test('moving a folder into itself or over its parent loses nothing', async () => {
  const s = await signedIn();
  await s.dav('MKCOL', '/a'); await s.dav('MKCOL', '/a/b'); await s.put('/a/b/f', 'data');
  for (const [m, x, y] of [['MOVE', '/a', '/a/b/c'], ['MOVE', '/a/b', '/a'], ['COPY', '/a/b', '/a'], ['COPY', '/a/b/f', '/a/b/f']]) assert.equal((await s.mv(m, x, y)).status, 403, m + x + y);
  assert.equal((await s.dav('GET', '/a/b/f')).body.toString(), 'data');
  await s.kill();
});

test('failed and interrupted uploads leave the old file in place', async () => {
  const s = await signedIn(); await s.put('/f', 'good'); s.flag('failup', true);
  assert.equal((await s.put('/f', 'newer')).status, 500); s.flag('failup', false);
  await new Promise((r) => { const q = http.request({ port: s.port, host: '127.0.0.1', method: 'PUT', path: '/dav/f', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Length': 100 } }); q.on('error', r); q.write('part'); setTimeout(() => q.destroy(), 100); q.on('close', r); });
  await sleep(200);
  assert.equal((await s.dav('GET', '/f')).body.toString(), 'good');
  await s.kill();
});

test('a retried upload ends the stuck one it replaces', async () => {
  const s = await signedIn(); s.flag('stuck', true);
  const first = s.put('/r.txt', 'old attempt'); await s.until(() => fs.existsSync(path.join(s.root, 'fake/waiting')), 'stuck');
  s.flag('stuck', false);
  assert.equal((await s.put('/r.txt', 'new attempt')).status, 201);
  assert.ok((await first).status >= 500);
  assert.equal((await s.dav('GET', '/r.txt')).body.toString(), 'new attempt');
  assert.equal((await s.api('GET', '/state')).status, 200); assert.equal(s.msgs().length, 1);
  await s.kill();
});
test('an upload whose client left is ended, and extra uploads are told to come back later', async () => {
  const s = await signedIn(), count = (n) => { try { return fs.readFileSync(path.join(s.root, 'fake', n), 'utf8').length; } catch { return 0; } };
  s.flag('stuck', true); s.flag('limited', true);
  const body = Buffer.alloc(3 << 20, 1);
  const r = http.request({ port: s.port, host: '127.0.0.1', method: 'PUT', path: '/dav/gone.bin', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Length': body.length } }); r.on('error', () => {}); r.end(body);
  await s.until(() => fs.existsSync(path.join(s.root, 'fake/waiting')), 'stuck');
  const busy = await s.put('/other.txt', 'x'); assert.equal(busy.status, 503); assert.equal(busy.headers['retry-after'], '60');
  r.destroy(); await s.until(() => count('ended') === 1, 'the abandoned upload ends');
  s.flag('stuck', false);
  await s.until(async () => (await s.put('/other.txt', 'x')).status === 201, 'free again');
  assert.equal((await s.dav('GET', '/gone.bin')).status, 404); assert.equal(s.msgs().length, 1);
  s.flag('limited', false); s.flag('stuck', true);
  const many = Array.from({ length: 6 }, (_, i) => s.put(`/m${i}`, 'x').catch(() => {}));
  await s.until(() => count('waiting') === 7, 'six are waiting');
  assert.equal((await s.put('/m-extra', 'x')).status, 503);
  s.flag('stuck', false); await s.kill(); await Promise.all(many);
});
test('a new install restores the file list and never overwrites the backup with an empty one', async () => {
  const s = await signedIn(); await s.put('/keep', 'me');
  const bk = path.join(s.root, 'fake/backups-A');
  await s.until(() => fs.existsSync(bk), 'backup'); await s.kill();
  const root = box(); fs.cpSync(path.join(s.root, 'fake'), path.join(root, 'fake'), { recursive: true });
  fs.writeFileSync(path.join(root, 'fake/nofind'), ''); // Telegram fails exactly while the list is being fetched
  const t = await start(root);
  await t.api('POST', '/setup', { password: 'long password' }); await t.api('POST', '/key', { apiId: 1, apiHash: 'x' });
  await t.api('POST', '/login/phone', {}); assert.notEqual((await t.api('POST', '/login/code', { code: 'A' })).status, 200);
  await sleep(900);
  assert.ok(fs.readFileSync(path.join(root, 'fake/backups-A'), 'utf8').trim().split('\n').every((l) => l.includes('/keep')));
  t.flag('nofind', false); await t.api('POST', '/login/cancel'); await t.api('POST', '/login/phone', {});
  assert.equal((await t.api('POST', '/login/code', { code: 'A' })).status, 200);
  assert.equal((await t.dav('GET', '/keep')).body.toString(), 'me');
  await t.kill();
});

test('a damaged index is set aside and restored', async () => {
  const s = await signedIn(); await s.put('/keep', 'me'); await s.until(() => fs.existsSync(path.join(s.root, 'fake/backups-A')), 'backup'); await s.kill();
  const d = path.join(s.root, 'data');
  for (const f of ['index.json', 'index.json.bak']) if (fs.existsSync(path.join(d, f))) fs.writeFileSync(path.join(d, f), '{"nodes":[{"pa');
  const t = await start(s.root); await t.ready();
  assert.equal((await t.dav('GET', '/keep')).body.toString(), 'me');
  assert.ok(fs.readdirSync(d).some((f) => f.includes('corrupt')));
  await t.kill();
});

test('a missing index is restored, not replaced by an empty one', async () => {
  const s = await signedIn(); await s.put('/keep', 'me'); await s.until(() => fs.existsSync(path.join(s.root, 'fake/backups-A')), 'backup'); await s.kill();
  for (const f of ['index.json', 'index.json.bak']) fs.rmSync(path.join(s.root, 'data', f), { force: true });
  const t = await start(s.root); await t.ready();
  assert.equal((await t.dav('GET', '/keep')).body.toString(), 'me');
  await t.kill();
});

test('switching Telegram accounts never mixes file lists', async () => {
  const s = await signedIn(); await s.put('/mine', 'A');
  const login = async (code) => { await s.api('POST', '/telegram/logout'); await s.api('POST', '/login/phone', {}); assert.equal((await s.api('POST', '/login/code', { code })).status, 200); };
  await login('B'); assert.equal((await s.dav('GET', '/mine')).status, 404); await s.put('/other', 'B');
  await login('A'); assert.equal((await s.dav('GET', '/mine')).body.toString(), 'A'); assert.equal((await s.dav('GET', '/other')).status, 404);
  await s.kill();
});

test('encryption: ciphertext only, blocked while locked, no second key', async () => {
  const s = await signedIn(), text = 'very secret text '.repeat(100);
  assert.equal((await s.api('POST', '/encryption/setup', { password: 'enc password' })).status, 200);
  await s.put('/s', text);
  for (const m of s.msgs()) assert.ok(!fs.readFileSync(path.join(s.root, 'fake/chan-A', m)).includes('secret'));
  assert.equal((await s.dav('GET', '/s')).body.toString(), text);
  assert.equal((await s.dav('GET', '/s', undefined, { Range: 'bytes=5-20' })).body.toString(), text.slice(5, 21));
  assert.equal((await s.api('POST', '/encryption/setup', { password: 'enc password' })).status, 400);
  await s.kill();
  const t = await start(s.root); await t.ready(); const n = t.msgs().length;
  assert.equal((await t.put('/new', 'plain')).status, 503); assert.equal(t.msgs().length, n);
  assert.equal((await t.dav('GET', '/s')).status, 403);
  await t.api('POST', '/session', { password: 'long password' });
  assert.equal((await t.api('POST', '/encryption/unlock', { password: 'wrong one' })).status, 403);
  assert.equal((await t.api('POST', '/encryption/unlock', { password: 'enc password' })).status, 200);
  assert.equal((await t.dav('GET', '/s')).body.toString(), text); assert.equal((await t.put('/new', 'plain')).status, 201);
  await t.kill();
});

test('starts offline, recovers by itself, and notices a revoked session', async () => {
  const s = await signedIn(); await s.put('/f', 'x'); s.flag('offline', true); await s.kill();
  const t = await start(s.root); await sleep(500);
  assert.equal((await t.put('/g', 'y')).status, 503);
  t.flag('offline', false); await t.ready(); assert.equal((await t.dav('GET', '/f')).body.toString(), 'x');
  t.flag('revoked', true); await t.until(async () => !JSON.parse((await t.raw('GET', '/healthz')).body).ready, 'revoked');
  await t.kill();
});

test('importing: safe names, no duplicates, source messages are never deleted', async () => {
  const s = await signedIn(); fs.mkdirSync(path.join(s.root, 'fake/chan-9')); for (const i of [501, 502]) fs.writeFileSync(path.join(s.root, 'fake/chan-9', '' + i), 'abc');
  await s.api('POST', '/sync/config', { chats: ['c9'] });
  for (let i = 0; i < 2; i++) { await s.api('POST', '/sync/run'); await s.until(async () => !(await s.api('GET', '/state')).json.sync.running, 'sync'); }
  const st = (await s.api('GET', '/state')).json.stats; assert.equal(st.files, 2); assert.equal(st.dirs, 1);
  assert.equal((await s.dav('GET', '/.._Chat/a_b.txt')).body.toString(), 'abc');
  await s.dav('DELETE', '/.._Chat'); await sleep(200); assert.equal(s.msgs('9').length, 2);
  await s.kill();
});

test('two-step password sign-in', async () => {
  const s = await start(box()); await s.api('POST', '/setup', { password: 'long password' }); await s.api('POST', '/key', { apiId: 1, apiHash: 'x' });
  await s.api('POST', '/login/phone', {}); await s.api('POST', '/login/code', { code: '2fa' });
  assert.equal((await s.api('GET', '/state')).json.login.step, 'password');
  assert.equal((await s.api('POST', '/login/password', { password: 'no' })).status, 400);
  assert.equal((await s.api('POST', '/login/password', { password: 'pw' })).status, 200); await s.ready(); await s.kill();
});
});
