'use strict';
// Big files on slow connections: Telegram forgets uploaded pieces after about 45 minutes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http'), crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DAV, PartSizer } = require('../server/lib/webdav');
const { IndexStore } = require('../server/lib/index-store');
const { PART_SIZE } = require('../server/lib/telegram');
const MB = 1024 * 1024, MIN = 60000;

test('message size follows the upload speed and always leaves time to spare', () => {
  const s = new PartSizer(PART_SIZE);
  assert.equal(s.size(), PART_SIZE, 'nothing measured yet');
  for (const kbs of [28, 32, 64, 200, 1000, 6000]) {
    s.note(32 * MB, 32 * MB / kbs);                         // bytes / (KB/s) = ms
    assert.ok(s.size() / kbs <= 21 * MIN && s.size() % MB === 0, `${kbs} KB/s: ${s.size() / MB} MB`);
  }
  assert.equal(s.size() < PART_SIZE, false, 'full size again at 6 MB/s');
  s.note(100000, 10 * MIN); assert.equal(s.size(), PART_SIZE, 'small files say nothing about the speed');
  s.note(32 * MB, 1e9); assert.equal(s.size(), 32 * MB, 'never smaller than 32 MB');
});
test('an upload that cannot make it is noticed early, a good one is left alone', () => {
  const s = new PartSizer(PART_SIZE);
  assert.equal(s.hopeless(1, PART_SIZE, 4 * MIN), false, 'too early to tell');
  assert.equal(s.hopeless(60 * MB, 64 * MB, 34 * MIN), false);
  assert.equal(s.hopeless(1000 * MB, PART_SIZE, 15 * MIN), false);
  assert.equal(s.rate, null);
  assert.equal(s.hopeless(10 * MB, 1200 * MB, 5 * MIN), true);
  assert.equal(s.size(), 32 * MB);
  // The real case: 85.6 MB at 32 KB/s takes 44.5 minutes. Six pieces are always counted before they arrive.
  const r = new PartSizer(PART_SIZE);
  assert.equal(r.hopeless(300e3 * 32 + 3 * MB, 85622784, 5 * MIN), true); assert.ok(r.size() < 40 * MB);
});
test('a file sent in parts of different sizes is complete and in order, and a hopeless one leaves nothing behind', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't2d-')), store = new Map(); let id = 0;
  const storage = {
    uploadsLimited: () => false,
    newUpload: ({ size }) => { const b = []; return { write: async (x) => { b.push(Buffer.from(x)); }, cancel() {},
      finish: async () => { const d = Buffer.concat(b); assert.equal(d.length, size, 'announced size'); store.set(++id, d); return { msgId: id, size: d.length }; } }; },
    readRange: async function* (p, a, z) { yield store.get(p.msgId).subarray(a, z + 1); },
    deleteMessages: async (ps) => { for (const p of ps) store.delete(p.msgId); },
  };
  const dav = new DAV({ index: new IndexStore(path.join(dir, 'i.json')), storage, token: 't' });
  const srv = http.createServer((q, r) => dav.handle(q, r)); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const go = (method, body, h = {}) => new Promise((res, rej) => {
    const q = http.request({ port: srv.address().port, host: '127.0.0.1', method, path: '/dav/v.mpg', agent: false, headers: { Authorization: 'Bearer t', ...h } }, (m) => { const c = []; m.on('data', (x) => c.push(x)); m.on('end', () => res({ status: m.statusCode, body: Buffer.concat(c) })); });
    q.on('error', rej); q.end(body);
  });
  const data = crypto.randomBytes(7 * MB + 12345), sizes = [MB, 3 * MB, 2 * MB, 9 * MB];
  dav.sizer.size = () => sizes.shift();
  assert.equal((await go('PUT', data, { 'Content-Length': data.length })).status, 201);
  assert.deepEqual([...store.values()].map((b) => b.length), [MB, 3 * MB, 2 * MB, MB + 12345]);
  assert.ok((await go('GET')).body.equals(data));
  const cut = await go('GET', undefined, { Range: `bytes=${MB - 5}-${4 * MB + 5}` });
  assert.equal(cut.status, 206); assert.ok(cut.body.equals(data.subarray(MB - 5, 4 * MB + 6)), 'a range over three parts');
  let n = 0; dav.sizer.size = () => MB; dav.sizer.hopeless = () => ++n > 40;
  assert.equal((await go('PUT', crypto.randomBytes(data.length), { 'Content-Length': data.length })).status, 503);
  assert.ok((await go('GET')).body.equals(data), 'the old file is untouched'); assert.equal(store.size, 4);
  srv.close();
});
