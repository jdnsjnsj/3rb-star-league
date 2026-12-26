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
const MEDIA = {};
try { const mj = JSON.parse(fs.readFileSync(path.join(__dirname, 'media.json'), 'utf8')); for (const k of Object.keys(mj)) if (/^[a-z0-9-]+\.webp$/.test(k)) MEDIA[k] = Buffer.from(mj[k], 'base64'); } catch {}
fs.mkdirSync(IMG, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'versions'), { recursive: true });

let db;
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); }
catch { db = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8')); save(); }
if (!db.assets || typeof db.assets !== 'object') db.assets = {};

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
  const players = [...db.board.players].sort((a, b) => (b.points - a.points) || a.name.localeCompare(b.name)).map(({ pin, salt, ...p }) => p);
  cache = JSON.stringify({ ...db, log: undefined, secret: undefined, board: { ...db.board, players }, recent: db.log.slice(-30).reverse(), updated: db.updated || 0 });
  return cache;
}
// ---------- player accounts (UID + PIN) ----------
if (!db.secret) { db.secret = crypto.randomBytes(32).toString('hex'); save(); }
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
const signTok = (id, exp) => id + '.' + exp + '.' + crypto.createHmac('sha256', db.secret).update(id + '.' + exp).digest('hex').slice(0, 32);
function playerFromTok(t) {
  const [id, exp, sig] = String(t || '').split('.');
  if (!id || !exp || !sig || +exp < Date.now()) return null;
  const want = signTok(id, exp).split('.')[2];
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  return db.board.players.find(x => x.id === id) || null;
}
const meView = p => ({ id: p.id, uid: p.uid, name: p.name, av: p.av || 0, avatar: p.avatar || '', points: p.points, banner: p.banner || '', bnr: p.bnr || 0, accent: p.accent || 0, bio: p.bio || '', favW: p.favW || '', favM: p.favM || '', badges: p.badges || [] });
const cleanBio = v => str(v, 400).replace(/(https?:\/\/|www\.)\S+/gi, '').replace(/discord(app)?\.(gg|com\/invite)\/\S+/gi, '').replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 120);
const pFails = new Map();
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
    if (p.startsWith('/api/me/')) {
      if (req.method !== 'POST') return send(res, 405, { error: 'method' });
      const act = p.slice(8), b = await readBody(req, 2e6);
      if (act === 'join' || act === 'login') {
        const f = pFails.get(ip);
        if (f && f.until > Date.now()) return send(res, 429, { error: 'محاولات كثيرة، جرّب بعد 10 دقايق' });
        const uid = str(b.uid, 40).replace(/\s/g, '').replace(/^@/, '').toLowerCase(), pin = str(b.pin, 4);
        if (!/^[a-z0-9_.]{2,32}$/.test(uid)) return send(res, 400, { error: 'اكتب يوزرك في الديسكورد صح (حروف إنقليزية وأرقام و _ و . بس)' });
        if (!/^\d{4}$/.test(pin)) return send(res, 400, { error: 'الرمز السري لازم يكون 4 أرقام' });
        let pl = db.board.players.find(x => x.uid === uid);
        if (act === 'join') {
          const name = str(b.name, 24); const av = Math.max(0, Math.min(8, Math.round(+b.av || 0)));
          if (name.length < 2) return send(res, 400, { error: 'اكتب اسمك في اللعبة' });
          if (pl && pl.pin) return send(res, 409, { error: 'هذا اليوزر مسجّل من قبل، سجّل دخول' });
          const salt = crypto.randomBytes(8).toString('hex');
          if (!pl) { pl = { id: id(), uid, name, points: 0, avatar: '', joined: Date.now() }; db.board.players.push(pl); }
          else pl.name = name;
          if (b.photo && String(b.photo).length < 1.5e6) { const u = saveImage(b.photo); dropImage(pl.avatar); pl.avatar = u; }
          Object.assign(pl, { av, salt, pin: hashPin(pin, salt) });
          changed('join');
        } else {
          if (!pl || !pl.pin || !crypto.timingSafeEqual(Buffer.from(hashPin(pin, pl.salt), 'hex'), Buffer.from(pl.pin, 'hex'))) {
            const n = (f?.n || 0) + 1; pFails.set(ip, { n, until: n >= 6 ? Date.now() + 10 * 60e3 : 0 });
            return send(res, 401, { error: 'اليوزر أو الرمز السري غلط' });
          }
          pFails.delete(ip);
        }
        return send(res, 200, { token: signTok(pl.id, Date.now() + 60 * 864e5), me: meView(pl) });
      }
      const pl = playerFromTok(b.token);
      if (!pl) return send(res, 401, { error: 'سجّل دخول من جديد' });
      if (act === 'get') return send(res, 200, { me: meView(pl) });
      if (act === 'update') {
        if (b.name != null) { const n = str(b.name, 24); if (n.length < 2) return send(res, 400, { error: 'الاسم قصير' }); pl.name = n; }
        if (b.photoDel) { dropImage(pl.avatar); pl.avatar = ''; }
        if (b.photo) { if (String(b.photo).length > 1.5e6) return send(res, 400, { error: 'الصورة كبيرة' }); const u = saveImage(b.photo); dropImage(pl.avatar); pl.avatar = u; pl.av = 0; }
        if (b.bannerDel) { dropImage(pl.banner); pl.banner = ''; if (!pl.bnr) pl.bnr = 0; }
        if (b.banner) { if (String(b.banner).length > 1.5e6) return send(res, 400, { error: 'الصورة كبيرة' }); const u = saveImage(b.banner); dropImage(pl.banner); pl.banner = u; pl.bnr = 0; }
        if (b.bnr != null) pl.bnr = Math.max(-1, Math.min(8, Math.round(+b.bnr || 0)));
        if (b.accent != null) pl.accent = Math.max(0, Math.min(7, Math.round(+b.accent || 0)));
        if (b.bio != null) pl.bio = cleanBio(b.bio);
        if (b.favW != null) pl.favW = str(b.favW, 40);
        if (b.favM != null) pl.favM = str(b.favM, 40);
        if (b.av != null) pl.av = Math.max(0, Math.min(8, Math.round(+b.av || 0)));
        changed('me'); return send(res, 200, { me: meView(pl) });
      }
      return send(res, 404, { error: 'unknown' });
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
        dropImage(db.board.players[i].avatar); dropImage(db.board.players[i].banner); db.board.players.splice(i, 1); changed('player-del'); return send(res, 200, { ok: true });
      }
      if (act === 'points') {
        const pl = db.board.players.find(x => x.id === b.id); if (!pl) return send(res, 404, { error: 'غير موجودة' });
        const d = Math.round(+b.delta || 0); if (!d || Math.abs(d) > 100000) return send(res, 400, { error: 'رقم غير صحيح' });
        pl.points += d;
        db.log.push({ at: Date.now(), id: pl.id, name: pl.name, delta: d, reason: str(b.reason, 120) });
        db.log = db.log.slice(-500);
        changed('points'); return send(res, 200, { ok: true, points: pl.points });
      }
      if (act === 'log-del') {
        const i = db.log.findIndex(l => l.at === +b.at && l.id === str(b.id, 40)); if (i < 0) return send(res, 404, { error: 'السطر غير موجود' });
        db.log.splice(i, 1); changed('log-del'); return send(res, 200, { ok: true });
      }
      if (act === 'log-clear') { snapshot('before-log-clear'); db.log = []; changed('log-clear'); return send(res, 200, { ok: true }); }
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
      if (act === 'player-profile') {
        const pl = db.board.players.find(x => x.id === b.id); if (!pl) return send(res, 404, { error: 'غير موجودة' });
        if (Array.isArray(b.badges)) pl.badges = b.badges.slice(0, 6).map(x => str(x, 24)).filter(Boolean);
        if (b.clearBanner) { dropImage(pl.banner); pl.banner = ''; pl.bnr = 0; }
        if (b.clearAvatar) { dropImage(pl.avatar); pl.avatar = ''; }
        if (b.clearBio) pl.bio = '';
        changed('profile'); return send(res, 200, { ok: true });
      }
      if (act === 'asset') {
        const aid = str(b.id, 80);
        if (!/^[a-z]{1,8}:[a-z0-9-]{1,60}$/.test(aid)) return send(res, 400, { error: 'معرّف صورة غير صالح' });
        const old = db.assets[aid];
        if (b.image) db.assets[aid] = saveImage(b.image); else delete db.assets[aid];
        if (old) dropImage(old);
        changed('asset'); return send(res, 200, { ok: true, url: db.assets[aid] || '' });
      }
      if (act === 'logout') { sessions.delete((req.headers.authorization || '').replace(/^Bearer /, '')); return send(res, 200, { ok: true }); }
      return send(res, 404, { error: 'unknown' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method');
    if (p === '/assets/logo.webp') { const lf = db.settings.logoFile; if (lf && /^[a-f0-9]{12}\.(png|jpg|webp|gif)$/.test(lf)) return serveFile(res, path.join(IMG, lf), 'no-cache'); return serveFile(res, path.join(PUB, 'assets', 'favicon.png'), 'no-cache'); }
    if (p.startsWith('/media/') && MEDIA[p.slice(7)]) { const mb = MEDIA[p.slice(7)]; res.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': mb.length, 'Cache-Control': 'public, max-age=604800' }); return res.end(mb); }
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
