// 3RB STARS — دوري الكؤوس الشهري (Live Match Tracking)
// كل مباراة تنحسب من سجل المعارك (Battle Log) بقيمة trophyChange الرسمية
// سيرفر بدون أي مكتبات خارجية: يكفي Node.js 18 أو أحدث → node server.js
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// تحويل كل الزوار لرابط ثاني (نستخدمه في السيرفر القديم بعد النقل)
if (process.env.REDIRECT_TO) {
  const to = process.env.REDIRECT_TO.replace(/\/$/, '');
  http.createServer((req, res) => { res.writeHead(302, { Location: to + req.url }); res.end(); }).listen(+process.env.PORT || 3000);
  console.log('تحويل إلى', to);
  return;
}

// ───────── الإعدادات ─────────
const ROOT = __dirname;
const cfg = Object.assign({
  serverName: '3RB STARS',
  serverNameAr: 'عرب ستار',
  port: 3000,
  apiToken: '',
  apiBase: 'https://bsproxy.royaleapi.dev/v1',
  pollMinutes: 3,          // (قديم) يُستخدم كحد أعلى لفحص اللاعبين النشطين نسبيًا
  concurrency: 4,          // كم طلب بنفس الوقت
  maxRps: 5,               // أقصى عدد طلبات بالثانية (Queue + Token Bucket)
  activeSeconds: 60,       // لاعب لعب خلال آخر 30 دقيقة: نفحصه كل دقيقة
  idleMinutes: 15,         // لاعب ما لعب من يوم: كل 15 دقيقة
  profileMinutes: 10,      // تحديث الاسم والكؤوس الحالية (للعرض فقط)
  weekStartDay: 5,
  weekStartHour: 0,
  tzOffsetHours: 3,
  period: 'week',
  monthStartDay: 25,
  maxPlayers: 2000,
  adminPassword: 'change-me',
  discordInvite: ''
}, readJSON(path.join(ROOT, 'config.json'), {}));
if (process.env.PORT) cfg.port = +process.env.PORT;
if (process.env.BS_TOKEN) cfg.apiToken = process.env.BS_TOKEN;
cfg.apiToken = String(cfg.apiToken || '').replace(/["'\s]/g, '');
if (process.env.ADMIN_PASSWORD) cfg.adminPassword = process.env.ADMIN_PASSWORD;
if (process.env.API_BASE) cfg.apiBase = process.env.API_BASE;
const MOCK = process.env.MOCK === '1' || cfg.mock === true;

const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'league.json');
const MATCH_DIR = path.join(DATA_DIR, 'matches');
fs.mkdirSync(MATCH_DIR, { recursive: true });

function readJSON(f, fallback) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
}
function writeAtomic(f, data) {
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, f);                             // كتابة آمنة: ما يخترب الملف لو طفى الجهاز
}

// ───────── الفترة (أسبوع أو شهر) ─────────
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
  start -= off;
  return { id: new Date(start + off).toISOString().slice(0, 10), startedAt: start, endsAt: start + WEEK };
}

// ───────── الحالة ─────────
let state = readJSON(DATA_FILE, null) || { week: weekBounds(), players: {}, history: [], feed: [], registrationOpen: true };
state.history ||= []; state.feed ||= []; state.registrationOpen ??= true;
state.feed = state.feed.filter(f => f.mode !== undefined);   // نشيل سطور "مباشر" القديمة (نظام فرق الكؤوس)
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => writeAtomic(DATA_FILE, JSON.stringify(state)), 300);
}

// سجل مباريات كل لاعب في ملف مستقل: هو المصدر الوحيد لحساب النقاط
// { seen: [مفاتيح المباريات اللي شفناها], list: [المباريات] }
const logs = new Map();
const logFile = tag => path.join(MATCH_DIR, tag + '.json');
function getLog(tag) {
  if (!logs.has(tag)) logs.set(tag, readJSON(logFile(tag), { seen: [], list: [] }));
  return logs.get(tag);
}
function saveLog(tag) {
  const l = getLog(tag);
  // نحتفظ بكل مباريات الفترة الحالية المحسوبة + آخر 60 مباراة غيرها، وآخر 400 مفتاح
  const cur = state.week.id;
  const keep = l.list.filter(m => m.counted && m.period === cur);
  const rest = l.list.filter(m => !(m.counted && m.period === cur)).slice(-60);
  l.list = [...rest, ...keep].sort((a, b) => a.t - b.t);
  l.seen = l.seen.slice(-400);
  writeAtomic(logFile(tag), JSON.stringify(l));      // نحفظ السجل قبل ما نعلن النتيجة
}

// نعيد حساب نقاط كل لاعب من سجل مبارياته (يمنع أي احتساب مكرر بعد إعادة التشغيل)
// ───────── الفعاليات (دبل كؤوس على بطل معيّن) ─────────
state.events ||= [];
const evMult = m => {                                     // ×2 لفوز البطل خلال وقت الفعالية (وقت المباراة الرسمي)
  if (!m.brawler || !(m.tc > 0)) return 1;
  for (const e of state.events) {
    const on = e.startAt + e.lockMs, off = on + e.activeMs;
    if (m.brawler.name === e.brawler && m.t >= on && m.t < off) return e.mult || 2;
  }
  return 1;
};
function startEvent(o = {}) {
  const e = { id: Date.now().toString(36), brawler: String(o.brawler || 'COLETTE').toUpperCase(), label: o.label || 'Colette',
    startAt: Date.now(), lockMs: (+o.lockMin || 120) * 60e3, activeMs: (+o.activeMin || 120) * 60e3, mult: 2 };
  state.events.push(e); state.events = state.events.slice(-10); save(); cache = null; broadcast(); return e;
}
function publicEvent() {
  const e = state.events[state.events.length - 1];
  return e ? { id: e.id, brawler: e.brawler, label: e.label, startAt: e.startAt, unlockAt: e.startAt + e.lockMs, endAt: e.startAt + e.lockMs + e.activeMs, mult: e.mult } : null;
}

function recompute(p) {
  const l = getLog(p.tag), cur = state.week.id;
  let g = 0, n = 0, w = 0, lo = 0, lastGain = null;
  for (const m of l.list) {
    if (!m.counted || m.period !== cur) continue;
    g += m.tc * (m.mult || 1); n++;
    if (m.tc > 0) { w++; lastGain = m.t; } else if (m.tc < 0) lo++;
  }
  Object.assign(p, { gained: g, games: n, wins: w, losses: lo, lastGainAt: lastGain });
}

// ترحيل بيانات النسخة القديمة (اللي كانت تحسب بفرق الكؤوس) للنظام الجديد
for (const p of Object.values(state.players)) {
  if (!p.trackingSince) {
    p.trackingSince = Math.max(state.week.startedAt, p.registeredAt || 0);
    p.nextCheckAt = 0;
  }
  p.current ??= p.baseline;
  recompute(p);
}

// ───────── الهشتاق ─────────
function normTag(t) {
  t = String(t || '').toUpperCase().replace(/[#\s]/g, '').replace(/O/g, '0');
  return /^[0289PYLQGRJCUV]{3,14}$/.test(t) ? t : null;
}

// ───────── طابور الطلبات (Queue + Rate Limit) ─────────
const sync = {
  tokens: cfg.maxRps, last: Date.now(), running: 0, waiting: [], pausedUntil: 0,
  reqs: [], errors: 0, lastOkAt: 0, lastError: '', lastErrorAt: 0
};
function apiCall(pathPart) {                         // كل طلب يدخل الطابور ويطلع حسب السرعة المسموحة
  return new Promise((resolve, reject) => { sync.waiting.push({ pathPart, resolve, reject }); pump(); });
}
function pump() {
  const now = Date.now();
  sync.tokens = Math.min(cfg.maxRps, sync.tokens + (now - sync.last) / 1000 * cfg.maxRps); sync.last = now;
  while (sync.waiting.length && sync.running < cfg.concurrency && sync.tokens >= 1 && now >= sync.pausedUntil) {
    sync.tokens -= 1; sync.running++;
    const job = sync.waiting.shift();
    doFetch(job.pathPart).then(job.resolve, job.reject).finally(() => { sync.running--; pump(); });
  }
  if (sync.waiting.length) setTimeout(pump, Math.max(50, sync.pausedUntil - now, 1000 / cfg.maxRps));
}
async function doFetch(pathPart, attempt = 0) {
  if (MOCK) return mockApi(pathPart);
  if (!cfg.apiToken) throw Object.assign(new Error('NO_TOKEN'), { status: 500 });
  sync.reqs.push(Date.now()); if (sync.reqs.length > 2000) sync.reqs.splice(0, 1000);
  const res = await fetch(`${cfg.apiBase}${pathPart}`, {
    headers: { Authorization: `Bearer ${cfg.apiToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000)
  });
  if (res.ok) { sync.lastOkAt = Date.now(); return res.json(); }
  const body = (await res.text()).slice(0, 200);
  if ((res.status === 403 || res.status >= 500) && attempt < 2) {     // أحيانًا البروكسي يرفض مرة ويقبل بعدها: نعيد المحاولة
    console.log('[retry]', res.status, pathPart, body);
    await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
    return doFetch(pathPart, attempt + 1);
  }
  const code = { 404: 'NOT_FOUND', 403: 'BAD_TOKEN', 429: 'RATE_LIMIT', 503: 'MAINTENANCE' }[res.status] || 'API_' + res.status;
  if (res.status === 429) sync.pausedUntil = Date.now() + 10e3;      // تجاوزنا الحد: نوقف الطابور 10 ثواني
  if (res.status === 503) sync.pausedUntil = Date.now() + 60e3;      // صيانة: نوقف دقيقة
  if (res.status === 403) console.log('[403]', pathPart, body);
  sync.errors++; sync.lastError = code; sync.lastErrorAt = Date.now();
  throw Object.assign(new Error(code), { status: res.status });
}

async function fetchPlayer(tag) {
  const p = await apiCall(`/players/%23${tag}`);
  return { name: p.name, trophies: p.trophies, highest: p.highestTrophies, icon: p.icon?.id || null, club: p.club?.name || '' };
}
const fetchBattlelog = tag => apiCall(`/players/%23${tag}/battlelog`).then(r => r.items || []);

// ───────── صور الأبطال ─────────
const BR_IDS = readJSON(path.join(DATA_DIR, 'brawlers.json'), {});   // اسم البطل → رقمه
async function loadBrawlers() {
  try {
    const r = await apiCall('/brawlers');
    for (const b of r.items || []) BR_IDS[b.name] = b.id;
    writeAtomic(path.join(DATA_DIR, 'brawlers.json'), JSON.stringify(BR_IDS)); cache = null;
  } catch (e) { console.log('[brawlers]', e.message); }
}
const brId = b => b ? (b.id || BR_IDS[b.name] || null) : null;
function topBrawler(p) {                                  // البطل اللي يلعبه اللاعب أكثر هالشهر
  const l = getLog(p.tag), cnt = {}, ids = {};
  let ms = l.list.filter(m => m.brawler && m.counted && m.period === state.week.id);
  if (!ms.length) ms = l.list.filter(m => m.brawler);
  for (const m of ms) { const k = m.brawler.name; cnt[k] = (cnt[k] || 0) + 1; ids[k] ||= brId(m.brawler); }
  let best = null; for (const k in cnt) if (!best || cnt[k] > cnt[best]) best = k;
  return best ? ids[best] : null;
}
const IMG_DIR = path.join(DATA_DIR, 'img'); fs.mkdirSync(IMG_DIR, { recursive: true });
const imgJobs = new Map();
async function serveBrawlerImg(id, res) {                 // نحفظ الصورة عندنا أول مرة، وبعدها تنقرا من السيرفر
  const f = path.join(IMG_DIR, id + '.png');
  if (!fs.existsSync(f)) {
    let job = imgJobs.get(id);
    if (!job) {
      job = (async () => {
        const r = await fetch(`https://cdn.brawlify.com/brawlers/borderless/${id}.png`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error('img ' + r.status);
        writeAtomic(f, Buffer.from(await r.arrayBuffer()));
      })();
      imgJobs.set(id, job); job.catch(() => {}).finally(() => imgJobs.delete(id));
    }
    try { await job; } catch { res.writeHead(404); return res.end(); }
  }
  res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' });
  fs.createReadStream(f).pipe(res);
}

// ───────── قراءة المباريات ─────────
// "20250608T210506.000Z" → وقت
function parseBT(s) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(s || '');
  return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN;
}
function toMatch(tag, it) {
  const b = it.battle || {}, ev = it.event || {};
  const all = [...(b.players || []), ...((b.teams || []).flat())];
  const me = all.find(x => (x.tag || '').replace('#', '').toUpperCase() === tag);
  const br = me?.brawler || me?.brawlers?.[0] || null;
  const tc = typeof b.trophyChange === 'number' ? b.trophyChange : null;
  return {
    k: `${it.battleTime}|${ev.id || 0}|${b.mode || ev.mode || ''}`,
    t: parseBT(it.battleTime),
    mode: b.mode || ev.mode || '', map: ev.map || '', type: b.type || '',
    result: b.result || null, rank: b.rank ?? null, tc,
    brawler: br ? { id: br.id, name: br.name, power: br.power, trophies: br.trophies } : null,
    star: !!(b.starPlayer && (b.starPlayer.tag || '').replace('#', '').toUpperCase() === tag)
  };
}

// يعالج سجل المعارك: كل مباراة جديدة تنحسب مرة وحدة بس حسب مفتاحها
function processBattlelog(p, items, { initial = false } = {}) {
  const l = getLog(p.tag), seen = new Set(l.seen), cur = state.week;
  const battles = items.map(it => toMatch(p.tag, it)).filter(m => !isNaN(m.t)).sort((a, b) => a.t - b.t);
  const fresh = battles.filter(m => !seen.has(m.k));
  // فجوة: كل الـ 25 جديدة وأقدمها بعد آخر مباراة نعرفها → ممكن فاتت مباريات بينهم
  if (!initial && battles.length >= 25 && fresh.length === battles.length && p.lastMatchAt && battles[0].t > p.lastMatchAt) p.gapAt = Date.now();
  const counted = [];
  for (const m of fresh) {
    l.seen.push(m.k);
    if (initial || m.t < p.trackingSince) continue;            // مباريات قبل التسجيل: نعلّمها بس ما نحسبها
    if (m.tc === null) { m.counted = false; m.why = 'no-trophies'; }          // ودية/رانكد/تحديات: ما فيها كؤوس
    else if (m.t < cur.startedAt) { m.counted = false; m.why = 'previous-period'; }
    else if (m.t >= cur.endsAt) { m.counted = false; m.why = 'next-period'; }
    else { m.counted = true; m.period = cur.id; const x = evMult(m); if (x > 1) m.mult = x; counted.push(m); }
    l.list.push(m);
    p.lastMatchAt = Math.max(p.lastMatchAt || 0, m.t);
  }
  if (battles.length) p.lastMatchAt = Math.max(p.lastMatchAt || 0, battles[battles.length - 1].t);
  if (fresh.length) saveLog(p.tag);
  if (counted.length) {
    recompute(p);
    for (const m of counted) state.feed.unshift({ tag: p.tag, name: p.name, delta: m.tc * (m.mult || 1), mult: m.mult || 1, at: m.t, mode: m.mode, result: m.result, rank: m.rank, brawler: m.brawler?.name || '' });
    state.feed.sort((a, b) => b.at - a.at); state.feed = state.feed.slice(0, 40);
  }
  return counted.length;
}

// ───────── جدولة ذكية: النشط يتفحص أكثر ─────────
function nextDelay(p) {
  const since = Date.now() - (p.lastMatchAt || 0);
  if (since < 30 * 60e3) return cfg.activeSeconds * 1000;            // يلعب الحين
  if (since < 3 * HOUR) return Math.min(cfg.pollMinutes, 3) * 60e3;  // لعب قبل شوي
  if (since < DAY) return 6 * 60e3;
  return cfg.idleMinutes * 60e3;                                     // ما لعب من يوم
}
const inFlight = new Set();
let dirty = false;
async function checkPlayer(p) {
  inFlight.add(p.tag);
  try {
    const items = await fetchBattlelog(p.tag);
    if (!state.players[p.tag]) return;                               // انحذف وقت الطلب
    const n = processBattlelog(p, items);
    p.lastSyncAt = Date.now(); p.syncError = ''; p.pending = false;
    if (n || !p.profileAt || Date.now() - p.profileAt > cfg.profileMinutes * 60e3) {
      try { const d = await fetchPlayer(p.tag); Object.assign(p, { name: d.name, club: d.club, icon: d.icon, current: d.trophies }); p.profileAt = Date.now(); } catch {}
    }
    p.nextCheckAt = Date.now() + nextDelay(p);
    dirty = true;
  } catch (e) {
    if (e.status === 404 && p.pending) { delete state.players[p.tag]; dirty = true; return; }   // هشتاق غلط سجّل وقت ما كانت اللعبة ما ترد
    p.syncError = e.message; p.nextCheckAt = Date.now() + (e.status === 429 ? 15e3 : p.pending ? 20e3 : 60e3);
  } finally { inFlight.delete(p.tag); }
}
function schedule() {
  if (state.finale) return;
  const now = Date.now();
  const due = Object.values(state.players)
    .filter(p => !inFlight.has(p.tag) && (p.nextCheckAt || 0) <= now)
    .sort((a, b) => (a.nextCheckAt || 0) - (b.nextCheckAt || 0))
    .slice(0, Math.max(0, cfg.concurrency * 2 - inFlight.size));
  for (const p of due) checkPlayer(p);
}
setInterval(schedule, 500);
setInterval(() => { if (dirty) { dirty = false; save(); broadcast(); } }, 2000);

// ───────── نهاية الفترة ─────────
let rolling = null;
function checkWeek() {
  if (state.finale) return;
  const wb = weekBounds();
  if (wb.id === state.week.id) return;
  if (state.week.startedAt >= wb.startedAt && state.week.startedAt < wb.endsAt) { state.week = wb; save(); broadcast(); return; }
  // قبل ما نقفل الفترة: نفحص الكل مرة أخيرة عشان مباريات آخر دقايق تنحسب للفترة الصحيحة
  if (!rolling) {
    rolling = { deadline: Date.now() + 3 * 60e3 };
    for (const p of Object.values(state.players)) p.nextCheckAt = 0;
    return;
  }
  const done = Object.values(state.players).every(p => (p.lastSyncAt || 0) >= state.week.endsAt);
  if (done || Date.now() > rolling.deadline) { rolling = null; rollWeek(wb); }
}
function rollWeek(wb = weekBounds()) {
  const top = ranking().slice(0, 10).map(p => ({ tag: p.tag, name: p.name, gained: p.gained }));
  if (top.length) state.history.unshift({ id: state.week.id, startedAt: state.week.startedAt, endedAt: Date.now(), players: Object.keys(state.players).length, top });
  state.history = state.history.slice(0, 52);
  state.week = wb; state.feed = [];
  for (const p of Object.values(state.players)) { p.baseline = p.current; recompute(p); saveLog(p.tag); }
  console.log('[period] بدأت فترة جديدة', wb.id);
  save(); broadcast();
}

function ranking() {
  return Object.values(state.players).sort((a, b) =>
    b.gained - a.gained || (a.lastGainAt || 9e15) - (b.lastGainAt || 9e15) || (b.current || 0) - (a.current || 0));
}

function syncInfo() {
  const now = Date.now(), ps = Object.values(state.players);
  const lastSync = ps.reduce((m, p) => Math.max(m, p.lastSyncAt || 0), 0);
  return {
    queue: sync.waiting.length + sync.running, due: ps.filter(p => (p.nextCheckAt || 0) <= now).length,
    perMin: sync.reqs.filter(t => now - t < 60e3).length, lastSync, lastOkAt: sync.lastOkAt,
    paused: now < sync.pausedUntil, error: now - sync.lastErrorAt < 5 * 60e3 && now - sync.lastOkAt > 3 * 60e3 ? sync.lastError : '',
    rolling: !!rolling
  };
}

function publicBoard() {
  return {
    serverName: cfg.serverName, serverNameAr: cfg.serverNameAr, discordInvite: cfg.discordInvite,
    week: state.week, now: Date.now(), lastPoll: syncInfo().lastSync, pollMinutes: cfg.pollMinutes,
    registrationOpen: state.registrationOpen, mock: MOCK, live: true,
    players: ranking().map((p, i) => ({ r: i + 1, tag: p.tag, name: p.name, club: p.club, discord: p.discord, base: p.baseline, cur: p.current, g: p.gained, n: p.games || 0, w: p.wins || 0, l: p.losses || 0, sy: p.lastSyncAt || 0, gap: !!(p.gapAt && Date.now() - p.gapAt < DAY), bi: topBrawler(p) })),
    feed: state.feed.slice(0, 15),
    event: publicEvent(),
    finale: state.finale || null,
    sync: syncInfo()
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
function board() { cache ||= publicBoard(); cache.now = Date.now(); cache.sync = syncInfo(); cache.lastPoll = cache.sync.lastSync; return cache; }

// ───────── HTTP ─────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json', '.glb': 'model/gltf-binary', '.webp': 'image/webp' };
const rate = new Map();
function limited(ip, max = 8) {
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

    // سجل مباريات لاعب
    const pm = /^\/api\/player\/([^/]+)$/.exec(url.pathname);
    if (pm) {
      const tag = normTag(decodeURIComponent(pm[1])), p = tag && state.players[tag];
      if (!p) return send(res, 404, { error: 'اللاعب مو مسجّل' });
      const list = getLog(tag).list.slice(-60).reverse().map(m => m.brawler && !m.brawler.id ? { ...m, brawler: { ...m.brawler, id: brId(m.brawler) } } : m);
      return send(res, 200, {
        tag, name: p.name, club: p.club, cur: p.current, g: p.gained, n: p.games || 0, w: p.wins || 0, l: p.losses || 0,
        lastSyncAt: p.lastSyncAt || 0, nextCheckAt: p.nextCheckAt || 0, syncError: p.syncError || '', gap: !!(p.gapAt && Date.now() - p.gapAt < DAY),
        trackingSince: p.trackingSince, period: state.week.id, matches: list
      });
    }

    if (url.pathname === '/api/register' && req.method === 'POST') {
      if (limited(ip)) return send(res, 429, { error: 'محاولات كثيرة، انتظر دقيقة' });
      if (!state.registrationOpen || state.finale) return send(res, 403, { error: 'التسجيل مقفل حاليًا' });
      const b = await body(req);
      const tag = normTag(b.tag);
      if (!tag) return send(res, 400, { error: 'اكتب الهشتاق صح، مثال: #2PP0LQ8' });
      const discord = String(b.discord || '').trim().slice(0, 40);
      if (!discord) return send(res, 400, { error: 'اكتب اسمك في الديسكورد' });
      if (state.players[tag]) return send(res, 409, { error: 'هذا الهشتاق مسجّل من قبل', tag });
      if (Object.keys(state.players).length >= cfg.maxPlayers) return send(res, 403, { error: 'اكتمل العدد' });
      let d = null, items = null;
      try { d = await fetchPlayer(tag); items = await fetchBattlelog(tag); }
      catch (e) { if (e.status === 404) return send(res, 404, { error: ERR.NOT_FOUND }); }   // لو سيرفرات اللعبة ما ردت: نسجله ونتحقق منه بعدين
      const now = Date.now();
      const p = state.players[tag] = { tag, name: d ? d.name : '#' + tag, club: d?.club || '', icon: d?.icon || null, discord, baseline: d?.trophies ?? null, current: d?.trophies ?? null, gained: 0, games: 0, wins: 0, losses: 0, lastGainAt: null, registeredAt: now, trackingSince: now, profileAt: d ? now : 0, lastSyncAt: items ? now : 0, nextCheckAt: now + (items ? cfg.activeSeconds * 1000 : 15e3), pending: !items };
      if (items) processBattlelog(p, items, { initial: true });     // المباريات القديمة تتعلّم كـ"مشافة" وما تنحسب
      save(); broadcast();
      if (!items) return send(res, 200, { ok: true, pending: true, tag, name: p.name });
      return send(res, 200, { ok: true, tag, name: d.name, trophies: d.trophies });
    }

    if (url.pathname.startsWith('/api/admin/') && req.method === 'POST') {
      if (limited('admin' + ip, 15)) return send(res, 429, { error: 'محاولات كثيرة' });
      const b = await body(req);
      if (!isAdmin(b.password)) return send(res, 401, { error: 'كلمة السر غلط' });
      const act = url.pathname.slice(11);
      if (act === 'login') return send(res, 200, { ok: true, registrationOpen: state.registrationOpen, sync: syncInfo(), players: Object.values(state.players).map(p => ({ tag: p.tag, name: p.name, discord: p.discord, g: p.gained, n: p.games || 0, registeredAt: p.registeredAt, lastSyncAt: p.lastSyncAt || 0, syncError: p.syncError || '' })) });
      if (act === 'remove') { const t = normTag(b.tag); if (!state.players[t]) return send(res, 404, { error: 'مو موجود' }); delete state.players[t]; logs.delete(t); try { fs.unlinkSync(logFile(t)); } catch {} save(); broadcast(); return send(res, 200, { ok: true }); }
      if (act === 'toggle') { state.registrationOpen = !!b.open; save(); broadcast(); return send(res, 200, { ok: true, registrationOpen: state.registrationOpen }); }
      if (act === 'reset-week') { rollWeek(); return send(res, 200, { ok: true }); }
      if (act === 'refresh') { for (const p of Object.values(state.players)) p.nextCheckAt = 0; return send(res, 200, { ok: true }); }
      if (act === 'event-start') return send(res, 200, { ok: true, event: startEvent(b) });
      if (act === 'event-stop') { state.events = state.events.slice(0, -1); save(); cache = null; broadcast(); return send(res, 200, { ok: true }); }
      if (act === 'finale') { const h = state.history[0]; state.finale = b.on && h ? { id: h.id, players: h.players, top: h.top.slice(0, 3), at: Date.now() } : null; save(); cache = null; broadcast(); return send(res, 200, { ok: true, finale: state.finale }); }
      if (act === 'clear-history') { state.history = []; save(); return send(res, 200, { ok: true }); }
      if (act === 'export') { const lg = {}; for (const t of Object.keys(state.players)) lg[t] = getLog(t); return send(res, 200, { state, logs: lg }); }
      return send(res, 404, { error: 'أمر مو معروف' });
    }

    const im = /^\/img\/b\/(16\d{6})\.png$/.exec(url.pathname);
    if (im) return serveBrawlerImg(im[1], res);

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

// ───────── وضع تجريبي ─────────
const mockMem = {};
const MOCK_NAMES = ['Falcon', 'صقر الشمال', 'Abood', 'ذيب', 'Nasser', 'BoSaud', 'Shadow', 'ملك الشيلي', 'Hamad', 'Spike', 'Ghost', 'فهد', 'Zizo', 'Mortis', 'K7', 'ابو فيصل', 'Turki', 'Leon', 'Rayan', 'Storm'];
const MOCK_MODES = [['gemGrab', 'Hard Rock Mine'], ['brawlBall', 'Super Beach'], ['knockout', 'Belle\'s Rock'], ['soloShowdown', 'Skull Creek'], ['heist', 'Safe Zone'], ['hotZone', 'Ring of Fire']];
const MOCK_BR = ['SHELLY', 'COLT', 'EDGAR', 'MORTIS', 'LEON', 'SPIKE', 'CROW', 'PIPER'];
function mockApi(p) {
  const tag = /%23([^/]+)/.exec(p)[1];
  const h = parseInt(crypto.createHash('md5').update(tag).digest('hex').slice(0, 8), 16);
  const m = mockMem[tag] ||= { name: MOCK_NAMES[h % MOCK_NAMES.length], trophies: 15000 + (h % 60000), club: ['Arab Kings', '3RB STAR', ''][h % 3], log: [] };
  if (p.endsWith('/battlelog')) {
    if (Math.random() < 0.3) {                                        // مباراة جديدة أحيانًا
      const [mode, map] = MOCK_MODES[Math.floor(Math.random() * MOCK_MODES.length)];
      const sd = mode === 'soloShowdown', win = Math.random() < 0.55, tc = Math.random() < 0.08 ? undefined : (win ? 4 + Math.floor(Math.random() * 8) : -(2 + Math.floor(Math.random() * 6)));
      const bt = new Date(Date.now() - Math.floor(Math.random() * 30e3)).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '.000Z');
      const meP = { tag: '#' + tag, name: m.name, brawler: { name: MOCK_BR[Math.floor(Math.random() * MOCK_BR.length)], power: 11, trophies: 900 } };
      const battle = sd ? { mode, type: 'ranked', rank: win ? 2 : 7, trophyChange: tc, players: [meP] } : { mode, type: tc === undefined ? 'friendly' : 'ranked', result: win ? 'victory' : 'defeat', trophyChange: tc, teams: [[meP], []] };
      m.log.unshift({ battleTime: bt, event: { id: 15000000 + Math.floor(Math.random() * 999), mode, map }, battle });
      if (tc) m.trophies += tc;
      m.log = m.log.slice(0, 25);
    }
    return Promise.resolve({ items: m.log });
  }
  return Promise.resolve({ name: m.name, trophies: m.trophies, highestTrophies: m.trophies, club: { name: m.club } });
}
if (MOCK && !Object.keys(state.players).length) {
  const chars = '0289PYLQGRJCUV';
  for (let n = 0; n < 120; n++) {
    let t = ''; for (let k = 0; k < 8; k++) t += chars[Math.floor(Math.random() * chars.length)];
    state.players[t] = { tag: t, name: t, club: '', discord: 'demo', baseline: 0, current: 0, gained: 0, games: 0, registeredAt: Date.now(), trackingSince: Date.now() - 60e3, nextCheckAt: 0 };
  }
  save();
}

server.listen(cfg.port, () => {
  console.log(`\n⭐ ${cfg.serverName} شغّال على http://localhost:${cfg.port}`);
  console.log(`   لوحة الإدارة: http://localhost:${cfg.port}/admin`);
  console.log(`   تتبع المباريات: ${Object.keys(state.players).length} لاعب، ${cfg.maxRps} طلب/ثانية كحد أقصى`);
  if (MOCK) console.log('   ⚠ وضع تجريبي (بيانات وهمية)');
  else if (!cfg.apiToken) console.log('   ⚠ ما حطيت apiToken في config.json');
});

setInterval(checkWeek, 30e3);
try { const f = path.join(DATA_DIR, 'event-start.json'); if (fs.existsSync(f)) { const o = JSON.parse(fs.readFileSync(f, 'utf8') || '{}'); fs.unlinkSync(f); const e = startEvent(o); console.log('🎉 فعالية بدأت:', e.brawler, new Date(e.startAt).toISOString()); } } catch (e) { console.log('[event]', e.message); }
if (!MOCK) { setTimeout(loadBrawlers, 5e3); setInterval(loadBrawlers, 864e5); }
setInterval(() => { for (const r of clients) r.write(': ping\n\n'); }, 25e3);
