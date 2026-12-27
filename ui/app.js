'use strict';
const $ = (id) => document.getElementById(id);
const show = (id, on) => $(id).classList.toggle('oculto', !on);
let setup = false, s = null, chats = null, editKey = false, timer = null;

async function api(method, path, body) {
  const r = await fetch('/api' + path, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/session' && path !== '/password') gate();
  if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status);
  return d;
}
function toast(msg, err) {
  $('toast').textContent = msg;
  $('toast').className = err ? 'toast erro' : 'toast';
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $('toast').classList.add('oculto'), err ? 8000 : 4000);
}
/** Runs an action with its button disabled, then refreshes. */
async function act(btn, fn, ok) {
  if (btn) btn.disabled = true;
  try { await fn(); if (ok) toast(ok); } catch (e) { toast(e.message, true); }
  if (btn) btn.disabled = false;
  await refresh();
}
const onSubmit = (id, fn, ok) => { $(id).onsubmit = (e) => { e.preventDefault(); act(e.submitter, fn, ok); }; };
const onClick = (id, fn, ok) => { $(id).onclick = () => act($(id), fn, ok); };
const size = (b) => { const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']; const i = b ? Math.min(Math.floor(Math.log2(b) / 10), 5) : 0; return (b / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + u[i]; };

async function gate() {
  clearInterval(timer); timer = null;
  try {
    const r = await api('GET', '/session');
    show('offline', false);
    if (r.signedIn) return open();
    setup = r.setup;
  } catch { show('offline', true); setTimeout(gate, 3000); return; }
  show('app', false); show('signOut', false); show('gate', true); show('gateRepeatBox', setup);
  $('user').textContent = '';
  $('gateTitle').textContent = setup ? 'Choose a password' : 'Sign in';
  $('gateHint').textContent = setup ? 'It protects this page. Use at least 10 characters.' : 'Enter the password of this page.';
  $('gateButton').textContent = setup ? 'Save password' : 'Sign in';
  $('gatePass').autocomplete = setup ? 'new-password' : 'current-password';
  $('gatePass').focus();
}
$('gate').onsubmit = async (e) => {
  e.preventDefault();
  const password = $('gatePass').value;
  if (setup && password !== $('gateRepeat').value) return toast('The passwords do not match', true);
  $('gateButton').disabled = true;
  try { await api('POST', setup ? '/setup' : '/session', { password }); $('gate').reset(); open(); }
  catch (err) { toast(err.message, true); }
  $('gateButton').disabled = false;
};
function open() {
  show('gate', false); show('app', true); show('signOut', true);
  if (!timer) timer = setInterval(refresh, 2000);
  refresh();
}
async function refresh() {
  if (!timer) return;
  try { s = await api('GET', '/state'); show('offline', false); render(); }
  catch (e) { if (e instanceof TypeError) show('offline', true); }
}

function render() {
  $('version').textContent = 'v' + s.version;
  $('user').textContent = s.user ? 'Signed in as ' + (s.user.name || s.user.username || s.user.phone) : '';
  $('problem').textContent = s.problem || ''; show('problem', !!s.problem);
  const l = s.login;
  show('keyCard', !s.ready && (!s.hasKey || editKey));
  show('loginCard', !s.ready && s.hasKey && !editKey && !s.connecting);
  show('loginStart', !l); show('loginCancel', !!l);
  show('loginQr', !!l && l.step === 'qr' && !l.error); show('codeForm', !!l && l.step === 'code'); show('twofaForm', !!l && l.step === 'password');
  show('qrWait', !(l && l.qr));
  if (l && l.qr) { if ($('qrImg').getAttribute('src') !== l.qr) $('qrImg').src = l.qr; } else $('qrImg').removeAttribute('src');
  $('loginError').textContent = (l && l.error) || ''; show('loginError', !!(l && l.error));
  show('main', s.ready);

  $('usage').textContent = `${s.stats.files.toLocaleString()} files, ${s.stats.dirs.toLocaleString()} folders, ${size(s.stats.bytes)}`;
  const box = $('transfers'); box.textContent = s.transfers.length ? '' : 'Nothing is being transferred.';
  for (const t of s.transfers) {
    const el = document.createElement('div'); el.className = 'item';
    const add = (tag, cls, text) => { const x = document.createElement(tag); x.className = cls; x.textContent = text; el.append(x); return x; };
    add('span', 'tipo', t.type === 'upload' ? 'Upload' : 'Download'); add('span', 'nome', t.name);
    add('span', '', t.total ? `${size(t.done)} of ${size(t.total)}` : size(t.done));
    const i = document.createElement('i'); i.style.width = (t.total ? Math.min(100, (t.done / t.total) * 100) : 0) + '%';
    add('div', 'barra', '').append(i); box.append(el);
  }
  const y = s.sync;
  if (document.activeElement !== $('syncEvery')) $('syncEvery').value = String(y.every);
  $('syncAuto').checked = y.auto;
  $('syncRun').disabled = y.running || !y.keys.length;
  $('syncStatus').textContent = y.running ? `Importing ${y.title || ''}…` : `${y.keys.length} chats selected. ` + (y.last ? 'Last import: ' + new Date(y.last).toLocaleString() + '.' : 'Not imported yet.') + (y.error ? ' Problem: ' + y.error : '');
  const e = s.encryption;
  $('encStatus').textContent = !e.exists ? 'Off. Files are stored in your private channel as they are.'
    : !e.unlocked ? (e.enabled ? 'Locked. Uploads and encrypted files wait until you enter the password.' : 'Off for new files. Older encrypted files need the password.')
    : e.enabled ? 'On. New files are encrypted before they leave the server.' : 'Off for new files. Older encrypted files can be opened.';
  show('encSetup', !e.exists); show('encUnlock', e.exists && !e.unlocked); show('encToggle', e.exists);
  $('encToggle').textContent = e.enabled ? 'Stop encrypting new files' : 'Encrypt new files';
  $('backupStatus').textContent = s.backupPending ? 'The file list has changes that will be backed up to Telegram within 5 minutes.' : 'The file list is backed up to Telegram.';
  const g = $('log'), end = g.scrollTop + g.clientHeight >= g.scrollHeight - 10;
  g.textContent = s.log.join('\n'); if (end) g.scrollTop = g.scrollHeight;
}

function drawChats() {
  const f = $('chatFilter').value.trim().toLowerCase(), box = $('chats'); box.textContent = '';
  for (const c of chats.filter((x) => x.title.toLowerCase().includes(f))) {
    const row = document.createElement('label'); row.className = 'conv';
    const i = document.createElement('input'); i.type = 'checkbox'; i.checked = c.on; i.onchange = () => { c.on = i.checked; };
    const t = document.createElement('span'); t.className = 't'; t.textContent = c.title;
    const k = document.createElement('span'); k.className = 'tag'; k.textContent = { self: 'You', channel: 'Channel', group: 'Group' }[c.kind] || '';
    row.append(i, t, k); box.append(row);
  }
}
onSubmit('keyForm', async () => { await api('POST', '/key', { apiId: $('apiId').value, apiHash: $('apiHash').value }); $('keyForm').reset(); editKey = false; }, 'Key accepted by Telegram');
onClick('changeKey', async () => { editKey = true; });
onClick('qrStart', () => api('POST', '/login/qr'));
onSubmit('phoneForm', async () => { const r = await api('POST', '/login/phone', { phone: $('phone').value }); toast(r.viaApp ? 'The code is in your Telegram app' : 'The code was sent by SMS'); });
onSubmit('codeForm', async () => { await api('POST', '/login/code', { code: $('code').value }); $('codeForm').reset(); });
onSubmit('twofaForm', async () => { await api('POST', '/login/password', { password: $('twofa').value }); $('twofaForm').reset(); });
onClick('loginCancel', () => api('POST', '/login/cancel'));
$('logout').onclick = () => { if (confirm('Sign out of Telegram? Your files stay in Telegram, but the drive stops working until you sign in again.')) act($('logout'), () => api('POST', '/telegram/logout'), 'Signed out'); };
onClick('backup', () => api('POST', '/backup'), 'File list backed up');
onClick('loadChats', async () => { const on = new Set(s.sync.keys); chats = (await api('GET', '/chats')).items.map((c) => ({ ...c, on: on.has(c.key) })); show('chatBox', true); drawChats(); });
$('chatFilter').oninput = () => chats && drawChats();
onClick('saveChats', () => api('POST', '/sync/config', { chats: chats.filter((c) => c.on).map((c) => c.key) }), 'Selection saved');
onClick('syncRun', () => api('POST', '/sync/run'), 'Import started');
$('syncAuto').onchange = () => act(null, () => api('POST', '/sync/config', { auto: $('syncAuto').checked }));
$('syncEvery').onchange = () => act(null, () => api('POST', '/sync/config', { every: Number($('syncEvery').value) }));
onSubmit('encSetup', async () => { if ($('enc1').value !== $('enc2').value) throw new Error('The passwords do not match'); await api('POST', '/encryption/setup', { password: $('enc1').value }); $('encSetup').reset(); }, 'Encryption is on');
onSubmit('encUnlock', async () => { await api('POST', '/encryption/unlock', { password: $('encPass').value }); $('encUnlock').reset(); }, 'Unlocked');
onClick('encToggle', () => api('POST', '/encryption/enabled', { enabled: !s.encryption.enabled }));
$('signOut').onclick = async () => { await api('DELETE', '/session').catch(() => {}); gate(); };
gate();
