// 3RB STAR — دوري الكؤوس الشهري
// سيرفر بدون أي مكتبات خارجية: يكفي Node.js 18 أو أحدث → node server.js
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ───────── الإعدادات ─────────
const ROOT = __dirname;
const cfg = Object.assign({
  serverName: '3RB STAR',
  serverNameAr: 'عرب ستار',
  port: 3000,
  apiToken: '',
  apiBase: 'https://bsproxy.royaleapi.dev/v1',
  pollMinutes: 3,
  concurrency: 5,
  weekStartDay: 5,      // 0=الأحد ... 5=الجمعة 6=السبت
  weekStartHour: 0,
  tzOffsetHours: 3,     // توقيت البحرين/السعودية
  maxPlayers: 2000,
  adminPassword: 'change-me',
  discordInvite: ''
}, readJSON(path.join(ROOT, 'config.json'), {}));

if (process.env.PORT) cfg.port = +process.env.PORT;
if (process.env.BS_TOKEN) cfg.apiToken = process.env.BS_TOKEN;
cfg.apiToken = String(cfg.apiToken || '').replace(/["'\s]/g, '');
if (process.env.ADMIN_PASSWORD) cfg.adminPassword = process.env.ADMIN_PASSWORD;
const MOCK = process.env.MOCK === '1' || cfg.mock === true;

const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'league.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

function readJSON(f, fallback) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
}

// ───────── الأسبوع ─────────
const HOUR = 3600e3, DAY = 24 * HOUR, WEEK = 7 * DAY;
function weekBounds(now = Date.now()) {
  const off = cfg.tzOffsetHours * HOUR;
  const local = new Date(now + off);                 // نقرأ الحقول بـ UTC = التوقيت المحلي
  if (cfg.period === 'month') {                      // دوري شهري: يتصفر كل شهر في يوم monthStartDay
    const d = cfg.monthStartDay || 25;
    let y = local.getUTCFullYear(), m = local.getUTCMonth();
    if (local.getUTCDate() < d || (local.getUTCDate() === d && local.getUTCHours() < cfg.weekStartHour)) m -= 1;
    const s = Date.UTC(y, m, d, cfg.weekStartHour), e = Date.UTC(y, m + 1, d, cfg.weekStartHour);
    return { id: new Date(s).toISOString().slice(0, 10), startedAt: s - off, endsAt: e - off };
  }
  let start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), cfg.weekStartHour);
  const back = (local.getUTCDay() - cfg.weekStartDay + 7) % 7;
  start -= back * DAY;
  if (start > now + off) start -= WEEK;
  start -= off;                                      // نرجعها لـ UTC الحقيقي
  return { id: new Date(start + off).toISOString().slice(0, 10), startedAt: start, endsAt: start + WEEK };
}

// ───────── الحالة ─────────
let state = readJSON(DATA_FILE, null) || { week: weekBounds(), players: {}, history: [], feed: [], registrationOpen: true };
state.history ||= []; state.feed ||= []; state.registrationOpen ??= true;
let lastPoll = 0, polling = false, saveTimer = null;

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, DATA_FILE);                    // كتابة آمنة: ما يخترب الملف لو طفى الجهاز
  }, 300);
}

// ───────── الهشتاق ─────────
function normTag(t) {
  t = String(t || '').toUpperCase().replace(/[#\s]/g, '').replace(/O/g, '0');
  return /^[0289PYLQGRJCUV]{3,14}$/.test(t) ? t : null;
}

// ───────── Brawl Stars API ─────────
async function fetchPlayer(tag) {
  if (MOCK) return mockPlayer(tag);
  if (!cfg.apiToken) throw Object.assign(new Error('NO_TOKEN'), { status: 500 });
  const res = await fetch(`${cfg.apiBase}/players/%23${tag}`, {
    headers: { Authorization: `Bearer ${cfg.apiToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000)
  });
  if (res.status === 404) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  if (res.status === 403) console.log('[403]', await res.clone().text());
  if (res.status === 403) throw Object.assign(new Error('BAD_TOKEN'), { status: 403 });
  if (res.status === 429) throw Object.assign(new Error('RATE_LIMIT'), { status: 429 });
  if (res.status === 503) throw Object.assign(new Error('MAINTENANCE'), { status: 503 });
  if (!res.ok) throw Object.assign(new Error('API_' + res.status), { status: res.status });
  const p = await res.json();
  return {
    name: p.name, trophies: p.trophies, highest: p.highestTrophies,
    icon: p.icon?.id || null, club: p.club?.name || '', color: p.nameColor || null
  };
}

// وضع تجريبي: لاعبين وهميين وكؤوسهم تزيد عشوائيًا
const mockMem = {};
const MOCK_NAMES = ['Falcon', 'صقر الشمال', 'Abood', 'ذيب', 'Nasser', 'BoSaud', 'Shadow', 'ملك الشيلي', 'Hamad', 'Spike', 'Ghost', 'فهد', 'Zizo', 'Mortis', 'K7', 'ابو فيصل', 'Turki', 'Leon', 'Rayan', 'Storm'];
function mockPlayer(tag) {
  const h = parseInt(crypto.createHash('md5').update(tag).digest('hex').slice(0, 8), 16);
  if (!mockMem[tag]) mockMem[tag] = {
    name: MOCK_NAMES[h % MOCK_NAMES.length] + (h % 7 ? '' : ' ' + (h % 99)),
    trophies: 15000 + (h % 60000), icon: null, club: ['Arab Kings', '3RB STAR', 'Desert Wolves', ''][h % 4], color: null
  };
  const m = mockMem[tag];
  if (Math.random() < 0.25) m.trophies += Math.floor(Math.random() * 40) - 8;
  return Promise.resolve({ ...m, highest: m.trophies });
}

// ───────── التحديث الدوري ─────────
async function refreshAll() {
  if (polling) return; polling = true;
  const tags = Object.keys(state.players);
  let changed = false, i = 0, errors = 0;
  async function worker() {
    while (i < tags.length) {
      const tag = tags[i++], pl = state.players[tag];
      try {
        const d = await fetchPlayer(tag);
        if (d.trophies !== pl.current || d.name !== pl.name) {
          const delta = d.trophies - pl.current;
          Object.assign(pl, { name: d.name, club: d.club, icon: d.icon, current: d.trophies });
          pl.gained = pl.current - pl.baseline;
          if (delta !== 0) {
            if (delta > 0) pl.lastGainAt = Date.now();
            state.feed.unshift({ tag, name: pl.name, delta, at: Date.now() });
          }
          changed = true;
        }
      } catch (e) {
        errors++;
        if (e.status === 429) await sleep(5000);
      }
      if (!MOCK) await sleep(120);
    }
  }
  await Promise.all(Array.from({ length: cfg.concurrency }, worker));
  state.feed = state.feed.slice(0, 40);
  lastPoll = Date.now(); polling = false;
  if (errors) console.log(`[poll] ${tags.length} لاعب، ${errors} أخطاء`);
  if (changed) save(); broadcast();
}

async function checkWeek() {
  const wb = weekBounds();
  if (wb.id === state.week.id) return;
  if (state.week.startedAt >= wb.startedAt && state.week.startedAt < wb.endsAt) { state.week = wb; save(); broadcast(); return; }
  await refreshAll();                                // آخر تحديث قبل ما نقفل الأسبوع
  rollWeek(wb);
}
function rollWeek(wb = weekBounds()) {
  const top = ranking().slice(0, 10).map(p => ({ tag: p.tag, name: p.name, gained: p.gained }));
  if (top.length) state.history.unshift({ id: state.week.id, startedAt: state.week.startedAt, endedAt: Date.now(), players: Object.keys(state.players).length, top });
  state.history = state.history.slice(0, 52);
  for (const p of Object.values(state.players)) { p.baseline = p.current; p.gained = 0; p.lastGainAt = null; }
  state.week = wb; state.feed = [];
  console.log('[week] بدأت فترة جديدة', wb.id);
  save(); broadcast();
}

function ranking() {
  return Object.values(state.players).sort((a, b) =>
    b.gained - a.gained || (a.lastGainAt || 9e15) - (b.lastGainAt || 9e15) || b.current - a.current);
}

function publicBoard() {
  return {
    serverName: cfg.serverName, serverNameAr: cfg.serverNameAr, discordInvite: cfg.discordInvite,
    week: state.week, now: Date.now(), lastPoll, pollMinutes: cfg.pollMinutes,
    registrationOpen: state.registrationOpen, mock: MOCK,
    players: ranking().map((p, i) => ({ r: i + 1, tag: p.tag, name: p.name, club: p.club, discord: p.discord, base: p.baseline, cur: p.current, g: p.gained })),
    feed: state.feed.slice(0, 15)
  };
}

// ───────── بث مباشر (SSE) ─────────
const clients = new Set();
let cache = null;
function broadcast() {
  cache = null;
  const msg = `event: update\ndata: ${JSON.stringify(board())}\n\n`;
  for (const res of clients) res.write(msg);
}
function board() { cache ||= publicBoard(); cache.now = Date.now(); cache.lastPoll = lastPoll; return cache; }

// ───────── HTTP ─────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };
const rate = new Map();
function limited(ip, max = 8) {                      // حماية بسيطة من السبام: 8 محاولات بالدقيقة
  const now = Date.now(), r = (rate.get(ip) || []).filter(t => now - t < 60e3);
  r.push(now); rate.set(ip, r); return r.length > max;
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise(r => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e4) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(b)); } catch { r({}); } }); });
}
function isAdmin(pw) {
  const a = Buffer.from(String(pw || '')), b = Buffer.from(cfg.adminPassword);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const ERR = { NOT_FOUND: 'الهشتاق غلط، ما لقينا لاعب فيه', BAD_TOKEN: 'مفتاح الـ API غلط أو الـ IP مو مضاف', RATE_LIMIT: 'ضغط على السيرفر، جرب بعد دقيقة', MAINTENANCE: 'اللعبة في صيانة، جرب بعدين', NO_TOKEN: 'المشرف ما حط مفتاح الـ API' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  try {
    if (url.pathname === '/api/board') return send(res, 200, board());

    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`retry: 5000\nevent: update\ndata: ${JSON.stringify(board())}\n\n`);
      clients.add(res); req.on('close', () => clients.delete(res));
      return;
    }

    if (url.pathname === '/api/history') return send(res, 200, state.history);

    if (url.pathname === '/api/register' && req.method === 'POST') {
      if (limited(ip)) return send(res, 429, { error: 'محاولات كثيرة، انتظر دقيقة' });
      if (!state.registrationOpen) return send(res, 403, { error: 'التسجيل مقفل حاليًا' });
      const b = await body(req);
      const tag = normTag(b.tag);
      if (!tag) return send(res, 400, { error: 'اكتب الهشتاق صح، مثال: #2PP0LQ8' });
      const discord = String(b.discord || '').trim().slice(0, 40);
      if (!discord) return send(res, 400, { error: 'اكتب اسمك في الديسكورد' });
      if (state.players[tag]) return send(res, 409, { error: 'هذا الهشتاق مسجّل من قبل', tag });
      if (Object.keys(state.players).length >= cfg.maxPlayers) return send(res, 403, { error: 'اكتمل العدد' });
      let d;
      try { d = await fetchPlayer(tag); } catch (e) { return send(res, e.status === 404 ? 404 : 502, { error: ERR[e.message] || 'صار خطأ، جرب مرة ثانية' }); }
      state.players[tag] = { tag, name: d.name, club: d.club, icon: d.icon, discord, baseline: d.trophies, current: d.trophies, gained: 0, lastGainAt: null, registeredAt: Date.now() };
      save(); broadcast();
      return send(res, 200, { ok: true, tag, name: d.name, trophies: d.trophies });
    }

    if (url.pathname.startsWith('/api/admin/') && req.method === 'POST') {
      if (limited('admin' + ip, 15)) return send(res, 429, { error: 'محاولات كثيرة' });
      const b = await body(req);
      if (!isAdmin(b.password)) return send(res, 401, { error: 'كلمة السر غلط' });
      const act = url.pathname.slice(11);
      if (act === 'login') return send(res, 200, { ok: true, registrationOpen: state.registrationOpen, players: Object.values(state.players).map(p => ({ tag: p.tag, name: p.name, discord: p.discord, g: p.gained, registeredAt: p.registeredAt })) });
      if (act === 'remove') { const t = normTag(b.tag); if (!state.players[t]) return send(res, 404, { error: 'مو موجود' }); delete state.players[t]; save(); broadcast(); return send(res, 200, { ok: true }); }
      if (act === 'toggle') { state.registrationOpen = !!b.open; save(); broadcast(); return send(res, 200, { ok: true, registrationOpen: state.registrationOpen }); }
      if (act === 'reset-week') { await refreshAll(); rollWeek(); return send(res, 200, { ok: true }); }
      if (act === 'refresh') { await refreshAll(); return send(res, 200, { ok: true }); }
      if (act === 'clear-history') { state.history = []; save(); return send(res, 200, { ok: true }); }
      return send(res, 404, { error: 'أمر مو معروف' });
    }

    // ملفات الموقع
    let f = url.pathname === '/' ? '/index.html' : url.pathname === '/admin' ? '/admin.html' : url.pathname;
    f = path.normalize(path.join(ROOT, 'public', f));
    if (!f.startsWith(path.join(ROOT, 'public'))) return send(res, 403, {});
    fs.readFile(f, (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    console.error(e); send(res, 500, { error: 'خطأ في السيرفر' });
  }
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

// بيانات تجريبية: 150 لاعب عشان تشوف الجدول مليان
if (MOCK && !Object.keys(state.players).length) {
  const chars = '0289PYLQGRJCUV';
  for (let n = 0; n < 150; n++) {
    let t = ''; for (let k = 0; k < 8; k++) t += chars[Math.floor(Math.random() * chars.length)];
    const d = mockMem[t] ? mockMem[t] : (mockPlayer(t), mockMem[t]);
    const base = d.trophies - Math.max(0, Math.floor((Math.random() ** 2) * 900) - 60);
    state.players[t] = { tag: t, name: d.name, club: d.club, discord: d.name.toLowerCase().replace(/\s/g, '_'), baseline: base, current: d.trophies, gained: d.trophies - base, lastGainAt: Date.now() - Math.random() * 3 * DAY, registeredAt: Date.now() };
  }
  save();
}

server.listen(cfg.port, () => {
  console.log(`\n⭐ ${cfg.serverName} شغّال على http://localhost:${cfg.port}`);
  console.log(`   لوحة الإدارة: http://localhost:${cfg.port}/admin`);
  if (MOCK) console.log('   ⚠ وضع تجريبي (بيانات وهمية)');
  else if (!cfg.apiToken) console.log('   ⚠ ما حطيت apiToken في config.json');
});

setTimeout(refreshAll, 2000);
setInterval(refreshAll, (MOCK ? 0.25 : cfg.pollMinutes) * 60e3);
setInterval(checkWeek, 60e3);
setInterval(() => { for (const r of clients) r.write(': ping\n\n'); }, 25e3);
