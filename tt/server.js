'use strict';
// TIME TRIAL — CODM scrim database. Zero dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3001;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const PUB = path.join(__dirname, 'public');
const IMG = path.join(DATA_DIR, 'img');
const FILE = path.join(DATA_DIR, 'site.json');
fs.mkdirSync(IMG, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'versions'), { recursive: true });

let db;
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); }
catch { db = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8')); save(); }

function save() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, FILE);
}
function snapshot(tag) {
  const dir = path.join(DATA_DIR, 'versions');
  fs.writeFileSync(path.join(dir, Date.now() + '-' + tag + '.json'), JSON.stringify(db));
  const all = fs.readdirSync(dir).sort();
  for (const f of all.slice(0, Math.max(0, all.length - 60))) fs.unlinkSync(path.join(dir, f));
}

// ---------- helpers ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.gif': 'image/gif' };
function send(res, code, obj, extra = {}) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': typeof obj === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(body);
}
function readBody(req, max = 8e6) {
  return new Promise((ok, bad) => {
    let n = 0; const ch = [];
    req.on('data', c => { n += c.length; if (n > max) { bad(new Error('big')); req.destroy(); } else ch.push(c); });
    req.on('end', () => { try { ok(ch.length ? JSON.parse(Buffer.concat(ch).toString('utf8')) : {}); } catch { bad(new Error('json')); } });
    req.on('error', bad);
  });
}
function serveFile(res, file, cache) {
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache || 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}
const str = (v, n = 200) => String(v == null ? '' : v).slice(0, n).trim();
const id = () => crypto.randomBytes(6).toString('hex');

// ---------- auth ----------
const sessions = new Map(); // token -> expiry
const fails = new Map(); // ip -> {n, until}
function authed(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer /, '');
  const exp = t && sessions.get(t);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(t); return false; }
  return true;
}
function safeEq(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

// ---------- public view ----------
let cache = null;
function publicData() {
  if (cache) return cache;
  const players = [...db.board.players].sort((a, b) => (b.points - a.points) || a.name.localeCompare(b.name));
  cache = JSON.stringify({ ...db, log: undefined, board: { ...db.board, players }, recent: db.log.slice(-30).reverse(), updated: db.updated || 0 });
  return cache;
}
function changed(tag) { db.updated = Date.now(); cache = null; save(); if (tag) snapshot(tag); }

// ---------- validation of editable sections ----------
const SECTIONS = ['settings', 'modes', 'order', 'weapons', 'attachments', 'ammo', 'equipment', 'perks', 'skills', 'streaks', 'rules'];
function clean(v, depth = 0) {
  if (depth > 6) return null;
  if (Array.isArray(v)) return v.slice(0, 400).map(x => clean(x, depth + 1));
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).slice(0, 40)) o[str(k, 40)] = clean(v[k], depth + 1); return o; }
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  return str(v, 2000);
}

// ---------- images ----------
function saveImage(dataUrl) {
  const m = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) throw new Error('صيغة الصورة غير مدعومة');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 5e6) throw new Error('الصورة كبيرة (الحد 5MB)');
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
  const name = id() + '.' + ext;
  fs.writeFileSync(path.join(IMG, name), buf);
  return '/img/' + name;
}
function dropImage(url) {
  const m = /^\/img\/([a-f0-9]{12}\.(png|jpg|webp|gif))$/.exec(url || '');
  if (m) fs.unlink(path.join(IMG, m[1]), () => {});
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  try {
    if (p === '/api/data' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(publicData());
    }
    if (p.startsWith('/img/')) {
      const f = path.basename(p);
      if (!/^[a-f0-9]{12}\.(png|jpg|webp|gif)$/.test(f)) return send(res, 404, 'Not found');
      return serveFile(res, path.join(IMG, f), 'public, max-age=31536000, immutable');
    }
    if (p.startsWith('/api/admin/')) {
      if (req.method !== 'POST') return send(res, 405, { error: 'method' });
      const act = p.slice(11);
      const b = await readBody(req);
      if (act === 'login') {
        const f = fails.get(ip);
        if (f && f.until > Date.now()) return send(res, 429, { error: 'محاولات كثيرة، جرّب بعد شوي' });
        if (!ADMIN_PASSWORD) return send(res, 503, { error: 'كلمة مرور الإدارة ما انضبطت بالسيرفر' });
        if (!safeEq(b.password || '', ADMIN_PASSWORD)) {
          const n = (f?.n || 0) + 1; fails.set(ip, { n, until: n >= 5 ? Date.now() + 10 * 60e3 : 0 });
          return send(res, 401, { error: 'كلمة المرور غلط' });
        }
        fails.delete(ip);
        const t = crypto.randomBytes(24).toString('hex');
        sessions.set(t, Date.now() + 7 * 864e5);
        return send(res, 200, { token: t });
      }
      if (!authed(req)) return send(res, 401, { error: 'سجّل دخول من جديد' });

      if (act === 'full') return send(res, 200, db);
      if (act === 'section') {
        if (!SECTIONS.includes(b.key)) return send(res, 400, { error: 'قسم غير معروف' });
        db[b.key] = clean(b.value);
        changed(b.key);
        return send(res, 200, { ok: true });
      }
      if (act === 'board-meta') {
        db.board.title = str(b.title, 40); db.board.titleAr = str(b.titleAr, 60); db.board.moderators = str(b.moderators, 300);
        changed('board'); return send(res, 200, { ok: true });
      }
      if (act === 'player-add') {
        const name = str(b.name, 40); if (!name) return send(res, 400, { error: 'اكتب الاسم' });
        const pl = { id: id(), name, uid: str(b.uid, 30), points: Math.round(+b.points || 0), avatar: '', joined: Date.now() };
        if (b.image) pl.avatar = saveImage(b.image);
        db.board.players.push(pl); changed('player-add'); return send(res, 200, { ok: true, player: pl });
      }
      if (act === 'player-edit') {
        const pl = db.board.players.find(x => x.id === b.id); if (!pl) return send(res, 404, { error: 'اللاعبة غير موجودة' });
        if (b.name != null) pl.name = str(b.name, 40) || pl.name;
        if (b.uid != null) pl.uid = str(b.uid, 30);
        if (b.image) { dropImage(pl.avatar); pl.avatar = saveImage(b.image); }
        if (b.removeImage) { dropImage(pl.avatar); pl.avatar = ''; }
        changed('player-edit'); return send(res, 200, { ok: true });
      }
      if (act === 'player-del') {
        const i = db.board.players.findIndex(x => x.id === b.id); if (i < 0) return send(res, 404, { error: 'غير موجودة' });
        dropImage(db.board.players[i].avatar); db.board.players.splice(i, 1); changed('player-del'); return send(res, 200, { ok: true });
      }
      if (act === 'points') {
        const pl = db.board.players.find(x => x.id === b.id); if (!pl) return send(res, 404, { error: 'غير موجودة' });
        const d = Math.round(+b.delta || 0); if (!d || Math.abs(d) > 100000) return send(res, 400, { error: 'رقم غير صحيح' });
        pl.points += d;
        db.log.push({ at: Date.now(), id: pl.id, name: pl.name, delta: d, reason: str(b.reason, 120) });
        db.log = db.log.slice(-500);
        changed('points'); return send(res, 200, { ok: true, points: pl.points });
      }
      if (act === 'season-reset') {
        snapshot('before-reset');
        for (const pl of db.board.players) pl.points = 0;
        db.log.push({ at: Date.now(), id: '', name: '—', delta: 0, reason: 'تصفير الموسم' });
        changed('reset'); return send(res, 200, { ok: true });
      }
      if (act === 'build-save') {
        let bd = b.id && db.builds.find(x => x.id === b.id);
        if (!bd) { bd = { id: id(), at: Date.now() }; db.builds.unshift(bd); }
        bd.name = str(b.name, 60) || 'Build'; bd.cls = str(b.cls, 20); bd.mode = str(b.mode, 40); bd.by = str(b.by, 40); bd.note = str(b.note, 400);
        bd.attachments = Array.isArray(b.attachments) ? b.attachments.slice(0, 8).map(x => str(x, 60)).filter(Boolean) : [];
        if (b.image) { dropImage(bd.image); bd.image = saveImage(b.image); }
        changed('build'); return send(res, 200, { ok: true, build: bd });
      }
      if (act === 'build-del') {
        const i = db.builds.findIndex(x => x.id === b.id); if (i < 0) return send(res, 404, { error: 'غير موجود' });
        dropImage(db.builds[i].image); db.builds.splice(i, 1); changed('build-del'); return send(res, 200, { ok: true });
      }
      if (act === 'logo') { const u = saveImage(b.image); if (db.settings.logoFile) dropImage('/img/' + db.settings.logoFile); db.settings.logoFile = path.basename(u); changed('logo'); return send(res, 200, { ok: true }); }
      if (act === 'logout') { sessions.delete((req.headers.authorization || '').replace(/^Bearer /, '')); return send(res, 200, { ok: true }); }
      return send(res, 404, { error: 'unknown' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method');
    if (p === '/assets/logo.webp') { const lf = db.settings.logoFile; if (lf && /^[a-f0-9]{12}\.(png|jpg|webp|gif)$/.test(lf)) return serveFile(res, path.join(IMG, lf), 'no-cache'); return serveFile(res, path.join(PUB, 'assets', 'favicon.png'), 'no-cache'); }
    if (p === '/admin' || p === '/admin/') return serveFile(res, path.join(PUB, 'admin.html'));
    const f = path.normalize(path.join(PUB, decodeURIComponent(p)));
    if (!f.startsWith(PUB)) return send(res, 403, 'no');
    if (p !== '/' && fs.existsSync(f) && fs.statSync(f).isFile()) return serveFile(res, f, p.startsWith('/assets/') ? 'public, max-age=86400' : 'no-cache');
    return serveFile(res, path.join(PUB, 'index.html'));
  } catch (e) {
    return send(res, e.message === 'big' ? 413 : 400, { error: e.message === 'big' ? 'الملف كبير' : (e.message || 'خطأ') });
  }
});
server.listen(PORT, () => console.log('TIME TRIAL on', PORT));
