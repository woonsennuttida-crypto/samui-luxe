/* =====================================================================
   Samui Luxe — backend (server.js)

   Zero dependencies: only Node.js built-ins. No package.json needed.

   Database:
     • On Vercel (or anywhere TURSO_DATABASE_URL is set) → Turso cloud
       database over HTTPS (Vercel cannot keep a database file on disk).
     • Otherwise → local SQLite file (needs Node.js 22.13+ for node:sqlite).

   Run locally:  node server.js
   On Vercel:    deploy as-is; Vercel detects server.js automatically.
   Files: server.js, index.html, admin.html, schema.sql, .env
   ===================================================================== */
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/* ---------------------------------------------------------------------
   Config (.env locally, Environment Variables on Vercel)
   --------------------------------------------------------------------- */
const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) {
  try { process.loadEnvFile(ENV_FILE); } catch (e) { console.error('[config] Could not read .env:', e.message); }
}

const env = process.env;
const ON_VERCEL = !!env.VERCEL;
const IS_PROD = env.NODE_ENV === 'production' || ON_VERCEL;
const toInt = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);
const toBool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

const CONFIG = {
  port: toInt(env.PORT, 3000),
  host: env.HOST || '0.0.0.0',
  tursoUrl: (env.TURSO_DATABASE_URL || env.LIBSQL_URL || '').trim(),
  tursoToken: (env.TURSO_AUTH_TOKEN || env.LIBSQL_AUTH_TOKEN || '').trim(),
  dbPath: path.resolve(__dirname, env.DB_PATH || './data/samui.db'),
  sessionSecret: env.SESSION_SECRET || '',
  sessionDays: toInt(env.SESSION_DAYS, 30),
  adminSessionHours: toInt(env.ADMIN_SESSION_HOURS, 12),
  adminUsername: env.ADMIN_USERNAME || 'admin',
  adminPassword: env.ADMIN_PASSWORD || '',
  cookieSecure: toBool(env.COOKIE_SECURE, IS_PROD),
  trustProxy: toBool(env.TRUST_PROXY, ON_VERCEL),
  reviewPoints: toInt(env.REVIEW_POINTS, 30),
  allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
};

// Problems that stop the API from working. Names only, never values.
const CONFIG_PROBLEMS = [];
let ADMIN_ENABLED = true;

if (CONFIG.sessionSecret.length < 32) {
  if (IS_PROD) CONFIG_PROBLEMS.push('SESSION_SECRET is missing or shorter than 32 characters');
  else console.warn('[config] SESSION_SECRET not set — using a temporary one (logins reset on restart).');
  CONFIG.sessionSecret = CONFIG.sessionSecret || crypto.randomBytes(32).toString('hex');
}
if (ON_VERCEL && !CONFIG.tursoUrl) {
  CONFIG_PROBLEMS.push('TURSO_DATABASE_URL is missing (Vercel cannot store a SQLite file — connect a Turso database)');
}
if (CONFIG.tursoUrl && !CONFIG.tursoToken && !/^(https?|libsql):\/\/(localhost|127\.0\.0\.1)/.test(CONFIG.tursoUrl)) {
  CONFIG_PROBLEMS.push('TURSO_AUTH_TOKEN is missing');
}
if (!CONFIG.adminPassword) {
  ADMIN_ENABLED = false;
  console.warn('[config] ADMIN_PASSWORD not set — admin login is disabled.');
} else if (IS_PROD && (CONFIG.adminPassword.length < 12 || /change.?me/i.test(CONFIG.adminPassword))) {
  ADMIN_ENABLED = false;
  console.error('[config] ADMIN_PASSWORD is too weak for production (min 12 chars) — admin login is disabled.');
}
for (const p of CONFIG_PROBLEMS) console.error('[config] ' + p);

/* ---------------------------------------------------------------------
   Database layer — same async API for Turso and local SQLite:
     db.all(sql, ...params)  → rows[]
     db.one(sql, ...params)  → row | undefined
     db.run(sql, ...params)  → { changes, lastInsertRowid }
     db.tx(async t => {...}) → runs t.all/one/run inside one transaction
   --------------------------------------------------------------------- */
class DbError extends Error {}

function splitSql(text) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      cur += c;
      if (c === quote) { if (text[i + 1] === quote) { cur += text[++i]; } else quote = null; }
      continue;
    }
    if (c === '-' && text[i + 1] === '-') { while (i < text.length && text[i] !== '\n') i++; cur += '\n'; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if (c === ';') { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function createTursoDb(rawUrl, token) {
  let base = rawUrl.replace(/^(libsql|turso|wss?):\/\//, 'https://').replace(/\/+$/, '');
  if (/^https:\/\/(localhost|127\.0\.0\.1)/.test(base)) base = base.replace(/^https:/, 'http:');

  const toArg = (v) => {
    if (v === null || v === undefined) return { type: 'null' };
    if (typeof v === 'boolean') return { type: 'integer', value: v ? '1' : '0' };
    if (typeof v === 'bigint') return { type: 'integer', value: v.toString() };
    if (typeof v === 'number') return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
    return { type: 'text', value: String(v) };
  };
  const fromVal = (v) => {
    if (!v || v.type === 'null') return null;
    if (v.type === 'integer' || v.type === 'float') return Number(v.value);
    if (v.type === 'blob') return Buffer.from(v.base64 || '', 'base64');
    return v.value ?? null;
  };
  const stmt = (sql, params) => ({ type: 'execute', stmt: { sql, args: params.map(toArg) } });

  async function pipeline(requests, baton, url) {
    let res;
    try {
      res = await fetch(url + '/v2/pipeline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify({ baton: baton || null, requests }),
      });
    } catch (e) { throw new DbError('Cannot reach Turso: ' + e.message); }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new DbError(`Turso HTTP ${res.status}: ${t.slice(0, 300)}`);
    }
    return res.json();
  }
  function unwrap(r) {
    if (!r) throw new DbError('Turso returned no result');
    if (r.type === 'error') throw new DbError(r.error?.message || JSON.stringify(r.error));
    const result = r.response && r.response.result;
    if (!result) return { rows: [], changes: 0, lastInsertRowid: null };
    const cols = (result.cols || []).map(c => c.name);
    const rows = (result.rows || []).map(row => {
      const o = {};
      cols.forEach((c, i) => { o[c] = fromVal(row[i]); });
      return o;
    });
    return {
      rows,
      changes: Number(result.affected_row_count || 0),
      lastInsertRowid: result.last_insert_rowid == null ? null : Number(result.last_insert_rowid),
    };
  }
  async function single(sql, params) {
    const out = await pipeline([stmt(sql, params), { type: 'close' }], null, base);
    return unwrap(out.results[0]);
  }

  return {
    kind: 'turso',
    all: async (sql, ...p) => (await single(sql, p)).rows,
    one: async (sql, ...p) => (await single(sql, p)).rows[0],
    run: async (sql, ...p) => { const r = await single(sql, p); return { changes: r.changes, lastInsertRowid: r.lastInsertRowid }; },

    async runScript(text) {
      const statements = splitSql(text).filter(s => !/^PRAGMA\b/i.test(s));
      const out = await pipeline([...statements.map(s => stmt(s, [])), { type: 'close' }], null, base);
      statements.forEach((s, i) => {
        try { unwrap(out.results[i]); } catch (e) { throw new DbError(`schema.sql statement ${i + 1} failed: ${e.message}`); }
      });
    },

    // Interactive transaction over one Turso stream (baton). Each statement is
    // checked before the next one is sent, so a failure always rolls back.
    async tx(fn) {
      let baton = null;
      let url = base;
      let open = false;
      const send = async (requests) => {
        const out = await pipeline(requests, baton, url);
        baton = out.baton;
        if (out.base_url) url = new URL(out.base_url, base).href.replace(/\/+$/, '');
        return out.results;
      };
      const t = {
        all: async (sql, ...p) => unwrap((await send([stmt(sql, p)]))[0]).rows,
        one: async (sql, ...p) => unwrap((await send([stmt(sql, p)]))[0]).rows[0],
        run: async (sql, ...p) => { const r = unwrap((await send([stmt(sql, p)]))[0]); return { changes: r.changes, lastInsertRowid: r.lastInsertRowid }; },
      };
      unwrap((await send([stmt('BEGIN IMMEDIATE', [])]))[0]);
      open = true;
      try {
        const result = await fn(t);
        open = false;
        const res = await send([stmt('COMMIT', []), { type: 'close' }]);
        unwrap(res[0]);
        return result;
      } catch (e) {
        if (open) { try { await send([stmt('ROLLBACK', []), { type: 'close' }]); } catch {} }
        throw e;
      }
    },
  };
}

function createLocalDb(file) {
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch {
    throw new DbError(`Local database needs Node.js 22.13+ (found ${process.version}). Or set TURSO_DATABASE_URL.`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const cache = new Map();
  const prep = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
  const clean = (p) => p.map(v => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
  const api = {
    all: async (sql, ...p) => prep(sql).all(...clean(p)),
    one: async (sql, ...p) => prep(sql).get(...clean(p)),
    run: async (sql, ...p) => { const r = prep(sql).run(...clean(p)); return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) }; },
  };
  let lock = Promise.resolve();
  return {
    kind: 'sqlite',
    ...api,
    async runScript(text) { db.exec(text); },
    tx(fn) {
      const job = lock.then(async () => {
        db.exec('BEGIN IMMEDIATE');
        try { const r = await fn(api); db.exec('COMMIT'); return r; }
        catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
      });
      lock = job.catch(() => {});
      return job;
    },
    close() { try { db.close(); } catch {} },
  };
}

let db = null;
let readyPromise = null;

function ready() {
  if (!readyPromise) {
    readyPromise = (async () => {
      db = CONFIG.tursoUrl ? createTursoDb(CONFIG.tursoUrl, CONFIG.tursoToken) : createLocalDb(CONFIG.dbPath);
      // literal path so Vercel bundles schema.sql with the function
      const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
      await db.runScript(schema);
      console.log(`[db] ready (${db.kind === 'turso' ? 'Turso' : 'SQLite ' + CONFIG.dbPath})`);
      return db;
    })().catch((e) => { readyPromise = null; throw e; }); // retry on next request
  }
  return readyPromise;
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
const IMG_PATH_RE = /^\/api\/img\/[a-f0-9]{24}$/;
function safeHttpUrl(v) {
  const s = str(v, { max: 2000 });
  if (!s) return '';
  if (IMG_PATH_RE.test(s)) return s; // an image uploaded through the admin panel
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw 0;
    return u.href;
  } catch { throw bad('INVALID_URL'); }
}
const SLUG_RE = /^[a-z0-9_]{2,50}$/;
const isUniqueError = (e) => /UNIQUE constraint failed/i.test(String(e && e.message));

/* ---------------------------------------------------------------------
   Passwords (scrypt) & tokens
   --------------------------------------------------------------------- */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function scryptAsync(password, salt, o) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, o.keylen, { N: o.N, r: o.r, p: o.p, maxmem: 64 * 1024 * 1024 },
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
// Used when the phone is unknown, so a failed login takes the same time either way.
const DUMMY_HASH_P = hashPassword(crypto.randomBytes(16).toString('hex'));

const tokenHash = (token) => crypto.createHmac('sha256', CONFIG.sessionSecret).update(String(token)).digest('hex');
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

async function createSession(req, res, { userId = null, isAdmin = false }) {
  const token = crypto.randomBytes(32).toString('base64url');
  const ttlSec = isAdmin ? CONFIG.adminSessionHours * 3600 : CONFIG.sessionDays * 86400;
  const expires = new Date(Date.now() + ttlSec * 1000).toISOString();
  await db.run(`DELETE FROM sessions WHERE expires_at < ?`, nowIso()); // housekeeping
  await db.run(`INSERT INTO sessions (token_hash, user_id, is_admin, ip, user_agent, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
    tokenHash(token), userId, isAdmin ? 1 : 0, clientIp(req), String(req.headers['user-agent'] || '').slice(0, 300), expires);
  addCookie(res, cookieHeader(isAdmin ? ADMIN_COOKIE : USER_COOKIE, token, ttlSec));
}
async function destroySession(req, res, isAdmin) {
  const name = isAdmin ? ADMIN_COOKIE : USER_COOKIE;
  const token = parseCookies(req)[name];
  if (token) await db.run(`DELETE FROM sessions WHERE token_hash = ?`, tokenHash(token));
  addCookie(res, cookieHeader(name, '', 0));
}

// One query: session → user + their check-ins and reviewed spots.
const USER_FULL_COLS = `
  u.*,
  (SELECT json_group_array(spot_id) FROM (SELECT spot_id FROM checkins WHERE user_id = u.id ORDER BY created_at)) AS checked_json,
  (SELECT json_group_array(spot_id) FROM (SELECT spot_id FROM reviews WHERE user_id = u.id)) AS reviewed_json`;

async function requireUser(req) {
  const token = parseCookies(req)[USER_COOKIE];
  if (!token || token.length > 200) throw new ApiError(401, 'UNAUTHORIZED');
  const u = await db.one(`
    SELECT ${USER_FULL_COLS} FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.is_admin = 0 AND s.expires_at > ?`, tokenHash(token), nowIso());
  if (!u) throw new ApiError(401, 'UNAUTHORIZED');
  if (u.disabled) throw new ApiError(403, 'ACCOUNT_DISABLED');
  return u;
}
async function requireAdmin(req) {
  const token = parseCookies(req)[ADMIN_COOKIE];
  if (!token || token.length > 200) throw new ApiError(401, 'UNAUTHORIZED');
  const s = await db.one(`SELECT token_hash FROM sessions WHERE token_hash = ? AND is_admin = 1 AND expires_at > ?`, tokenHash(token), nowIso());
  if (!s) throw new ApiError(401, 'UNAUTHORIZED');
  return s;
}

/* ---------------------------------------------------------------------
   Rate limiting (in memory, per IP — per instance on Vercel)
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
const parseArr = (s) => { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };

function publicUser(u) {
  return {
    id: u.id,
    name: u.name,
    phone: u.phone,
    points: u.points,
    checkedIn: parseArr(u.checked_json),
    reviewedSpots: parseArr(u.reviewed_json),
    equippedTitle: u.equipped_title || null,
    createdAt: u.created_at,
  };
}
async function freshUser(id) {
  return publicUser(await db.one(`SELECT ${USER_FULL_COLS} FROM users u WHERE u.id = ?`, id));
}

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

async function addPoints(t, userId, delta, reason) {
  if (!delta) return;
  await t.run(`UPDATE users SET points = MAX(0, points + ?), updated_at = ? WHERE id = ?`, delta, nowIso(), userId);
  await t.run(`INSERT INTO point_logs (user_id, delta, reason) VALUES (?, ?, ?)`, userId, delta, reason);
}

/* ---------------------------------------------------------------------
   Router
   --------------------------------------------------------------------- */
const routes = [];
function route(method, pattern, handler, opts = {}) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/\./g, '\\.').replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  routes.push({ method, re, keys, handler, bodyLimit: opts.bodyLimit });
}

/* ======================= PUBLIC / MEMBER API ======================= */

route('GET', '/api/spots', async () => ({
  spots: (await db.all(`SELECT * FROM spots WHERE active = 1 ORDER BY sort_order, created_at`)).map(s => spotOut(s)),
}));

/* ---------------- images ---------------- */

// Slots for site-wide pictures. Add a name here to give the admin another one.
const SITE_IMAGE_SLOTS = ['gate_bg', 'hero'];

const IMG_MAX_BYTES = 900 * 1024; // after the browser has resized it (typically 150–500 KB)

function sniffImage(buf) {
  if (buf.length > 12 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length > 12 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'image/png';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const UNREFERENCED = `
  NOT EXISTS (SELECT 1 FROM spots WHERE img = '/api/img/' || images.id)
  AND NOT EXISTS (SELECT 1 FROM site_images WHERE image_id = images.id)`;

// Delete one image if nothing uses it any more.
async function dropImageIfUnused(url) {
  if (!url || !IMG_PATH_RE.test(url)) return;
  await db.run(`DELETE FROM images WHERE id = ? AND ${UNREFERENCED}`, url.slice('/api/img/'.length));
}

route('GET', '/api/img/:id', async ({ params }) => {
  if (!/^[a-f0-9]{24}$/.test(params.id)) throw new ApiError(404, 'NOT_FOUND');
  const img = await db.one(`SELECT mime, data FROM images WHERE id = ?`, params.id);
  if (!img) throw new ApiError(404, 'NOT_FOUND');
  return {
    raw: Buffer.from(img.data, 'base64'),
    type: img.mime,
    // The id changes whenever the picture changes, so it can be cached for a year.
    headers: {
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  };
});

route('GET', '/api/site', async () => {
  const rows = await db.all(`SELECT key, image_id FROM site_images`);
  const images = {};
  for (const slot of SITE_IMAGE_SLOTS) images[slot] = null;
  for (const r of rows) if (r.key in images) images[r.key] = '/api/img/' + r.image_id;
  return { images };
});

route('GET', '/api/titles', async () => ({
  titles: (await db.all(`SELECT * FROM titles WHERE active = 1 ORDER BY cost, sort_order`)).map(t => titleOut(t)),
}));

route('POST', '/api/auth/register', async ({ req, res, body }) => {
  rateLimit(req, 'register', 10, 60 * 60 * 1000);
  const name = cleanName(body.name);
  const phone = normalizePhone(body.phone);
  const password = checkPassword(body.password);
  if (await db.one(`SELECT 1 AS x FROM users WHERE phone = ?`, phone)) throw new ApiError(409, 'PHONE_TAKEN');
  const hash = await hashPassword(password);
  let id;
  try {
    id = (await db.run(`INSERT INTO users (name, phone, password_hash, last_login_at) VALUES (?, ?, ?, ?)`, name, phone, hash, nowIso())).lastInsertRowid;
  } catch (e) {
    if (isUniqueError(e)) throw new ApiError(409, 'PHONE_TAKEN');
    throw e;
  }
  await createSession(req, res, { userId: id });
  return { status: 201, body: { user: await freshUser(id) } };
});

route('POST', '/api/auth/login', async ({ req, res, body }) => {
  rateLimit(req, 'login', 20, 15 * 60 * 1000);
  if (!body.phone || !body.password) throw bad('MISSING_FIELDS');
  let phone = null;
  try { phone = normalizePhone(body.phone); } catch {}
  const u = phone ? await db.one(`SELECT id, password_hash, disabled FROM users WHERE phone = ?`, phone) : null;
  const ok = await verifyPassword(String(body.password), u ? u.password_hash : await DUMMY_HASH_P);
  if (!u || !ok) throw new ApiError(401, 'INVALID_CREDENTIALS');
  if (u.disabled) throw new ApiError(403, 'ACCOUNT_DISABLED');
  await db.run(`UPDATE users SET last_login_at = ? WHERE id = ?`, nowIso(), u.id);
  await createSession(req, res, { userId: u.id });
  return { user: await freshUser(u.id) };
});

route('POST', '/api/auth/logout', async ({ req, res }) => {
  await destroySession(req, res, false);
  return { ok: true };
});

route('GET', '/api/me', async ({ req }) => ({ user: publicUser(await requireUser(req)) }));

route('PUT', '/api/me', async ({ req, body }) => {
  const u = await requireUser(req);
  rateLimit(req, 'profile', 20, 15 * 60 * 1000);
  const name = cleanName(body.name);
  const phone = normalizePhone(body.phone);
  if (!body.currentPassword) throw bad('MISSING_FIELDS');
  if (!(await verifyPassword(String(body.currentPassword), u.password_hash))) throw new ApiError(403, 'WRONG_PASSWORD');
  const newHash = body.newPassword ? await hashPassword(checkPassword(body.newPassword)) : null;

  if (phone !== u.phone && await db.one(`SELECT 1 AS x FROM users WHERE phone = ? AND id <> ?`, phone, u.id)) throw new ApiError(409, 'PHONE_TAKEN');
  const currentHash = tokenHash(parseCookies(req)[USER_COOKIE] || '');
  try {
    await db.tx(async (t) => {
      await t.run(`UPDATE users SET name = ?, phone = ?, updated_at = ? WHERE id = ?`, name, phone, nowIso(), u.id);
      if (newHash) {
        await t.run(`UPDATE users SET password_hash = ? WHERE id = ?`, newHash, u.id);
        await t.run(`DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?`, u.id, currentHash); // sign out other devices
      }
    });
  } catch (e) {
    if (isUniqueError(e)) throw new ApiError(409, 'PHONE_TAKEN');
    throw e;
  }
  return { user: await freshUser(u.id) };
});

route('PUT', '/api/me/title', async ({ req, body }) => {
  const u = await requireUser(req);
  if (body.titleId === null || body.titleId === '') {
    await db.run(`UPDATE users SET equipped_title = NULL, updated_at = ? WHERE id = ?`, nowIso(), u.id);
    return { user: await freshUser(u.id) };
  }
  const t = await db.one(`SELECT * FROM titles WHERE id = ? AND active = 1`, String(body.titleId || ''));
  if (!t) throw new ApiError(404, 'TITLE_NOT_FOUND');
  if (u.points < t.cost) throw new ApiError(403, 'NOT_ENOUGH_POINTS');
  await db.run(`UPDATE users SET equipped_title = ?, updated_at = ? WHERE id = ?`, t.id, nowIso(), u.id);
  return { user: await freshUser(u.id) };
});

route('POST', '/api/checkins', async ({ req, body }) => {
  const u = await requireUser(req);
  rateLimit(req, 'checkin', 60, 60 * 1000);
  const spot = await db.one(`SELECT id, pts FROM spots WHERE id = ? AND active = 1`, String(body.spotId || ''));
  if (!spot) throw new ApiError(404, 'SPOT_NOT_FOUND');
  let dup = false;
  try {
    dup = await db.tx(async (t) => {
      if (await t.one(`SELECT 1 AS x FROM checkins WHERE user_id = ? AND spot_id = ?`, u.id, spot.id)) return true;
      await t.run(`INSERT INTO checkins (user_id, spot_id, pts_awarded) VALUES (?, ?, ?)`, u.id, spot.id, spot.pts);
      await addPoints(t, u.id, spot.pts, 'checkin:' + spot.id);
      return false;
    });
  } catch (e) {
    if (isUniqueError(e)) dup = true; else throw e;
  }
  if (dup) throw new ApiError(409, 'ALREADY_CHECKED_IN');
  return { status: 201, body: { user: await freshUser(u.id), earned: spot.pts } };
});

const REVIEW_SELECT = `
  SELECT r.*, u.name AS author, u.phone AS phone, s.name AS spot_name, s.name_en AS spot_name_en
  FROM reviews r JOIN users u ON u.id = r.user_id JOIN spots s ON s.id = r.spot_id`;

route('GET', '/api/reviews', async ({ url }) => {
  const limit = Math.min(Math.max(toInt(url.searchParams.get('limit'), 60), 1), 200);
  const spotId = url.searchParams.get('spotId');
  const rows = spotId
    ? await db.all(`${REVIEW_SELECT} WHERE r.hidden = 0 AND u.disabled = 0 AND r.spot_id = ? ORDER BY r.created_at DESC LIMIT ?`, spotId, limit)
    : await db.all(`${REVIEW_SELECT} WHERE r.hidden = 0 AND u.disabled = 0 ORDER BY r.created_at DESC LIMIT ?`, limit);
  return { reviews: rows.map(r => reviewOut(r)) };
});

route('POST', '/api/reviews', async ({ req, body }) => {
  const u = await requireUser(req);
  rateLimit(req, 'review', 10, 10 * 60 * 1000);
  const spot = await db.one(`SELECT id FROM spots WHERE id = ? AND active = 1`, String(body.spotId || ''));
  if (!spot) throw new ApiError(404, 'SPOT_NOT_FOUND');
  const rating = int(body.rating, { min: 1, max: 5, code: 'INVALID_RATING' });
  if (typeof body.text !== 'string' || !body.text.trim()) throw bad('MISSING_FIELDS');
  const text = body.text.trim();
  if (text.length > 1000) throw bad('REVIEW_TOO_LONG');

  let id = null;
  try {
    id = await db.tx(async (t) => {
      if (await t.one(`SELECT 1 AS x FROM reviews WHERE user_id = ? AND spot_id = ?`, u.id, spot.id)) return null;
      const r = await t.run(`INSERT INTO reviews (user_id, spot_id, rating, text, pts_awarded) VALUES (?, ?, ?, ?, ?)`,
        u.id, spot.id, rating, text, CONFIG.reviewPoints);
      await addPoints(t, u.id, CONFIG.reviewPoints, 'review:' + spot.id);
      return r.lastInsertRowid;
    });
  } catch (e) {
    if (!isUniqueError(e)) throw e;
  }
  if (!id) throw new ApiError(409, 'ALREADY_REVIEWED');
  const review = reviewOut(await db.one(`${REVIEW_SELECT} WHERE r.id = ?`, id));
  return { status: 201, body: { review, user: await freshUser(u.id), earned: CONFIG.reviewPoints } };
});

/* ============================ ADMIN API ============================ */

route('POST', '/api/admin/login', async ({ req, res, body }) => {
  rateLimit(req, 'admin-login', 8, 15 * 60 * 1000);
  if (!ADMIN_ENABLED) throw new ApiError(503, 'ADMIN_DISABLED');
  const userOk = safeEqualStr(String(body.username || ''), CONFIG.adminUsername);
  const passOk = safeEqualStr(String(body.password || ''), CONFIG.adminPassword);
  await new Promise(r => setTimeout(r, 300)); // slow down guessing
  if (!userOk || !passOk) throw new ApiError(401, 'INVALID_CREDENTIALS');
  await createSession(req, res, { isAdmin: true });
  return { ok: true, username: CONFIG.adminUsername };
});

route('POST', '/api/admin/logout', async ({ req, res }) => {
  await destroySession(req, res, true);
  return { ok: true };
});

route('GET', '/api/admin/me', async ({ req }) => {
  await requireAdmin(req);
  return { ok: true, username: CONFIG.adminUsername };
});

route('GET', '/api/admin/stats', async ({ req }) => {
  await requireAdmin(req);
  const since = new Date(Date.now() - 7 * 86400_000).toISOString();
  const totals = await db.one(`
    SELECT
      (SELECT COUNT(*) FROM users)                          AS users,
      (SELECT COUNT(*) FROM users WHERE created_at >= ?)    AS users7d,
      (SELECT COUNT(*) FROM users WHERE disabled = 1)       AS disabledUsers,
      (SELECT COUNT(*) FROM checkins)                       AS checkins,
      (SELECT COUNT(*) FROM checkins WHERE created_at >= ?) AS checkins7d,
      (SELECT COUNT(*) FROM reviews)                        AS reviews,
      (SELECT COUNT(*) FROM reviews WHERE hidden = 1)       AS hiddenReviews,
      (SELECT ROUND(AVG(rating), 2) FROM reviews WHERE hidden = 0) AS avgRating,
      (SELECT COALESCE(SUM(points), 0) FROM users)          AS totalPoints,
      (SELECT COUNT(*) FROM spots WHERE active = 1)         AS activeSpots`, since, since);
  const topSpots = await db.all(`
    SELECT s.id, s.name, s.name_en AS nameEn, COUNT(c.id) AS checkins
    FROM spots s LEFT JOIN checkins c ON c.spot_id = s.id
    GROUP BY s.id ORDER BY checkins DESC, s.sort_order LIMIT 8`);
  const topUsers = await db.all(`SELECT id, name, phone, points FROM users ORDER BY points DESC, id LIMIT 8`);
  const recentUsers = await db.all(`SELECT id, name, phone, points, created_at AS createdAt FROM users ORDER BY created_at DESC LIMIT 8`);
  const daily = await db.all(`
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

const likeOf = (q) => '%' + q.replace(/[%_\\]/g, m => '\\' + m) + '%';

route('GET', '/api/admin/users', async ({ req, url }) => {
  await requireAdmin(req);
  const qStr = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const page = Math.max(toInt(url.searchParams.get('page'), 1), 1);
  const size = Math.min(Math.max(toInt(url.searchParams.get('size'), 25), 1), 100);
  const sortMap = { newest: 'u.created_at DESC', points: 'u.points DESC', name: 'u.name COLLATE NOCASE ASC' };
  const order = sortMap[url.searchParams.get('sort')] || sortMap.newest;
  const where = qStr ? `WHERE (u.name LIKE ? ESCAPE '\\' OR u.phone LIKE ? ESCAPE '\\')` : '';
  const params = qStr ? [likeOf(qStr), likeOf(qStr)] : [];
  const total = (await db.one(`SELECT COUNT(*) AS n FROM users u ${where}`, ...params)).n;
  const users = (await db.all(`${USER_LIST_SELECT} ${where} ORDER BY ${order} LIMIT ? OFFSET ?`, ...params, size, (page - 1) * size))
    .map(u => ({ ...u, disabled: !!u.disabled }));
  return { users, total, page, size };
});

route('GET', '/api/admin/users.csv', async ({ req }) => {
  await requireAdmin(req);
  const rows = await db.all(`${USER_LIST_SELECT} ORDER BY u.id`);
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // avoid spreadsheet formula injection
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const header = ['id', 'name', 'phone', 'points', 'checkins', 'reviews', 'equippedTitle', 'disabled', 'createdAt', 'lastLoginAt'];
  const csv = '\uFEFF' + [header.join(',')].concat(rows.map(r => header.map(h => cell(r[h])).join(','))).join('\r\n');
  return { raw: csv, type: 'text/csv; charset=utf-8', headers: { 'Content-Disposition': `attachment; filename="samui-users-${nowIso().slice(0, 10)}.csv"` } };
});

route('GET', '/api/admin/users/:id', async ({ req, params }) => {
  await requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'USER_NOT_FOUND' });
  const u = await db.one(`${USER_LIST_SELECT} WHERE u.id = ?`, id);
  if (!u) throw new ApiError(404, 'USER_NOT_FOUND');
  const checkins = await db.all(`
    SELECT c.spot_id AS spotId, s.name AS spotName, c.pts_awarded AS pts, c.created_at AS createdAt
    FROM checkins c JOIN spots s ON s.id = c.spot_id WHERE c.user_id = ? ORDER BY c.created_at DESC`, id);
  const reviews = (await db.all(`${REVIEW_SELECT} WHERE r.user_id = ? ORDER BY r.created_at DESC`, id)).map(r => reviewOut(r, true));
  const pointLogs = await db.all(`SELECT delta, reason, created_at AS createdAt FROM point_logs WHERE user_id = ? ORDER BY id DESC LIMIT 50`, id);
  const sessions = (await db.one(`SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?`, id, nowIso())).n;
  return { user: { ...u, disabled: !!u.disabled, activeSessions: sessions }, checkins, reviews, pointLogs };
});

route('PATCH', '/api/admin/users/:id', async ({ req, params, body }) => {
  await requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'USER_NOT_FOUND' });
  const u = await db.one(`SELECT * FROM users WHERE id = ?`, id);
  if (!u) throw new ApiError(404, 'USER_NOT_FOUND');

  const name = body.name !== undefined ? cleanName(body.name) : u.name;
  const phone = body.phone !== undefined ? normalizePhone(body.phone) : u.phone;
  const points = body.points !== undefined ? int(body.points, { min: 0, max: 100_000_000, code: 'INVALID_POINTS' }) : u.points;
  const disabled = body.disabled !== undefined ? (body.disabled ? 1 : 0) : u.disabled;
  const newHash = body.newPassword ? await hashPassword(checkPassword(body.newPassword)) : null;
  const reason = body.reason ? str(body.reason, { max: 200 }) : '';

  if (phone !== u.phone && await db.one(`SELECT 1 AS x FROM users WHERE phone = ? AND id <> ?`, phone, id)) throw new ApiError(409, 'PHONE_TAKEN');
  try {
    await db.tx(async (t) => {
      await t.run(`UPDATE users SET name = ?, phone = ?, disabled = ?, updated_at = ? WHERE id = ?`, name, phone, disabled, nowIso(), id);
      if (points !== u.points) {
        await t.run(`UPDATE users SET points = ? WHERE id = ?`, points, id);
        await t.run(`INSERT INTO point_logs (user_id, delta, reason) VALUES (?, ?, ?)`, id, points - u.points, 'admin' + (reason ? ': ' + reason : ''));
      }
      if (newHash) await t.run(`UPDATE users SET password_hash = ? WHERE id = ?`, newHash, id);
      if (newHash || (disabled && !u.disabled)) await t.run(`DELETE FROM sessions WHERE user_id = ?`, id); // force re-login
    });
  } catch (e) {
    if (isUniqueError(e)) throw new ApiError(409, 'PHONE_TAKEN');
    throw e;
  }
  return { ok: true };
});

route('DELETE', '/api/admin/users/:id', async ({ req, params }) => {
  await requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'USER_NOT_FOUND' });
  // Explicit deletes: Turso over HTTP does not enforce ON DELETE CASCADE.
  const changes = await db.tx(async (t) => {
    await t.run(`DELETE FROM sessions WHERE user_id = ?`, id);
    await t.run(`DELETE FROM point_logs WHERE user_id = ?`, id);
    await t.run(`DELETE FROM reviews WHERE user_id = ?`, id);
    await t.run(`DELETE FROM checkins WHERE user_id = ?`, id);
    return (await t.run(`DELETE FROM users WHERE id = ?`, id)).changes;
  });
  if (!changes) throw new ApiError(404, 'USER_NOT_FOUND');
  return { ok: true };
});

route('DELETE', '/api/admin/users/:id/checkins/:spotId', async ({ req, params }) => {
  await requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'USER_NOT_FOUND' });
  const spotId = decodeURIComponent(params.spotId);
  const found = await db.tx(async (t) => {
    const c = await t.one(`SELECT id, pts_awarded FROM checkins WHERE user_id = ? AND spot_id = ?`, id, spotId);
    if (!c) return false;
    await t.run(`DELETE FROM checkins WHERE id = ?`, c.id);
    await addPoints(t, id, -c.pts_awarded, 'revoke:checkin:' + spotId);
    return true;
  });
  if (!found) throw new ApiError(404, 'CHECKIN_NOT_FOUND');
  return { ok: true };
});

// ---- images ----
route('POST', '/api/admin/images', async ({ req, body }) => {
  await requireAdmin(req);
  rateLimit(req, 'img-upload', 120, 10 * 60 * 1000);
  let b64 = typeof body.data === 'string' ? body.data : '';
  b64 = b64.replace(/^data:[^;,]+;base64,/, '');
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw bad('INVALID_IMAGE');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > IMG_MAX_BYTES) throw new ApiError(413, 'IMAGE_TOO_LARGE');
  const mime = sniffImage(buf);
  if (!mime) throw bad('INVALID_IMAGE');
  const id = crypto.randomBytes(12).toString('hex');
  await db.run(`INSERT INTO images (id, mime, data, size) VALUES (?, ?, ?, ?)`, id, mime, buf.toString('base64'), buf.length);
  // housekeeping: uploads that were never attached to anything and are over an hour old
  await db.run(`DELETE FROM images WHERE created_at < ? AND ${UNREFERENCED}`, new Date(Date.now() - 3600_000).toISOString());
  return { status: 201, body: { url: '/api/img/' + id, size: buf.length, mime } };
}, { bodyLimit: 1.6 * 1024 * 1024 });

route('PUT', '/api/admin/site-images/:key', async ({ req, params, body }) => {
  await requireAdmin(req);
  const key = params.key;
  if (!SITE_IMAGE_SLOTS.includes(key)) throw new ApiError(404, 'SLOT_NOT_FOUND');
  const prev = await db.one(`SELECT image_id FROM site_images WHERE key = ?`, key);
  if (body.url === null || body.url === '' || body.url === undefined) {
    await db.run(`DELETE FROM site_images WHERE key = ?`, key);
  } else {
    if (typeof body.url !== 'string' || !IMG_PATH_RE.test(body.url)) throw bad('INVALID_IMAGE');
    const id = body.url.slice('/api/img/'.length);
    if (!(await db.one(`SELECT 1 AS x FROM images WHERE id = ?`, id))) throw bad('INVALID_IMAGE');
    await db.run(`INSERT INTO site_images (key, image_id, updated_at) VALUES (?, ?, ?)
                  ON CONFLICT(key) DO UPDATE SET image_id = excluded.image_id, updated_at = excluded.updated_at`, key, id, nowIso());
  }
  if (prev) await dropImageIfUnused('/api/img/' + prev.image_id);
  return { ok: true };
});

// ---- spots ----
const SPOT_ADMIN_SELECT = `
  SELECT s.*,
    (SELECT COUNT(*) FROM checkins c WHERE c.spot_id = s.id) AS checkins,
    (SELECT COUNT(*) FROM reviews r WHERE r.spot_id = s.id)  AS reviews,
    (SELECT ROUND(AVG(rating), 1) FROM reviews r WHERE r.spot_id = s.id AND r.hidden = 0) AS avg_rating
  FROM spots s`;

route('GET', '/api/admin/spots', async ({ req }) => {
  await requireAdmin(req);
  return { spots: (await db.all(`${SPOT_ADMIN_SELECT} ORDER BY s.active DESC, s.sort_order, s.created_at`)).map(s => spotOut(s, true)) };
});

function readSpot(body, existing) {
  const pick = (k, fallback) => (body[k] !== undefined ? body[k] : fallback);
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
    lat: num(pick('lat', existing?.lat), -90, 90),
    lng: num(pick('lng', existing?.lng), -180, 180),
    sort_order: int(pick('sortOrder', existing?.sort_order ?? 0), { min: -100000, max: 100000 }),
    active: pick('active', existing ? !!existing.active : true) ? 1 : 0,
  };
}

route('POST', '/api/admin/spots', async ({ req, body }) => {
  await requireAdmin(req);
  const id = str(body.id, { min: 2, max: 50 }).toLowerCase();
  if (!SLUG_RE.test(id)) throw bad('INVALID_ID');
  if (await db.one(`SELECT 1 AS x FROM spots WHERE id = ?`, id)) throw new ApiError(409, 'ID_TAKEN');
  const s = readSpot(body, null);
  if (body.sortOrder === undefined) s.sort_order = (await db.one(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM spots`)).n;
  await db.run(`INSERT INTO spots (id, name, name_en, short, short_en, cat, pts, img, icon, "desc", desc_en, intro, intro_en, coords, map_url, lat, lng, sort_order, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, s.name, s.name_en, s.short, s.short_en, s.cat, s.pts, s.img, s.icon, s.desc, s.desc_en, s.intro, s.intro_en, s.coords, s.map_url, s.lat, s.lng, s.sort_order, s.active);
  return { status: 201, body: { spot: spotOut(await db.one(`${SPOT_ADMIN_SELECT} WHERE s.id = ?`, id), true) } };
});

route('PUT', '/api/admin/spots/:id', async ({ req, params, body }) => {
  await requireAdmin(req);
  const id = decodeURIComponent(params.id);
  const existing = await db.one(`SELECT * FROM spots WHERE id = ?`, id);
  if (!existing) throw new ApiError(404, 'SPOT_NOT_FOUND');
  const s = readSpot(body, existing);
  await db.run(`UPDATE spots SET name = ?, name_en = ?, short = ?, short_en = ?, cat = ?, pts = ?, img = ?, icon = ?, "desc" = ?, desc_en = ?,
       intro = ?, intro_en = ?, coords = ?, map_url = ?, lat = ?, lng = ?, sort_order = ?, active = ?, updated_at = ? WHERE id = ?`,
    s.name, s.name_en, s.short, s.short_en, s.cat, s.pts, s.img, s.icon, s.desc, s.desc_en, s.intro, s.intro_en, s.coords, s.map_url,
    s.lat, s.lng, s.sort_order, s.active, nowIso(), id);
  if (existing.img !== s.img) await dropImageIfUnused(existing.img); // old uploaded photo no longer used
  return { spot: spotOut(await db.one(`${SPOT_ADMIN_SELECT} WHERE s.id = ?`, id), true) };
});

// ---- titles ----
route('GET', '/api/admin/titles', async ({ req }) => {
  await requireAdmin(req);
  const rows = await db.all(`SELECT t.*, (SELECT COUNT(*) FROM users u WHERE u.equipped_title = t.id) AS equipped_by
                             FROM titles t ORDER BY t.active DESC, t.cost, t.sort_order`);
  return { titles: rows.map(t => titleOut(t, true)) };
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

route('POST', '/api/admin/titles', async ({ req, body }) => {
  await requireAdmin(req);
  const id = str(body.id, { min: 1, max: 50 }).toLowerCase();
  if (!/^[a-z0-9_]{1,50}$/.test(id)) throw bad('INVALID_ID');
  if (await db.one(`SELECT 1 AS x FROM titles WHERE id = ?`, id)) throw new ApiError(409, 'ID_TAKEN');
  const t = readTitle(body, null);
  await db.run(`INSERT INTO titles (id, cost, th, en, sort_order, active) VALUES (?, ?, ?, ?, ?, ?)`, id, t.cost, t.th, t.en, t.sort_order, t.active);
  return { status: 201, body: { title: titleOut(await db.one(`SELECT * FROM titles WHERE id = ?`, id), true) } };
});

route('PUT', '/api/admin/titles/:id', async ({ req, params, body }) => {
  await requireAdmin(req);
  const id = decodeURIComponent(params.id);
  const existing = await db.one(`SELECT * FROM titles WHERE id = ?`, id);
  if (!existing) throw new ApiError(404, 'TITLE_NOT_FOUND');
  const t = readTitle(body, existing);
  await db.tx(async (x) => {
    await x.run(`UPDATE titles SET cost = ?, th = ?, en = ?, sort_order = ?, active = ?, updated_at = ? WHERE id = ?`,
      t.cost, t.th, t.en, t.sort_order, t.active, nowIso(), id);
    if (!t.active) await x.run(`UPDATE users SET equipped_title = NULL WHERE equipped_title = ?`, id);
  });
  return { title: titleOut(await db.one(`SELECT * FROM titles WHERE id = ?`, id), true) };
});

// ---- reviews ----
route('GET', '/api/admin/reviews', async ({ req, url }) => {
  await requireAdmin(req);
  const qStr = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const filter = url.searchParams.get('filter'); // all | visible | hidden
  const page = Math.max(toInt(url.searchParams.get('page'), 1), 1);
  const size = Math.min(Math.max(toInt(url.searchParams.get('size'), 25), 1), 100);
  const conds = [];
  const params = [];
  if (qStr) {
    const like = likeOf(qStr);
    conds.push(`(r.text LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\' OR s.name_en LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like);
  }
  if (filter === 'hidden') conds.push('r.hidden = 1');
  if (filter === 'visible') conds.push('r.hidden = 0');
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  const total = (await db.one(`SELECT COUNT(*) AS n FROM reviews r JOIN users u ON u.id = r.user_id JOIN spots s ON s.id = r.spot_id ${where}`, ...params)).n;
  const reviews = (await db.all(`${REVIEW_SELECT} ${where} ORDER BY r.created_at DESC LIMIT ? OFFSET ?`, ...params, size, (page - 1) * size))
    .map(r => reviewOut(r, true));
  return { reviews, total, page, size };
});

route('PATCH', '/api/admin/reviews/:id', async ({ req, params, body }) => {
  await requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'REVIEW_NOT_FOUND' });
  const r = await db.run(`UPDATE reviews SET hidden = ? WHERE id = ?`, body.hidden ? 1 : 0, id);
  if (!r.changes) throw new ApiError(404, 'REVIEW_NOT_FOUND');
  return { ok: true };
});

route('DELETE', '/api/admin/reviews/:id', async ({ req, params, url }) => {
  await requireAdmin(req);
  const id = int(params.id, { min: 1, code: 'REVIEW_NOT_FOUND' });
  const refund = url.searchParams.get('deductPoints') !== '0';
  const found = await db.tx(async (t) => {
    const rv = await t.one(`SELECT user_id, spot_id, pts_awarded FROM reviews WHERE id = ?`, id);
    if (!rv) return false;
    await t.run(`DELETE FROM reviews WHERE id = ?`, id);
    if (refund) await addPoints(t, rv.user_id, -rv.pts_awarded, 'revoke:review:' + rv.spot_id);
    return true;
  });
  if (!found) throw new ApiError(404, 'REVIEW_NOT_FOUND');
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
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': Buffer.byteLength(payload), ...extra });
  res.end(payload);
}

// Literal paths so Vercel includes these files in the deployment bundle.
const PAGE_FILES = {
  index: path.join(__dirname, 'index.html'),
  admin: path.join(__dirname, 'admin.html'),
};
const PAGES = { '/': 'index', '/index.html': 'index', '/admin': 'admin', '/admin/': 'admin', '/admin.html': 'admin' };

function servePage(req, res, key) {
  fs.readFile(PAGE_FILES[key], (err, buf) => {
    if (err) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
    const extra = { 'Content-Security-Policy': PAGE_CSP, 'Cache-Control': 'no-cache' };
    if (key === 'admin') extra['X-Robots-Tag'] = 'noindex, nofollow';
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...SECURITY_HEADERS, ...extra, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length });
      return res.end();
    }
    send(res, 200, buf, 'text/html; charset=utf-8', extra);
  });
}

const MAX_BODY = 64 * 1024;
function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new ApiError(413, 'PAYLOAD_TOO_LARGE')); req.destroy(); return; }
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
  const hosts = [req.headers.host];
  if (CONFIG.trustProxy && req.headers['x-forwarded-host']) hosts.push(String(req.headers['x-forwarded-host']).split(',')[0].trim());
  if (hosts.includes(originHost)) return;
  if (CONFIG.allowedOrigins.includes(origin)) return;
  throw new ApiError(403, 'BAD_ORIGIN');
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, { error: 'BAD_REQUEST' }); }
  const pathname = url.pathname;

  if (!IS_PROD) res.on('finish', () => {
    if (pathname.startsWith('/api/')) console.log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`);
  });

  if ((req.method === 'GET' || req.method === 'HEAD') && PAGES[pathname]) return servePage(req, res, PAGES[pathname]);
  if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }

  // Health check — shows which settings are missing (names only, never values).
  if (pathname === '/api/health' || pathname === '/healthz') {
    let dbStatus = 'ok';
    if (!CONFIG_PROBLEMS.length) {
      try { await ready(); await db.one('SELECT 1 AS x'); } catch (e) { dbStatus = 'error: ' + String(e.message).slice(0, 200); }
    } else dbStatus = 'not started';
    const ok = !CONFIG_PROBLEMS.length && dbStatus === 'ok';
    return send(res, ok ? 200 : 500, {
      ok,
      database: CONFIG.tursoUrl ? 'turso' : 'sqlite-file',
      databaseStatus: dbStatus,
      adminLogin: ADMIN_ENABLED ? 'enabled' : 'disabled (ADMIN_PASSWORD missing or too short)',
      problems: CONFIG_PROBLEMS,
      vercel: ON_VERCEL,
      node: process.version,
    }, undefined, { 'Cache-Control': 'no-store' });
  }

  if (!pathname.startsWith('/api/')) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');

  try {
    if (CONFIG_PROBLEMS.length) throw new ApiError(500, 'SERVER_MISCONFIGURED');
    if (!pathname.startsWith('/api/img/')) rateLimit(req, 'api', 300, 60 * 1000); // pictures are cached; don't count them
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

    try { await ready(); } catch (e) {
      console.error('[db] init failed:', e.message);
      throw new ApiError(503, 'DB_UNAVAILABLE');
    }

    const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readJson(req, match.r.bodyLimit) : {};
    const out = await match.r.handler({ req, res, url, params: match.params, body });

    const noStore = { 'Cache-Control': 'no-store' };
    if (out && out.raw !== undefined) return send(res, 200, out.raw, out.type, { ...noStore, ...(out.headers || {}) });
    if (out && out.status && out.body) return send(res, out.status, out.body, undefined, noStore);
    return send(res, 200, out ?? { ok: true }, undefined, noStore);
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.code === 'SERVER_MISCONFIGURED') console.error('[config] request refused:', CONFIG_PROBLEMS.join('; '));
      return send(res, e.status, { error: e.code }, undefined, { 'Cache-Control': 'no-store' });
    }
    console.error(`[error] ${req.method} ${pathname}:`, e);
    return send(res, 500, { error: e instanceof DbError ? 'DB_UNAVAILABLE' : 'SERVER_ERROR' });
  }
});

server.headersTimeout = 20_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;

// listen() at startup is how Vercel detects this server (the port only matters locally).
server.listen(CONFIG.port, CONFIG.host, () => {
  console.log(`Samui Luxe running on http://localhost:${CONFIG.port}  (admin: /admin, health: /api/health)`);
  console.log(`  database: ${CONFIG.tursoUrl ? 'Turso' : CONFIG.dbPath} • mode: ${IS_PROD ? 'production' : 'development'}`);
  if (!ON_VERCEL && !CONFIG_PROBLEMS.length) ready().catch(e => console.error('[db] init failed:', e.message));
});

// Lets Vercel call this file as a function handler too (harmless when run with `node server.js`).
module.exports = (req, res) => server.emit('request', req, res);

function shutdown(sig) {
  console.log(`\n${sig} received, shutting down...`);
  server.close(() => { try { db && db.close && db.close(); } catch {} process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
