'use strict';
const fs = require('fs');
const path = require('path');

function norm(p) {
  p = String(p || '/');
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}
const keyOf = (p) => norm(p);
const parentOf = (p) => { const n = norm(p); const i = n.lastIndexOf('/'); return i <= 0 ? '/' : n.slice(0, i); };
const baseOf = (p) => { const n = norm(p); return n.slice(n.lastIndexOf('/') + 1); };
const tagOf = (pt) => (pt.chat ? `${pt.chat.type}${pt.chat.id || ''}:${pt.msgId}` : `main:${pt.msgId}`);

class IndexStore {
  constructor(file) {
    this.file = file;
    this.nodes = new Map();
    this.children = new Map();
    this.rev = 0;
    this.onChange = null;
    this._saveTimer = null;
    this._reset();
  }

  _reset() {
    this.nodes.clear();
    this.children.clear();
    this.meta = {};
    const now = Date.now();
    this.nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });
    this.children.set('/', new Set());
  }

  /** 'ok' | 'new' (no index yet) | 'corrupt' (unreadable files are set aside, never overwritten). */
  load() {
    let seen = false;
    for (const f of [this.file, this.file + '.bak']) {
      try {
        const data = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (!Array.isArray(data.nodes)) throw new Error('not an index file');
        this.fromJSON(data);
        return 'ok';
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        seen = true;
        console.error('[index] cannot read', f, e.message);
        fs.renameSync(f, `${f}.corrupt-${Date.now()}`);
      }
    }
    return seen ? 'corrupt' : 'new';
  }

  get empty() { return this.nodes.size <= 1; }

  fromJSON(data) {
    this._reset();
    this.rev = Number(data.rev) || 0;
    this.meta = data.meta && typeof data.meta === 'object' ? data.meta : {};
    const list = (data.nodes || []).slice().sort((a, b) => a.path.length - b.path.length);
    for (const n of list) {
      if (!n || !n.path || n.path === '/') continue;
      try { this._insert(n); } catch { /* skip a damaged entry */ }
    }
  }

  toJSON() {
    return { app: 'tele2drive-casaos', version: 1, rev: this.rev, savedAt: Date.now(), nodes: [...this.nodes.values()], meta: this.meta };
  }

  _insert(node) {
    const k = keyOf(node.path);
    const pk = keyOf(parentOf(node.path));
    if (!this.nodes.has(pk)) this.mkdirp(parentOf(node.path), true);
    this.nodes.set(k, node);
    if (!this.children.has(pk)) this.children.set(pk, new Set());
    this.children.get(pk).add(k);
    if (node.type === 'dir' && !this.children.has(k)) this.children.set(k, new Set());
  }

  changed() {
    this.rev++;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 400);
    if (this.onChange) this.onChange();
  }

  saveNow() {
    clearTimeout(this._saveTimer);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(this.toJSON())); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.renameSync(this.file, this.file + '.bak'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    fs.renameSync(tmp, this.file);
  }

  get(p) { return this.nodes.get(keyOf(p)) || null; }

  list(p) {
    const set = this.children.get(keyOf(p));
    if (!set) return [];
    return [...set].map((k) => this.nodes.get(k)).filter(Boolean)
      .sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === 'dir' ? -1 : 1));
  }

  mkdirp(p, silent) {
    const n = norm(p);
    if (n === '/') return this.nodes.get('/');
    const existing = this.get(n);
    if (existing) {
      if (existing.type !== 'dir') throw Object.assign(new Error('A file with that name exists'), { code: 'ENOTDIR' });
      return existing;
    }
    this.mkdirp(parentOf(n), true);
    const now = Date.now();
    const node = { path: n, type: 'dir', mtime: now, ctime: now };
    this._insert(node);
    if (!silent) this.changed(); else this.rev++;
    return node;
  }

  mkdir(p, extra) {
    const n = norm(p);
    if (n === '/') throw Object.assign(new Error('The root folder already exists'), { code: 'EEXIST' });
    if (this.get(n)) throw Object.assign(new Error('That name already exists'), { code: 'EEXIST' });
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('The parent folder does not exist'), { code: 'ENOENT' });
    const node = this.mkdirp(n, true);
    Object.assign(node, extra || {});
    this.changed();
    return node;
  }

  putFile(p, { size, parts, mtime, extra }) {
    const n = norm(p);
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('The parent folder does not exist'), { code: 'ENOENT' });
    const old = this.get(n);
    if (old && old.type === 'dir') throw Object.assign(new Error('The target is a folder'), { code: 'EISDIR' });
    const now = Date.now();
    const node = { path: old ? old.path : n, type: 'file', size, parts, mtime: mtime || now, ctime: old ? old.ctime : now };
    if (extra) Object.assign(node, extra);
    if (old) this.nodes.set(keyOf(n), node); else this._insert(node);
    this.changed();
    return old ? old.parts || [] : [];
  }

  touch(p) {
    const node = this.get(p);
    if (!node) return;
    node.mtime = Date.now();
    this.changed();
  }

  remove(p) {
    const k = keyOf(p);
    if (k === '/') throw Object.assign(new Error('The root folder cannot be deleted'), { code: 'EPERM' });
    const node = this.nodes.get(k);
    if (!node) throw Object.assign(new Error('Not found'), { code: 'ENOENT' });
    const removed = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      if (nd.type === 'dir') for (const c of [...(this.children.get(key) || [])]) walk(c);
      else removed.push(...(nd.parts || []));
      this.nodes.delete(key);
      this.children.delete(key);
    };
    walk(k);
    this.children.get(keyOf(parentOf(node.path)))?.delete(k);
    this.changed();
    return removed;
  }

  /** Refuses targets inside the source, or that contain it: both would drop files from the tree. */
  _checkNesting(src, dst) {
    if (src === '/' || dst === '/' || dst.startsWith(src + '/') || src.startsWith(dst + '/')) {
      throw Object.assign(new Error('A folder cannot be moved or copied into itself or over its parent'), { code: 'EPERM' });
    }
  }

  /** Move/rename: only the index changes, nothing is uploaded again. */
  move(from, to, overwrite) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('The source does not exist'), { code: 'ENOENT' });
    const dst = norm(to);
    const srcK = keyOf(from), dstK = keyOf(dst);
    if (srcK === dstK) return [];
    this._checkNesting(src.path, dst);
    const parent = this.get(parentOf(dst));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('The target folder does not exist'), { code: 'ENOENT' });
    let removed = [];
    if (this.get(dst)) {
      if (!overwrite) throw Object.assign(new Error('The target already exists'), { code: 'EEXIST' });
      removed = this.remove(dst);
    }
    const items = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      items.push(nd);
      if (nd.type === 'dir') for (const c of [...(this.children.get(key) || [])]) walk(c);
    };
    walk(srcK);
    const srcPath = src.path;
    const srcParentKey = keyOf(parentOf(srcPath));
    for (const nd of items) { this.nodes.delete(keyOf(nd.path)); this.children.delete(keyOf(nd.path)); }
    this.children.get(srcParentKey)?.delete(srcK);
    for (const nd of items) {
      nd.path = dst + nd.path.slice(srcPath.length);
      this._insert(nd);
    }
    this.changed();
    return removed;
  }

  copy(from, to, overwrite) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('The source does not exist'), { code: 'ENOENT' });
    const dst = norm(to);
    if (src.path === dst) throw Object.assign(new Error('Source and target are the same'), { code: 'EPERM' });
    this._checkNesting(src.path, dst);
    const parent = this.get(parentOf(dst));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('The target folder does not exist'), { code: 'ENOTDIR' });
    let removed = [];
    if (this.get(dst)) {
      if (!overwrite) throw Object.assign(new Error('The target already exists'), { code: 'EEXIST' });
      removed = this.remove(dst);
    }
    const items = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      items.push(nd);
      if (nd.type === 'dir') for (const c of [...(this.children.get(key) || [])]) walk(c);
    };
    walk(keyOf(from));
    for (const nd of items) {
      const copy = JSON.parse(JSON.stringify(nd));
      delete copy.channel; // a folder channel belongs to one folder only
      copy.path = dst + nd.path.slice(src.path.length);
      this._insert(copy);
    }
    this.changed();
    return removed;
  }

  usedTags() {
    const s = new Set();
    for (const n of this.nodes.values()) if (n.type === 'file') for (const pt of n.parts || []) s.add(tagOf(pt));
    return s;
  }

  stats() {
    let files = 0, dirs = 0, bytes = 0;
    for (const n of this.nodes.values()) {
      if (n.type === 'file') { files++; bytes += n.size || 0; } else dirs++;
    }
    return { files, dirs: Math.max(0, dirs - 1), bytes };
  }
}

module.exports = { IndexStore, norm, keyOf, parentOf, baseOf, tagOf };
