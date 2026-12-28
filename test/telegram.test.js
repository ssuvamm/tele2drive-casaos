'use strict';
// The real upload/download code against a stand-in for the Telegram connection.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { TelegramStorage, PART_SIZE } = require('../server/lib/telegram');
const { applyCTR } = require('../server/lib/crypto');

function make({ lie = 0, failEvery = 0 } = {}) {
  const t = new TelegramStorage({ apiId: 1, apiHash: 'x'.repeat(32), session: '', log() {} });
  const got = new Map(); let calls = 0, stored = null, id = 0, big = null;
  t.peer = 'peer';
  t.client = { session: { dcId: 2 }, getSender: async () => ({ send: async (r) => {
    if (failEvery && ++calls % failEvery === 0) throw new Error('flaky');
    got.set(r.filePart, Buffer.from(r.bytes)); big = r.className.includes('Big') ? r.fileTotalParts : null;
  } }), sendFile: async (_p, o) => { stored = Buffer.concat([...got.keys()].sort((a, b) => a - b).map((k) => got.get(k))); t.opts = o; return { id: ++id, media: { document: { size: stored.length - lie } } }; }, invoke: async () => ({}),
  invokeWithSender: async (r) => ({ bytes: stored.subarray(Number(r.offset), Number(r.offset) + r.limit) }) };
  return { t, get stored() { return stored; }, got, get big() { return big; } };
}
for (const n of [1, 512 * 1024, 512 * 1024 + 1, 10 * 1024 * 1024, 10 * 1024 * 1024 + 1, 23456789]) for (const known of [true, false]) for (const key of [null, crypto.randomBytes(32)]) {
  test(`upload ${n} bytes, size ${known ? 'known' : 'unknown'}, ${key ? 'encrypted' : 'plain'}`, async () => {
    const m = make({ failEvery: n > 5e6 ? 9 : 0 }), data = crypto.randomBytes(n);
    const u = m.t.newUpload({ name: 'a_b*c*.bin', size: known ? n : -1, encrypt: key });
    for (let o = 0; o < n; o += 70001) await u.write(data.subarray(o, o + 70001));
    const r = await u.finish('cap');
    assert.equal(r.size, n);
    assert.ok(data.equals(key ? applyCTR(key, r.iv, 0, m.stored) : m.stored));
    assert.equal(m.t.opts.parseMode, false);
    for (const [i, b] of m.got) assert.ok(i === m.got.size - 1 || b.length === 512 * 1024, 'equal piece sizes');
    assert.equal(m.t.opts.file.parts, m.got.size);
  });
}
test('a file Telegram did not store completely is reported as failed', async () => {
  const m = make({ lie: 1 }), u = m.t.newUpload({ name: 'x', size: 4 }); await u.write(Buffer.from('abcd'));
  await assert.rejects(u.finish(''), /stored 3 of 4/);
});
test('parts stay below what Telegram accepts for free accounts', () => assert.ok(PART_SIZE / (512 * 1024) <= 4000 && Number.isInteger(PART_SIZE / (512 * 1024))));
test('closing a connection ends its ping loop and its transfer connections', async () => {
  const t = new TelegramStorage({ apiId: 1, apiHash: 'x'.repeat(32), session: '', log() {} }); let closed = 0;
  t.client._exportedSenderPromises.set(2, Promise.resolve({ disconnect: async () => { closed++; } }));
  t.client._exportedSenderPromises.set(4, Promise.reject(new Error('never connected')));
  await t.disconnect(); await new Promise((r) => setTimeout(r, 20));
  assert.equal(t.client._destroyed, true); assert.equal(closed, 1);
});
test('stopping a download early does not crash the process', async () => {
  const m = make(), data = crypto.randomBytes(9 << 20), u = m.t.newUpload({ name: 'x', size: data.length }); await u.write(data); await u.finish('');
  m.t._message = async () => ({ media: { document: { dcId: 2 } } }); m.t._location = () => ({ dcId: 2, loc: null });
  let n = 0; m.t._getChunk = async (_p, o) => { if (o >= 3 << 20) throw new Error('late failure'); return data.subarray(o, o + (1 << 20)); };
  for await (const b of m.t.readRange({ msgId: 1 }, 0, data.length - 1)) if (++n === 2 && b) break;
  await new Promise((r) => setTimeout(r, 100));
});
test('when Telegram says wait, all uploads wait together and nothing is lost', async () => {
  const t = new TelegramStorage({ apiId: 1, apiHash: 'x'.repeat(32), session: '', log: (m) => logs.push(m) }), logs = [], got = new Map();
  let until = 0, sends = 0, refused = 0; t.peer = 'peer';
  t.client = { session: { dcId: 2 }, getSender: async () => ({ send: async (r) => {
    sends++; await new Promise((r) => setTimeout(r, 5));
    if (sends === 8) until = Date.now() + 600;
    if (Date.now() < until) { refused++; throw Object.assign(new Error('wait'), { seconds: 0.6 }); }
    const k = String(r.fileId); if (!got.has(k)) got.set(k, new Map()); got.get(k).set(r.filePart, Buffer.from(r.bytes));
  } }), sendFile: async (_p, o) => { const m = got.get(String(o.file.id)), b = Buffer.concat([...m.keys()].sort((a, b) => a - b).map((k) => m.get(k))); got.set(o.file.name, b); return { id: 1, media: { document: { size: b.length } } }; } };
  const files = [1, 2, 3, 4].map((i) => ({ name: 'f' + i, data: crypto.randomBytes(4 << 20) }));
  await Promise.all(files.map(async ({ name, data }) => { const u = t.newUpload({ name, size: data.length }); await u.write(data); await u.finish(''); }));
  for (const { name, data } of files) assert.ok(got.get(name).equals(data));
  assert.ok(refused >= 1 && refused <= 6, `refused ${refused}`); assert.equal(sends, 32 + refused);
  assert.equal(logs.length, 1); assert.ok(t._up.slots < 6 && t._up.busy === 0 && !t._up.queue.length);
});
test('a cancelled upload sends nothing more', async () => {
  const t = new TelegramStorage({ apiId: 1, apiHash: 'x'.repeat(32), session: '', log() {} }); let sends = 0; t.peer = 'peer';
  t.client = { session: { dcId: 2 }, getSender: async () => ({ send: async () => { sends++; throw Object.assign(new Error('wait'), { seconds: 0.2 }); } }) };
  const u = t.newUpload({ name: 'x', size: 8 << 20 }), w = u.write(Buffer.alloc(8 << 20)); await new Promise((r) => setTimeout(r, 100));
  u.cancel(); const n = sends; await assert.rejects(w, /cancelled/);
  await new Promise((r) => setTimeout(r, 700)); assert.equal(sends, n); assert.equal(t._up.busy, 0);
});
test('reading waits out a speed limit instead of failing', async () => {
  const t = new TelegramStorage({ apiId: 1, apiHash: 'x'.repeat(32), session: '', log() {} }); let n = 0;
  t._message = async () => ({}); t._location = () => ({ dcId: 2, loc: null });
  t.client = { getSender: async () => ({}), invokeWithSender: async () => { if (++n < 9) throw Object.assign(new Error('wait'), { seconds: 0.01 }); return { bytes: Buffer.from('ok') }; } };
  assert.equal((await t._getChunk({ msgId: 1 }, 0, {})).toString(), 'ok'); assert.equal(t._down.busy, 0);
});
