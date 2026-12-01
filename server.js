/* =====================================================================
   Samui Luxe — backend (server.js)

   Zero dependencies: only Node.js built-ins (http, crypto, fs, sqlite).
   No package.json and no `npm install` needed.

   Requires Node.js 22.13+ (Node 24 LTS recommended) for `node:sqlite`.

   Run:   node server.js
   Files: server.js, index.html, admin.html, schema.sql, .env
   ===================================================================== */
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/* ---------------------------------------------------------------------
   Config (.env)
   --------------------------------------------------------------------- */
const ROOT = __dirname;
const ENV_FILE = path.join(ROOT, '.env');
if (fs.existsSync(ENV_FILE)) {
  try { process.loadEnvFile(ENV_FILE); } catch (e) { console.error('Could not read .env:', e.message); process.exit(1); }
}

const env = process.env;
const IS_PROD = env.NODE_ENV === 'production';
const toInt = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);
const toBool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

const CONFIG = {
  port: toInt(env.PORT, 3000),
  host: env.HOST || '0.0.0.0',
  dbPath: path.resolve(ROOT, env.DB_PATH || './data/samui.db'),
  sessionSecret: env.SESSION_SECRET || '',
  sessionDays: toInt(env.SESSION_DAYS, 30),
  adminSessionHours: toInt(env.ADMIN_SESSION_HOURS, 12),
  adminUsername: env.ADMIN_USERNAME || 'admin',
  adminPassword: env.ADMIN_PASSWORD || '',
  cookieSecure: toBool(env.COOKIE_SECURE, IS_PROD),
  trustProxy: toBool(env.TRUST_PROXY, false),
  reviewPoints: toInt(env.REVIEW_POINTS, 30),
  allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
};

function fatal(msg) { console.error('\n[config] ' + msg + '\n'); process.exit(1); }

if (CONFIG.sessionSecret.length < 32) {
  if (IS_PROD) fatal('SESSION_SECRET must be set to a random string of at least 32 characters.');
  CONFIG.sessionSecret = crypto.randomBytes(32).toString('hex');
  console.warn('[config] SESSION_SECRET not set — using a temporary one (all logins reset on restart).');
}
if (!CONFIG.adminPassword) {
  if (IS_PROD) fatal('ADMIN_PASSWORD must be set.');
  console.warn('[config] ADMIN_PASSWORD not set — admin login is disabled.');
} else if (IS_PROD && (CONFIG.adminPassword.length < 12 || /change.?me/i.test(CONFIG.adminPassword))) {
  fatal('ADMIN_PASSWORD is too weak for production (min 12 chars, not the example value).');
}

/* ---------------------------------------------------------------------
   Database (SQLite via node:sqlite)
   --------------------------------------------------------------------- */
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  fatal(`This server needs Node.js 22.13 or newer (found ${process.version}). Node 24 LTS is recommended.`);
}

fs.mkdirSync(path.dirname(CONFIG.dbPath), { recursive: true });
const db = new DatabaseSync(CONFIG.dbPath);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
`);
db.exec(fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8'));

// Prepared-statement cache
const stmtCache = new Map();
function q(sql) {
  let s = stmtCache.get(sql);
  if (!s) { s = db.prepare(sql); stmtCache.set(sql, s); }
  return s;
}
const one = (sql, ...p) => q(sql).get(...p);
const all = (sql, ...p) => q(sql).all(...p);
const run = (sql, ...p) => q(sql).run(...p);

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

const nowIso = () => new Date().toISOString();

/* ---------------------------------------------------------------------
   Errors & validation
   --------------------------------------------------------------------- */
class ApiError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const bad = (code) => new ApiError(400, code);

function str(v, { max = 1000, min = 0, field = 'MISSING_FIELDS' } = {}) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string' && typeof v !== 'number') throw bad(field);
  const s = String(v).trim();
  if (s.length < min) throw bad(field);
  if (s.length > max) throw bad(field === 'MISSING_FIELDS' ? 'TOO_LONG' : field);
  return s;
}
function int(v, { min = -Infinity, max = Infinity, code = 'INVALID_NUMBER' } = {}) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(code);
  return n;
}
function normalizePhone(v) {
  let digits = String(v ?? '').replace(/\D/g, '');
  if (digits.startsWith('66') && digits.length === 11) digits = '0' + digits.slice(2); // +66 8x → 08x
  if (digits.length < 9 || digits.length > 15) throw bad('INVALID_PHONE');
  return digits;
}
function cleanName(v) {
  const s = str(v, { min: 1, max: 80 }).replace(/\s+/g, ' ');
  if (/[\u0000-\u001f<>]/.test(s)) throw bad('INVALID_NAME');
  return s;
}
function checkPassword(v) {
  if (typeof v !== 'string' || v.length === 0) throw bad('MISSING_FIELDS');
  if (v.length < 6) throw bad('WEAK_PASSWORD');
  if (v.length > 100) throw bad('PASSWORD_TOO_LONG');
  return v;
}
function safeHttpUrl(v, { allowEmpty = true } = {}) {
  const s = str(v, { max: 2000 });
  if (!s) { if (allowEmpty) return ''; throw bad('INVALID_URL'); }
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw 0;
    return u.href;
  } catch { throw bad('INVALID_URL'); }
}
const SLUG_RE = /^[a-z0-9_]{2,50}$/;

/* ---------------------------------------------------------------------
   Passwords (scrypt) & tokens
   --------------------------------------------------------------------- */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function scryptAsync(password, salt, opts) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, opts.keylen, { N: opts.N, r: opts.r, p: opts.p, maxmem: 64 * 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key)));
  });
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}
async function verifyPassword(password, stored) {
  try {
    const [algo, N, r, p, saltB64, keyB64] = String(stored).split('$');
    if (algo !== 'scrypt') return false;
    const expected = Buffer.from(keyB64, 'base64');
    const key = await scryptAsync(password, Buffer.from(saltB64, 'base64'), { N: +N, r: +r, p: +p, keylen: expected.length });
    return crypto.timingSafeEqual(key, expected);
  } catch { return false; }
}
// Used when the phone is unknown so login takes the same time either way.
let DUMMY_HASH = '';
hashPassword(crypto.randomBytes(16).toString('hex')).then(h => { DUMMY_HASH = h; });

const tokenHash = (token) => crypto.createHmac('sha256', CONFIG.sessionSecret).update(token).digest('hex');

function safeEqualStr(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/* ---------------------------------------------------------------------
   Cookies & sessions
   --------------------------------------------------------------------- */
const USER_COOKIE = 'sl_session';
const ADMIN_COOKIE = 'sl_admin';

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function cookieHeader(name, value, maxAgeSec) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (CONFIG.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}
function addCookie(res, c) {
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, c) : [c]);
}

function createSession(req, res, { userId = null, isAdmin = false }) {
  const token = crypto.randomBytes(32).toString('base64url');
  const ttlSec = isAdmin ? CONFIG.adminSessionHours * 3600 : CONFIG.sessionDays * 86400;
  const expires = new Date(Date.now() + ttlSec * 1000).toISOString();
  run(`INSERT INTO sessions (token_hash, user_id, is_admin, ip, user_agent, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
    tokenHash(token), userId, isAdmin ? 1 : 0, clientIp(req), String(req.headers['user-agent'] || '').slice(0, 300), expires);
  addCookie(res, cookieHeader(isAdmin ? ADMIN_COOKIE : USER_COOKIE, token, ttlSec));
}

function destroySession(req, res, isAdmin) {
  const name = isAdmin ? ADMIN_COOKIE : USER_COOKIE;
  const token = parseCookies(req)[name];
  if (token) run(`DELETE FROM sessions WHERE token_hash = ?`, tokenHash(token));
  addCookie(res, cookieHeader(name, '', 0));
}

function sessionFor(req, isAdmin) {
  const token = parseCookies(req)[isAdmin ? ADMIN_COOKIE : USER_COOKIE];
  if (!token || token.length > 200) return null;
  const s = one(`SELECT * FROM sessions WHERE token_hash = ? AND is_admin = ?`, tokenHash(token), isAdmin ? 1 : 0);
  if (!s) return null;
  if (s.expires_at < nowIso()) { run(`DELETE FROM sessions WHERE token_hash = ?`, s.token_hash); return null; }
  return s;
}

function requireUser(req) {
  const s = sessionFor(req, false);
  if (!s || !s.user_id) throw new ApiError(401, 'UNAUTHORIZED');
  const u = one(`SELECT * FROM users WHERE id = ?`, s.user_id);
  if (!u) throw new ApiError(401, 'UNAUTHORIZED');
  if (u.disabled) throw new ApiError(403, 'ACCOUNT_DISABLED');
  return u;
}
function requireAdmin(req) {
  const s = sessionFor(req, true);
  if (!s) throw new ApiError(401, 'UNAUTHORIZED');
  return s;
}

// Remove expired sessions every hour
setInterval(() => { try { run(`DELETE FROM sessions WHERE expires_at < ?`, nowIso()); } catch {} }, 3600_000).unref();

/* ---------------------------------------------------------------------
   Rate limiting (in memory, per IP)
   --------------------------------------------------------------------- */
function clientIp(req) {
  if (CONFIG.trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

const buckets = new Map();
function rateLimit(req, key, limit, windowMs) {
  const id = key + '|' + clientIp(req);
  const now = Date.now();
  let b = buckets.get(id);
  if (!b || b.reset < now) { b = { count: 0, reset: now + windowMs }; buckets.set(id, b); }
  b.count++;
  if (b.count > limit) throw new ApiError(429, 'RATE_LIMITED');
}
setInterval(() => { const n = Date.now(); for (const [k, b] of buckets) if (b.reset < n) buckets.delete(k); }, 60_000).unref();

/* ---------------------------------------------------------------------
   Data shaping
   --------------------------------------------------------------------- */
function publicUser(u) {
  const checkedIn = all(`SELECT spot_id FROM checkins WHERE user_id = ? ORDER BY created_at`, u.id).map(r => r.spot_id);
  const reviewedSpots = all(`SELECT spot_id FROM reviews WHERE user_id = ?`, u.id).map(r => r.spot_id);
  return {
    id: u.id,
    name: u.name,
    phone: u.phone,
    points: u.points,
    checkedIn,
    reviewedSpots,
    equippedTitle: u.equipped_title || null,
    createdAt: u.created_at,
  };
}
function freshUser(id) { return publicUser(one(`SELECT * FROM users WHERE id = ?`, id)); }

function spotOut(s, admin = false) {
  const o = {
    id: s.id, name: s.name, nameEn: s.name_en, short: s.short, shortEn: s.short_en,
    cat: s.cat, pts: s.pts, img: s.img, icon: s.icon, desc: s.desc, descEn: s.desc_en,
    intro: s.intro, introEn: s.intro_en, coords: s.coords, mapUrl: s.map_url,
    lat: s.lat, lng: s.lng,
  };
  if (admin) Object.assign(o, { sortOrder: s.sort_order, active: !!s.active, checkins: s.checkins ?? 0, reviews: s.reviews ?? 0, avgRating: s.avg_rating ?? null });
  return o;
}
function titleOut(t, admin = false) {
  const o = { id: t.id, cost: t.cost, th: t.th, en: t.en };
  if (admin) Object.assign(o, { sortOrder: t.sort_order, active: !!t.active, equippedBy: t.equipped_by ?? 0 });
  return o;
}
function reviewOut(r, admin = false) {
  const o = {
    id: r.id, author: r.author, spotId: r.spot_id, spotName: r.spot_name, spotNameEn: r.spot_name_en,
    rating: r.rating, text: r.text, createdAt: r.created_at,
  };
  if (admin) Object.assign(o, { userId: r.user_id, phone: r.phone, hidden: !!r.hidden, ptsAwarded: r.pts_awarded });
  return o;
}

function addPoints(userId, delta, reason) {
  if (!delta) return;
  run(`UPDATE users SET points = MAX(0, points + ?), updated_at = ? WHERE id = ?`, delta, nowIso(), userId);
  run(`INSERT INTO point_logs (user_id, delta, reason) VALUES (?, ?, ?)`, userId, delta, reason);
}

function isUniqueError(e) { return /UNIQUE constraint failed/i.test(String(e && e.message)); }

/* ---------------------------------------------------------------------
   Router
   --------------------------------------------------------------------- */
const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  routes.push({ method, re, keys, handler });
}

/* ======================= PUBLIC / MEMBER API ======================= */

route('GET', '/api/health', () => ({ ok: true, time: nowIso() }));

route('GET', '/api/spots', () => ({
  spots: all(`SELECT * FROM spots WHERE active = 1 ORDER BY sort_order, created_at`).map(s => spotOut(s)),
}));

route('GET', '/api/titles', () => ({
  titles: all(`SELECT * FROM titles WHERE active = 1 ORDER BY cost, sort_order`).map(t => titleOut(t)),
}));

route('POST', '/api/auth/register', async ({ req, res, body }) => {
  rateLimit(req, 'register', 10, 60 * 60 * 1000);
  const name = cleanName(body.name);
  const phone = normalizePhone(body.phone);
  const password = checkPassword(body.password);
  if (one(`SELECT 1 FROM users WHERE phone = ?`, phone)) throw new ApiError(409, 'PHONE_TAKEN');
  const hash = await hashPassword(password);
  let id;
  try {
    id = run(`INSERT INTO users (name, phone, password_hash, last_login_at) VALUES (?, ?, ?, ?)`, name, phone, hash, nowIso()).lastInsertRowid;
  } catch (e) {
    if (isUniqueError(e)) throw new ApiError(409, 'PHONE_TAKEN');
    throw e;
  }
  createSession(req, res, { userId: Number(id) });
  return { status: 201, body: { user: freshUser(Number(id)) } };
});

route('POST', '/api/auth/login', async ({ req, res, body }) => {
  rateLimit(req, 'login', 20, 15 * 60 * 1000);
  if (!body.phone || !body.password) throw bad('MISSING_FIELDS');
  let phone;
  try { phone = normalizePhone(body.phone); } catch { phone = null; }
  const u = phone ? one(`SELECT * FROM users WHERE phone = ?`, phone) : null;
  const ok = await verifyPassword(String(body.password), u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) throw new ApiError(401, 'INVALID_CREDENTIALS');
  if (u.disabled) throw new ApiError(403, 'ACCOUNT_DISABLED');
  run(`UPDATE users SET last_login_at = ? WHERE id = ?`, nowIso(), u.id);
  createSession(req, res, { userId: u.id });
  return { user: publicUser(u) };
});

route('POST', '/api/auth/logout', ({ req, res }) => {
  destroySession(req, res, false);
  return { ok: true };
});

route('GET', '/api/me', ({ req }) => ({ user: publicUser(requireUser(req)) }));

route('PUT', '/api/me', async ({ req, body }) => {
  const u = requireUser(req);
  rateLimit(req, 'profile', 20, 15 * 60 * 1000);
  const name = cleanName(body.name);
  const phone = normalizePhone(body.phone);
  if (!body.currentPassword) throw bad('MISSING_FIELDS');
  if (!(await verifyPassword(String(body.currentPassword), u.password_hash))) throw new ApiError(403, 'WRONG_PASSWORD');

  let newHash = null;
  if (body.newPassword) newHash = await hashPassword(checkPassword(body.newPassword));

  if (phone !== u.phone && one(`SELECT 1 FROM users WHERE phone = ? AND id <> ?`, phone, u.id)) throw new ApiError(409, 'PHONE_TAKEN');
  try {
    tx(() => {
      run(`UPDATE users SET name = ?, phone = ?, updated_at = ? WHERE id = ?`, name, phone, nowIso(), u.id);
      if (newHash) {
        run(`UPDATE users SET password_hash = ? WHERE id = ?`, newHash, u.id);
        // sign out other devices when the password changes
        const current = parseCookies(req)[USER_COOKIE];
        run(`DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?`, u.id, tokenHash(current || ''));
      }
    });
  } catch (e) {
    if (isUniqueError(e)) throw new ApiError(409, 'PHONE_TAKEN');
    throw e;
  }
  return { user: freshUser(u.id) };
});

route('PUT', '/api/me/title', ({ req, body }) => {
  const u = requireUser(req);
  if (body.titleId === null || body.titleId === '') {
    run(`UPDATE users SET equipped_title = NULL, updated_at = ? WHERE id = ?`, nowIso(), u.id);
    return { user: freshUser(u.id) };
  }
  const t = one(`SELECT * FROM titles WHERE id = ? AND active = 1`, String(body.titleId || ''));
  if (!t) throw new ApiError(404, 'TITLE_NOT_FOUND');
  if (u.points < t.cost) throw new ApiError(403, 'NOT_ENOUGH_POINTS');
  run(`UPDATE users SET equipped_title = ?, updated_at = ? WHERE id = ?`, t.id, nowIso(), u.id);
  return { user: freshUser(u.id) };
});

route('POST', '/api/checkins', ({ req, body }) => {
  const u = requireUser(req);
  rateLimit(req, 'checkin', 60, 60 * 1000);
  const spot = one(`SELECT * FROM spots WHERE id = ? AND active = 1`, String(body.spotId || ''));
  if (!spot) throw new ApiError(404, 'SPOT_NOT_FOUND');
  try {
    tx(() => {
      run(`INSERT INTO checkins (user_id, spot_id, pts_awarded) VALUES (?, ?, ?)`, u.id, spot.id, spot.pts);
      addPoints(u.id, spot.pts, 'checkin:' + spot.id);
    });
  } catch (e) {
    if (isUniqueError(e)) throw new ApiError(409, 'ALREADY_CHECKED_IN');
    throw e;
  }
  return { status: 201, body: { user: freshUser(u.id), earned: spot.pts } };
});

const REVIEW_SELECT = `
  SELECT r.*, u.name AS author, u.phone AS phone, s.name AS spot_name, s.name_en AS spot_name_en
  FROM reviews r JOIN users u ON u.id = r.user_id JOIN spots s ON s.id = r.spot_id`;

route('GET', '/api/reviews', ({ url }) => {
  const limit = Math.min(Math.max(toInt(url.searchParams.get('limit'), 60), 1), 200);
  const spotId = url.searchParams.get('spotId');
  const rows = spotId
    ? all(`${REVIEW_SELECT} WHERE r.hidden = 0 AND u.disabled = 0 AND r.spot_id = ? ORDER BY r.created_at DESC LIMIT ?`, spotId, limit)
    : all(`${REVIEW_SELECT} WHERE r.hidden = 0 AND u.disabled = 0 ORDER BY r.created_at DESC LIMIT ?`, limit);
  return { reviews: rows.map(r => reviewOut(r)) };
});

route('POST', '/api/reviews', ({ req, body }) => {
  const u = requireUser(req);
  rateLimit(req, 'review', 10, 10 * 60 * 1000);
  const spot = one(`SELECT * FROM spots WHERE id = ? AND active = 1`, String(body.spotId || ''));
  if (!spot) throw new ApiError(404, 'SPOT_NOT_FOUND');
  const rating = int(body.rating, { min: 1, max: 5, code: 'INVALID_RATING' });
  if (typeof body.text !== 'string' || !body.text.trim()) throw bad('MISSING_FIELDS');
  const text = body.text.trim();
  if (text.length > 1000) throw bad('REVIEW_TOO_LONG');

  let id;
  try {
    id = tx(() => {
      const r = run(`INSERT INTO reviews (user_id, spot_id, rating, text, pts_awarded) VALUES (?, ?, ?, ?, ?)`,
        u.id, spot.id, rating, text, CONFIG.reviewPoints);
      addPoints(u.id, CONFIG.reviewPoints, 'review:' + spot.id);
      return Number(r.lastInsertRowid);
    });
  } catch (e) {
    if (isUniqueError(e)) throw new ApiError(409, 'ALREADY_REVIEWED');
    throw e;
  }
  const review = reviewOut(one(`${REVIEW_SELECT} WHERE r.id = ?`, id));
  return { status: 201, body: { review, user: freshUser(u.id), earned: CONFIG.reviewPoints } };
});

/* ============================ ADMIN API ============================ */

route('POST', '/api/admin/login', async ({ req, res, body }) => {
  rateLimit(req, 'admin-login', 8, 15 * 60 * 1000);
  if (!CONFIG.adminPassword) throw new ApiError(503, 'ADMIN_DISABLED');
  const userOk = safeEqualStr(String(body.username || ''), CONFIG.adminUsername);
  const passOk = safeEqualStr(String(body.password || ''), CONFIG.adminPassword);
  await new Promise(r => setTimeout(r, 300)); // slow down guessing
  if (!userOk || !passOk) throw new ApiError(401, 'INVALID_CREDENTIALS');
  createSession(req, res, { isAdmin: true });
  return { ok: true, username: CONFIG.adminUsername };
});

route('POST', '/api/admin/logout', ({ req, res }) => {
  destroySession(req, res, true);
  return { ok: true };
});

route('GET', '/api/admin/me', ({ req }) => {
  requireAdmin(req);
  return { ok: true, username: CONFIG.adminUsername };
});

route('GET', '/api/admin/stats', ({ req }) => {
  requireAdmin(req);
  const since = new Date(Date.now() - 7 * 86400_000).toISOString();
  const totals = one(`
    SELECT
      (SELECT COUNT(*) FROM users)                         AS users,
      (SELECT COUNT(*) FROM users WHERE created_at >= ?)   AS users7d,
      (SELECT COUNT(*) FROM users WHERE disabled = 1)      AS disabledUsers,
      (SELECT COUNT(*) FROM checkins)                      AS checkins,
      (SELECT COUNT(*) FROM checkins WHERE created_at >= ?) AS checkins7d,
      (SELECT COUNT(*) FROM reviews)                       AS reviews,
      (SELECT COUNT(*) FROM reviews WHERE hidden = 1)      AS hiddenReviews,
      (SELECT ROUND(AVG(rating), 2) FROM reviews WHERE hidden = 0) AS avgRating,
      (SELECT COALESCE(SUM(points), 0) FROM users)         AS totalPoints,
      (SELECT COUNT(*) FROM spots WHERE active = 1)        AS activeSpots`, since, since);
  const topSpots = all(`
    SELECT s.id, s.name, s.name_en AS nameEn, COUNT(c.id) AS checkins
    FROM spots s LEFT JOIN checkins c ON c.spot_id = s.id
    GROUP BY s.id ORDER BY checkins DESC, s.sort_order LIMIT 8`);
  const topUsers = all(`SELECT id, name, phone, points FROM users ORDER BY points DESC, id LIMIT 8`);
  const recentUsers = all(`SELECT id, name, phone, points, created_at AS createdAt FROM users ORDER BY created_at DESC LIMIT 8`);
  const daily = all(`
    SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM checkins
    WHERE created_at >= ? GROUP BY day ORDER BY day`, new Date(Date.now() - 14 * 86400_000).toISOString());
  return { totals, topSpots, topUsers, recentUsers, daily };
});

const USER_LIST_SELECT = `
  SELECT u.id, u.name, u.phone, u.points, u.equipped_title AS equippedTitle, u.disabled,
         u.created_at AS createdAt, u.last_login_at AS lastLoginAt,
         (SELECT COUNT(*) FROM checkins c WHERE c.user_id = u.id) AS checkins,
         (SELECT COUNT(*) FROM reviews r WHERE r.user_id = u.id)  AS reviews
  FROM users u`;

route('GET', '/api/admin/users', ({ req, url }) => {
  requireAdmin(req);
  const qStr = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const page = Math.max(toInt(url.searchParams.get('page'), 1), 1);
  const size = Math.min(Math.max(toInt(url.searchParams.get('size'), 25), 1), 100);
  const sortMap = { newest: 'u.created_at DESC', points: 'u.points DESC', name: 'u.name COLLATE NOCASE ASC' };
  const order = sortMap[url.searchParams.get('sort')] || sortMap.newest;
  const like = '%' + qStr.replace(/[%_\\]/g, m => '\\' + m) + '%';
  const where = qStr ? `WHERE (u.name LIKE ? ESCAPE '\\' OR u.phone LIKE ? ESCAPE '\\')` : '';
  const params = qStr ? [like, like] : [];
  const total = one(`SELECT COUNT(*) AS n FROM users u ${where}`, ...params).n;
  const users = all(`${USER_LIST_SELECT} ${where} ORDER BY ${order} LIMIT ? OFFSET ?`, ...params, size, (page - 1) * size)
    .map(u => ({ ...u, disabled: !!u.disabled }));
  return { users, total, page, size };
});

route('GET', '/api/admin/users.csv', ({ req }) => {
  requireAdmin(req);
  const rows = all(`${USER_LIST_SELECT} ORDER BY u.id`);
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // avoid spreadsheet formula injection
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const header = ['id', 'name', 'phone', 'points', 'checkins', 'reviews', 'equippedTitle', 'disabled', 'createdAt', 'lastLoginAt'];
  const csv = '﻿' + [header.join(',')].concat(rows.map(r => header.map(h => cell(r[h])).join(','))).join('\r\n');
  return { raw: csv, type: 'text/csv; charset=utf-8', headers: { 'Content-Disposition': `attachment; filename="samui-users-${nowIso().slice(0, 10)}.csv"` } };
});

route('GET', '/api/admin/users/:id', ({ req, params }) => {
  requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'USER_NOT_FOUND' });
  const u = one(`${USER_LIST_SELECT} WHERE u.id = ?`, id);
  if (!u) throw new ApiError(404, 'USER_NOT_FOUND');
  const checkins = all(`
    SELECT c.spot_id AS spotId, s.name AS spotName, c.pts_awarded AS pts, c.created_at AS createdAt
    FROM checkins c JOIN spots s ON s.id = c.spot_id WHERE c.user_id = ? ORDER BY c.created_at DESC`, id);
  const reviews = all(`${REVIEW_SELECT} WHERE r.user_id = ? ORDER BY r.created_at DESC`, id).map(r => reviewOut(r, true));
  const pointLogs = all(`SELECT delta, reason, created_at AS createdAt FROM point_logs WHERE user_id = ? ORDER BY id DESC LIMIT 50`, id);
  const sessions = one(`SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?`, id, nowIso()).n;
  return { user: { ...u, disabled: !!u.disabled, activeSessions: sessions }, checkins, reviews, pointLogs };
});

route('PATCH', '/api/admin/users/:id', async ({ req, params, body }) => {
  requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'USER_NOT_FOUND' });
  const u = one(`SELECT * FROM users WHERE id = ?`, id);
  if (!u) throw new ApiError(404, 'USER_NOT_FOUND');

  const name = body.name !== undefined ? cleanName(body.name) : u.name;
  const phone = body.phone !== undefined ? normalizePhone(body.phone) : u.phone;
  const points = body.points !== undefined ? int(body.points, { min: 0, max: 100_000_000, code: 'INVALID_POINTS' }) : u.points;
  const disabled = body.disabled !== undefined ? (body.disabled ? 1 : 0) : u.disabled;
  const newHash = body.newPassword ? await hashPassword(checkPassword(body.newPassword)) : null;
  const reason = body.reason ? str(body.reason, { max: 200 }) : '';

  if (phone !== u.phone && one(`SELECT 1 FROM users WHERE phone = ? AND id <> ?`, phone, id)) throw new ApiError(409, 'PHONE_TAKEN');
  try {
    tx(() => {
      run(`UPDATE users SET name = ?, phone = ?, disabled = ?, updated_at = ? WHERE id = ?`, name, phone, disabled, nowIso(), id);
      if (points !== u.points) {
        run(`UPDATE users SET points = ? WHERE id = ?`, points, id);
        run(`INSERT INTO point_logs (user_id, delta, reason) VALUES (?, ?, ?)`, id, points - u.points, 'admin' + (reason ? ': ' + reason : ''));
      }
      if (newHash) run(`UPDATE users SET password_hash = ? WHERE id = ?`, newHash, id);
      if (newHash || (disabled && !u.disabled)) run(`DELETE FROM sessions WHERE user_id = ?`, id); // force re-login
    });
  } catch (e) {
    if (isUniqueError(e)) throw new ApiError(409, 'PHONE_TAKEN');
    throw e;
  }
  return { ok: true };
});

route('DELETE', '/api/admin/users/:id', ({ req, params }) => {
  requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'USER_NOT_FOUND' });
  const r = run(`DELETE FROM users WHERE id = ?`, id);
  if (!r.changes) throw new ApiError(404, 'USER_NOT_FOUND');
  return { ok: true };
});

route('DELETE', '/api/admin/users/:id/checkins/:spotId', ({ req, params }) => {
  requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'USER_NOT_FOUND' });
  const spotId = decodeURIComponent(params.spotId);
  const c = one(`SELECT * FROM checkins WHERE user_id = ? AND spot_id = ?`, id, spotId);
  if (!c) throw new ApiError(404, 'CHECKIN_NOT_FOUND');
  tx(() => {
    run(`DELETE FROM checkins WHERE id = ?`, c.id);
    addPoints(id, -c.pts_awarded, 'revoke:checkin:' + spotId);
  });
  return { ok: true };
});

// ---- spots ----
const SPOT_ADMIN_SELECT = `
  SELECT s.*,
    (SELECT COUNT(*) FROM checkins c WHERE c.spot_id = s.id) AS checkins,
    (SELECT COUNT(*) FROM reviews r WHERE r.spot_id = s.id)  AS reviews,
    (SELECT ROUND(AVG(rating), 1) FROM reviews r WHERE r.spot_id = s.id AND r.hidden = 0) AS avg_rating
  FROM spots s`;

route('GET', '/api/admin/spots', ({ req }) => {
  requireAdmin(req);
  return { spots: all(`${SPOT_ADMIN_SELECT} ORDER BY s.active DESC, s.sort_order, s.created_at`).map(s => spotOut(s, true)) };
});

function readSpot(body, existing) {
  const pick = (k, fallback) => (body[k] !== undefined ? body[k] : fallback);
  const latRaw = pick('lat', existing?.lat);
  const lngRaw = pick('lng', existing?.lng);
  const num = (v, lo, hi) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi) throw bad('INVALID_COORDS');
    return n;
  };
  const cat = String(pick('cat', existing?.cat) || '');
  if (!['temple', 'nature', 'club'].includes(cat)) throw bad('INVALID_CATEGORY');
  const icon = str(pick('icon', existing?.icon ?? 'place'), { max: 40 }) || 'place';
  if (!/^[a-z0-9_]+$/.test(icon)) throw bad('INVALID_ICON');
  return {
    name: str(pick('name', existing?.name), { min: 1, max: 120 }),
    name_en: str(pick('nameEn', existing?.name_en), { min: 1, max: 120 }),
    short: str(pick('short', existing?.short), { min: 1, max: 60 }),
    short_en: str(pick('shortEn', existing?.short_en), { min: 1, max: 60 }),
    cat,
    pts: int(pick('pts', existing?.pts), { min: 0, max: 100000, code: 'INVALID_POINTS' }),
    img: safeHttpUrl(pick('img', existing?.img ?? '')),
    icon,
    desc: str(pick('desc', existing?.desc ?? ''), { max: 500 }),
    desc_en: str(pick('descEn', existing?.desc_en ?? ''), { max: 500 }),
    intro: str(pick('intro', existing?.intro ?? ''), { max: 1000 }),
    intro_en: str(pick('introEn', existing?.intro_en ?? ''), { max: 1000 }),
    coords: str(pick('coords', existing?.coords ?? ''), { max: 120 }),
    map_url: safeHttpUrl(pick('mapUrl', existing?.map_url ?? '')),
    lat: num(latRaw, -90, 90),
    lng: num(lngRaw, -180, 180),
    sort_order: int(pick('sortOrder', existing?.sort_order ?? 0), { min: -100000, max: 100000 }),
    active: pick('active', existing ? !!existing.active : true) ? 1 : 0,
  };
}

route('POST', '/api/admin/spots', ({ req, body }) => {
  requireAdmin(req);
  const id = str(body.id, { min: 2, max: 50 }).toLowerCase();
  if (!SLUG_RE.test(id)) throw bad('INVALID_ID');
  if (one(`SELECT 1 FROM spots WHERE id = ?`, id)) throw new ApiError(409, 'ID_TAKEN');
  const s = readSpot(body, null);
  if (body.sortOrder === undefined) s.sort_order = (one(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM spots`).n);
  run(`INSERT INTO spots (id, name, name_en, short, short_en, cat, pts, img, icon, "desc", desc_en, intro, intro_en, coords, map_url, lat, lng, sort_order, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, s.name, s.name_en, s.short, s.short_en, s.cat, s.pts, s.img, s.icon, s.desc, s.desc_en, s.intro, s.intro_en, s.coords, s.map_url, s.lat, s.lng, s.sort_order, s.active);
  return { status: 201, body: { spot: spotOut(one(`${SPOT_ADMIN_SELECT} WHERE s.id = ?`, id), true) } };
});

route('PUT', '/api/admin/spots/:id', ({ req, params, body }) => {
  requireAdmin(req);
  const id = decodeURIComponent(params.id);
  const existing = one(`SELECT * FROM spots WHERE id = ?`, id);
  if (!existing) throw new ApiError(404, 'SPOT_NOT_FOUND');
  const s = readSpot(body, existing);
  run(`UPDATE spots SET name = ?, name_en = ?, short = ?, short_en = ?, cat = ?, pts = ?, img = ?, icon = ?, "desc" = ?, desc_en = ?,
       intro = ?, intro_en = ?, coords = ?, map_url = ?, lat = ?, lng = ?, sort_order = ?, active = ?, updated_at = ? WHERE id = ?`,
    s.name, s.name_en, s.short, s.short_en, s.cat, s.pts, s.img, s.icon, s.desc, s.desc_en, s.intro, s.intro_en, s.coords, s.map_url,
    s.lat, s.lng, s.sort_order, s.active, nowIso(), id);
  return { spot: spotOut(one(`${SPOT_ADMIN_SELECT} WHERE s.id = ?`, id), true) };
});

// ---- titles ----
route('GET', '/api/admin/titles', ({ req }) => {
  requireAdmin(req);
  return {
    titles: all(`SELECT t.*, (SELECT COUNT(*) FROM users u WHERE u.equipped_title = t.id) AS equipped_by
                 FROM titles t ORDER BY t.active DESC, t.cost, t.sort_order`).map(t => titleOut(t, true)),
  };
});

function readTitle(body, existing) {
  const pick = (k, f) => (body[k] !== undefined ? body[k] : f);
  return {
    cost: int(pick('cost', existing?.cost), { min: 0, max: 10_000_000, code: 'INVALID_POINTS' }),
    th: str(pick('th', existing?.th), { min: 1, max: 80 }),
    en: str(pick('en', existing?.en), { min: 1, max: 80 }),
    sort_order: int(pick('sortOrder', existing?.sort_order ?? 0), { min: -100000, max: 100000 }),
    active: pick('active', existing ? !!existing.active : true) ? 1 : 0,
  };
}

route('POST', '/api/admin/titles', ({ req, body }) => {
  requireAdmin(req);
  const id = str(body.id, { min: 1, max: 50 }).toLowerCase();
  if (!/^[a-z0-9_]{1,50}$/.test(id)) throw bad('INVALID_ID');
  if (one(`SELECT 1 FROM titles WHERE id = ?`, id)) throw new ApiError(409, 'ID_TAKEN');
  const t = readTitle(body, null);
  run(`INSERT INTO titles (id, cost, th, en, sort_order, active) VALUES (?, ?, ?, ?, ?, ?)`, id, t.cost, t.th, t.en, t.sort_order, t.active);
  return { status: 201, body: { title: titleOut(one(`SELECT * FROM titles WHERE id = ?`, id), true) } };
});

route('PUT', '/api/admin/titles/:id', ({ req, params, body }) => {
  requireAdmin(req);
  const id = decodeURIComponent(params.id);
  const existing = one(`SELECT * FROM titles WHERE id = ?`, id);
  if (!existing) throw new ApiError(404, 'TITLE_NOT_FOUND');
  const t = readTitle(body, existing);
  tx(() => {
    run(`UPDATE titles SET cost = ?, th = ?, en = ?, sort_order = ?, active = ?, updated_at = ? WHERE id = ?`,
      t.cost, t.th, t.en, t.sort_order, t.active, nowIso(), id);
    if (!t.active) run(`UPDATE users SET equipped_title = NULL WHERE equipped_title = ?`, id);
  });
  return { title: titleOut(one(`SELECT * FROM titles WHERE id = ?`, id), true) };
});

// ---- reviews ----
route('GET', '/api/admin/reviews', ({ req, url }) => {
  requireAdmin(req);
  const qStr = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const filter = url.searchParams.get('filter'); // all | visible | hidden
  const page = Math.max(toInt(url.searchParams.get('page'), 1), 1);
  const size = Math.min(Math.max(toInt(url.searchParams.get('size'), 25), 1), 100);
  const conds = [];
  const params = [];
  if (qStr) {
    const like = '%' + qStr.replace(/[%_\\]/g, m => '\\' + m) + '%';
    conds.push(`(r.text LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\' OR s.name_en LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like);
  }
  if (filter === 'hidden') conds.push('r.hidden = 1');
  if (filter === 'visible') conds.push('r.hidden = 0');
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  const total = one(`SELECT COUNT(*) AS n FROM reviews r JOIN users u ON u.id = r.user_id JOIN spots s ON s.id = r.spot_id ${where}`, ...params).n;
  const reviews = all(`${REVIEW_SELECT} ${where} ORDER BY r.created_at DESC LIMIT ? OFFSET ?`, ...params, size, (page - 1) * size)
    .map(r => reviewOut(r, true));
  return { reviews, total, page, size };
});

route('PATCH', '/api/admin/reviews/:id', ({ req, params, body }) => {
  requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'REVIEW_NOT_FOUND' });
  const r = run(`UPDATE reviews SET hidden = ? WHERE id = ?`, body.hidden ? 1 : 0, id);
  if (!r.changes) throw new ApiError(404, 'REVIEW_NOT_FOUND');
  return { ok: true };
});

route('DELETE', '/api/admin/reviews/:id', ({ req, params, url }) => {
  requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'REVIEW_NOT_FOUND' });
  const rv = one(`SELECT * FROM reviews WHERE id = ?`, id);
  if (!rv) throw new ApiError(404, 'REVIEW_NOT_FOUND');
  const refund = url.searchParams.get('deductPoints') !== '0';
  tx(() => {
    run(`DELETE FROM reviews WHERE id = ?`, id);
    if (refund) addPoints(rv.user_id, -rv.pts_awarded, 'revoke:review:' + rv.spot_id);
  });
  return { ok: true };
});

/* ---------------------------------------------------------------------
   HTTP server
   --------------------------------------------------------------------- */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self)',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
// Tailwind's CDN build compiles styles in the browser, so inline scripts/styles must be allowed.
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' https: data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(payload),
    ...extra,
  });
  res.end(payload);
}

const PAGES = { '/': 'index.html', '/index.html': 'index.html', '/admin': 'admin.html', '/admin/': 'admin.html', '/admin.html': 'admin.html' };

function servePage(req, res, file) {
  fs.readFile(path.join(ROOT, file), (err, buf) => {
    if (err) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
    const extra = {
      'Content-Security-Policy': PAGE_CSP,
      'Cache-Control': 'no-cache',
    };
    if (file === 'admin.html') extra['X-Robots-Tag'] = 'noindex, nofollow';
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...SECURITY_HEADERS, ...extra, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length });
      return res.end();
    }
    send(res, 200, buf, 'text/html; charset=utf-8', extra);
  });
}

const MAX_BODY = 64 * 1024;
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new ApiError(413, 'PAYLOAD_TOO_LARGE')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
      } catch { reject(bad('INVALID_JSON')); }
    });
    req.on('error', reject);
  });
}

// Blocks cross-site form posts: state-changing calls must be same-origin JSON.
function checkCsrf(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return;
  const ct = String(req.headers['content-type'] || '');
  const hasBody = Number(req.headers['content-length'] || 0) > 0 || req.headers['transfer-encoding'];
  if (hasBody && !ct.startsWith('application/json')) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE');
  const origin = req.headers.origin;
  if (!origin) return;
  let originHost;
  try { originHost = new URL(origin).host; } catch { throw new ApiError(403, 'BAD_ORIGIN'); }
  const host = (CONFIG.trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
  if (originHost === host) return;
  if (CONFIG.allowedOrigins.includes(origin)) return;
  throw new ApiError(403, 'BAD_ORIGIN');
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, { error: 'BAD_REQUEST' }); }
  const pathname = url.pathname;

  res.on('finish', () => {
    if (pathname.startsWith('/api/') && !IS_PROD) {
      console.log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`);
    }
  });

  // Pages
  if ((req.method === 'GET' || req.method === 'HEAD') && PAGES[pathname]) return servePage(req, res, PAGES[pathname]);
  if (pathname === '/healthz') return send(res, 200, { ok: true });
  if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }

  if (!pathname.startsWith('/api/')) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');

  try {
    rateLimit(req, 'api', 300, 60 * 1000);
    checkCsrf(req);

    let match = null;
    let methodMismatch = false;
    for (const r of routes) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      if (r.method !== req.method) { methodMismatch = true; continue; }
      const params = {};
      r.keys.forEach((k, i) => { params[k] = m[i + 1]; });
      match = { r, params };
      break;
    }
    if (!match) throw new ApiError(methodMismatch ? 405 : 404, methodMismatch ? 'METHOD_NOT_ALLOWED' : 'NOT_FOUND');

    const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readJson(req) : {};
    const out = await match.r.handler({ req, res, url, params: match.params, body });

    const noStore = { 'Cache-Control': 'no-store' };
    if (out && out.raw !== undefined) return send(res, 200, out.raw, out.type, { ...noStore, ...(out.headers || {}) });
    if (out && out.status && out.body) return send(res, out.status, out.body, undefined, noStore);
    return send(res, 200, out ?? { ok: true }, undefined, noStore);
  } catch (e) {
    if (e instanceof ApiError) return send(res, e.status, { error: e.code }, undefined, { 'Cache-Control': 'no-store' });
    console.error(`[error] ${req.method} ${pathname}:`, e);
    return send(res, 500, { error: 'SERVER_ERROR' });
  }
});

server.headersTimeout = 20_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;

server.listen(CONFIG.port, CONFIG.host, () => {
  const counts = one(`SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM spots) AS spots`);
  console.log(`Samui Luxe running on http://${CONFIG.host === '0.0.0.0' ? 'localhost' : CONFIG.host}:${CONFIG.port}`);
  console.log(`  member site : /        admin panel : /admin`);
  console.log(`  database    : ${CONFIG.dbPath} (${counts.users} users, ${counts.spots} spots)`);
  console.log(`  mode        : ${IS_PROD ? 'production' : 'development'}${CONFIG.cookieSecure ? ' (secure cookies)' : ''}`);
});

function shutdown(sig) {
  console.log(`\n${sig} received, shutting down...`);
  server.close(() => {
    try { db.close(); } catch {}
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
