'use strict';

/*
 * Samui Luxe — server.js
 *
 * ติดตั้งแพ็กเกจ:
 *   npm install express mysql2 bcryptjs
 *
 * ตั้งค่าตัวแปรสภาพแวดล้อมก่อนรัน:
 *   DB_HOST=localhost
 *   DB_PORT=3306
 *   DB_USER=root
 *   DB_PASSWORD=รหัสผ่านฐานข้อมูล
 *   DB_NAME=samui_luxe
 *   ADMIN_USERNAME=ชื่อแอดมิน
 *   ADMIN_PASSWORD=รหัสผ่านแอดมินอย่างน้อย 12 ตัวอักษร
 *
 * รัน:
 *   node server.js
 */

const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'samui_luxe',
  waitForConnections: true,
  connectionLimit: 10,
  charset: 'utf8mb4'
});

// Session อยู่ในหน่วยความจำ จะหมดเมื่อรีสตาร์ตเซิร์ฟเวอร์
const userSessions = new Map();
const adminSessions = new Map();

function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function cleanString(value, maxLength = 255) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
}

function getBearerToken(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

function createSession(sessionMap, accountId) {
  const token = crypto.randomBytes(32).toString('hex');

  sessionMap.set(token, {
    accountId,
    expiresAt: Date.now() + SESSION_TTL
  });

  return token;
}

function getValidSession(sessionMap, token) {
  const session = sessionMap.get(token);

  if (!session) return null;

  if (session.expiresAt <= Date.now()) {
    sessionMap.delete(token);
    return null;
  }

  return session;
}

function publicUser(row, checkedIn = []) {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    points: Number(row.points || 0),
    checkedIn,
    equippedTitle: row.equipped_title || null
  };
}

// -------------------- Authentication middleware --------------------

async function requireAuth(req, res, next) {
  const token = getBearerToken(req);
  const session = getValidSession(userSessions, token);

  if (!session) {
    return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบใหม่' });
  }

  try {
    const [rows] = await pool.execute(
      `SELECT id, name, phone, points, equipped_title
       FROM users
       WHERE id = ?`,
      [session.accountId]
    );

    if (!rows.length) {
      userSessions.delete(token);
      return res.status(401).json({ error: 'ไม่พบบัญชีผู้ใช้' });
    }

    req.user = rows[0];
    req.userToken = token;
    next();
  } catch (error) {
    next(error);
  }
}

function requireAdmin(req, res, next) {
  const token = getBearerToken(req);
  const session = getValidSession(adminSessions, token);

  if (!session) {
    return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบแอดมิน' });
  }

  req.admin = { id: session.accountId };
  req.adminToken = token;
  next();
}

// -------------------- Health check --------------------

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'samui-luxe' });
});

// -------------------- Member registration and login --------------------

app.post('/api/auth/register', asyncRoute(async (req, res) => {
  const name = cleanString(req.body.name, 100);
  const phone = cleanString(req.body.phone, 30);
  const password = typeof req.body.password === 'string'
    ? req.body.password
    : '';

  if (!name || !phone || password.length < 6) {
    return res.status(400).json({
      error: 'กรุณากรอกชื่อ เบอร์โทร และรหัสผ่านอย่างน้อย 6 ตัวอักษร'
    });
  }

  const [existing] = await pool.execute(
    'SELECT id FROM users WHERE phone = ?',
    [phone]
  );

  if (existing.length) {
    return res.status(409).json({ error: 'เบอร์โทรนี้สมัครแล้ว' });
  }

  const passwordHash = await bcrypt.hash(password, 12);

  const [result] = await pool.execute(
    `INSERT INTO users (name, phone, password_hash, points)
     VALUES (?, ?, ?, 0)`,
    [name, phone, passwordHash]
  );

  const [rows] = await pool.execute(
    `SELECT id, name, phone, points, equipped_title
     FROM users WHERE id = ?`,
    [result.insertId]
  );

  res.status(201).json({
    user: publicUser(rows[0]),
    token: createSession(userSessions, rows[0].id)
  });
}));

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const phone = cleanString(req.body.phone, 30);
  const password = typeof req.body.password === 'string'
    ? req.body.password
    : '';

  const [rows] = await pool.execute(
    `SELECT id, name, phone, password_hash, points, equipped_title
     FROM users WHERE phone = ?`,
    [phone]
  );

  if (!rows.length || !(await bcrypt.compare(password, rows[0].password_hash))) {
    return res.status(401).json({
      error: 'เบอร์โทรหรือรหัสผ่านไม่ถูกต้อง'
    });
  }

  const row = rows[0];

  const [checkins] = await pool.execute(
    'SELECT spot_id FROM checkins WHERE user_id = ?',
    [row.id]
  );

  res.json({
    user: publicUser(row, checkins.map(item => item.spot_id)),
    token: createSession(userSessions, row.id)
  });
}));

app.post('/api/auth/logout', requireAuth, (req, res) => {
  userSessions.delete(req.userToken);
  res.json({ ok: true });
});

// -------------------- Member profile --------------------

app.get('/api/me', requireAuth, asyncRoute(async (req, res) => {
  const [checkins] = await pool.execute(
    'SELECT spot_id FROM checkins WHERE user_id = ?',
    [req.user.id]
  );

  res.json({
    user: publicUser(req.user, checkins.map(item => item.spot_id))
  });
}));

app.put('/api/me', requireAuth, asyncRoute(async (req, res) => {
  const name = cleanString(req.body.name, 100);
  const phone = cleanString(req.body.phone, 30);
  const password = typeof req.body.password === 'string'
    ? req.body.password
    : '';

  if (!name || !phone || (password && password.length < 6)) {
    return res.status(400).json({
      error: 'ข้อมูลไม่ถูกต้อง หรือรหัสผ่านสั้นเกินไป'
    });
  }

  const [duplicates] = await pool.execute(
    'SELECT id FROM users WHERE phone = ? AND id <> ?',
    [phone, req.user.id]
  );

  if (duplicates.length) {
    return res.status(409).json({ error: 'เบอร์โทรนี้ถูกใช้แล้ว' });
  }

  if (password) {
    const passwordHash = await bcrypt.hash(password, 12);

    await pool.execute(
      `UPDATE users
       SET name = ?, phone = ?, password_hash = ?
       WHERE id = ?`,
      [name, phone, passwordHash, req.user.id]
    );
  } else {
    await pool.execute(
      'UPDATE users SET name = ?, phone = ? WHERE id = ?',
      [name, phone, req.user.id]
    );
  }

  const [rows] = await pool.execute(
    `SELECT id, name, phone, points, equipped_title
     FROM users WHERE id = ?`,
    [req.user.id]
  );

  const [checkins] = await pool.execute(
    'SELECT spot_id FROM checkins WHERE user_id = ?',
    [req.user.id]
  );

  res.json({
    user: publicUser(rows[0], checkins.map(item => item.spot_id))
  });
}));

app.put('/api/me/title', requireAuth, asyncRoute(async (req, res) => {
  const titleId = cleanString(req.body.titleId, 100) || null;

  await pool.execute(
    'UPDATE users SET equipped_title = ? WHERE id = ?',
    [titleId, req.user.id]
  );

  res.json({ equippedTitle: titleId });
}));

// -------------------- Tourist spots --------------------

app.get('/api/spots', asyncRoute(async (req, res) => {
  const [spots] = await pool.execute(
    `SELECT id, name, name_en, category, points,
            description, description_en, image_url,
            latitude, longitude, map_url
     FROM spots
     ORDER BY sort_order, id`
  );

  res.json({ spots });
}));

// -------------------- Check-ins --------------------

app.post('/api/checkins', requireAuth, asyncRoute(async (req, res) => {
  const spotId = cleanString(req.body.spotId, 100);

  if (!spotId) {
    return res.status(400).json({ error: 'กรุณาระบุสถานที่' });
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [spots] = await connection.execute(
      'SELECT id, points FROM spots WHERE id = ? FOR UPDATE',
      [spotId]
    );

    if (!spots.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'ไม่พบสถานที่นี้' });
    }

    const [existing] = await connection.execute(
      'SELECT id FROM checkins WHERE user_id = ? AND spot_id = ?',
      [req.user.id, spotId]
    );

    if (existing.length) {
      await connection.rollback();
      return res.status(409).json({ error: 'คุณเช็คอินสถานที่นี้แล้ว' });
    }

    const points = Number(spots[0].points);

    await connection.execute(
      `INSERT INTO checkins (user_id, spot_id, points_awarded)
       VALUES (?, ?, ?)`,
      [req.user.id, spotId, points]
    );

    await connection.execute(
      'UPDATE users SET points = points + ? WHERE id = ?',
      [points, req.user.id]
    );

    await connection.commit();

    const [users] = await pool.execute(
      'SELECT points FROM users WHERE id = ?',
      [req.user.id]
    );

    res.status(201).json({
      spotId,
      pointsAwarded: points,
      totalPoints: Number(users[0].points)
    });
  } catch (error) {
    await connection.rollback();

    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'คุณเช็คอินสถานที่นี้แล้ว' });
    }

    throw error;
  } finally {
    connection.release();
  }
}));

// -------------------- Reviews --------------------

app.get('/api/reviews', asyncRoute(async (req, res) => {
  const [reviews] = await pool.execute(
    `SELECT r.id, u.name AS author, s.name AS spot,
            s.name_en AS spotEn, r.rating,
            r.review_text AS text, r.created_at
     FROM reviews r
     JOIN users u ON u.id = r.user_id
     JOIN spots s ON s.id = r.spot_id
     ORDER BY r.created_at DESC
     LIMIT 200`
  );

  res.json({ reviews });
}));

app.post('/api/reviews', requireAuth, asyncRoute(async (req, res) => {
  const spotId = cleanString(req.body.spotId, 100);
  const rating = Number(req.body.rating);
  const reviewText = cleanString(req.body.text, 2000);

  if (
    !spotId ||
    !Number.isInteger(rating) ||
    rating < 1 ||
    rating > 5 ||
    !reviewText
  ) {
    return res.status(400).json({
      error: 'กรุณาระบุสถานที่ คะแนน 1–5 และข้อความรีวิว'
    });
  }

  const [spots] = await pool.execute(
    'SELECT id FROM spots WHERE id = ?',
    [spotId]
  );

  if (!spots.length) {
    return res.status(404).json({ error: 'ไม่พบสถานที่นี้' });
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    await connection.execute(
      `INSERT INTO reviews (user_id, spot_id, rating, review_text)
       VALUES (?, ?, ?, ?)`,
      [req.user.id, spotId, rating, reviewText]
    );

    await connection.execute(
      'UPDATE users SET points = points + 30 WHERE id = ?',
      [req.user.id]
    );

    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  const [users] = await pool.execute(
    'SELECT points FROM users WHERE id = ?',
    [req.user.id]
  );

  res.status(201).json({
    pointsAwarded: 30,
    totalPoints: Number(users[0].points)
  });
}));

// -------------------- Admin login and logout --------------------

app.post('/api/admin/login', asyncRoute(async (req, res) => {
  const username = cleanString(req.body.username, 100);
  const password = typeof req.body.password === 'string'
    ? req.body.password
    : '';

  const [rows] = await pool.execute(
    'SELECT id, username, password_hash FROM admins WHERE username = ?',
    [username]
  );

  if (!rows.length || !(await bcrypt.compare(password, rows[0].password_hash))) {
    return res.status(401).json({
      error: 'ชื่อผู้ใช้หรือรหัสผ่านแอดมินไม่ถูกต้อง'
    });
  }

  res.json({
    token: createSession(adminSessions, rows[0].id),
    admin: {
      id: rows[0].id,
      username: rows[0].username
    }
  });
}));

app.post('/api/admin/logout', requireAdmin, (req, res) => {
  adminSessions.delete(req.adminToken);
  res.json({ ok: true });
}));

// -------------------- Admin dashboard APIs --------------------

app.get('/api/admin/users', requireAdmin, asyncRoute(async (req, res) => {
  const [users] = await pool.execute(
    `SELECT id, name, phone, points, created_at
     FROM users
     ORDER BY created_at DESC`
  );

  res.json({ users });
}));

app.get('/api/admin/reviews', requireAdmin, asyncRoute(async (req, res) => {
  const [reviews] = await pool.execute(
    `SELECT r.id, r.rating, r.review_text, r.created_at,
            u.name AS author, u.phone, s.name AS spot
     FROM reviews r
     JOIN users u ON u.id = r.user_id
     JOIN spots s ON s.id = r.spot_id
     ORDER BY r.created_at DESC`
  );

  res.json({ reviews });
}));

app.delete('/api/admin/reviews/:id', requireAdmin, asyncRoute(async (req, res) => {
  const reviewId = Number(req.params.id);

  if (!Number.isInteger(reviewId) || reviewId < 1) {
    return res.status(400).json({ error: 'รหัสรีวิวไม่ถูกต้อง' });
  }

  const [result] = await pool.execute(
    'DELETE FROM reviews WHERE id = ?',
    [reviewId]
  );

  if (!result.affectedRows) {
    return res.status(404).json({ error: 'ไม่พบรีวิวนี้' });
  }

  res.json({ ok: true });
}));

// -------------------- Static website --------------------

app.use(express.static(__dirname));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// -------------------- Error handler --------------------

app.use((error, req, res, next) => {
  console.error(error);

  if (res.headersSent) return next(error);

  res.status(500).json({
    error: 'เกิดข้อผิดพลาดในเซิร์ฟเวอร์'
  });
});

// -------------------- Initialize admin and start server --------------------

async function ensureAdminAccount() {
  const username = cleanString(process.env.ADMIN_USERNAME, 100);
  const password = process.env.ADMIN_PASSWORD || '';

  if (!username || !password) {
    console.warn(
      'ยังไม่ได้ตั้ง ADMIN_USERNAME และ ADMIN_PASSWORD — ระบบแอดมินจะยังเข้าสู่ระบบไม่ได้'
    );
    return;
  }

  if (password.length < 12) {
    throw new Error('ADMIN_PASSWORD ต้องมีอย่างน้อย 12 ตัวอักษร');
  }

  const [existing] = await pool.execute(
    'SELECT id FROM admins WHERE username = ?',
    [username]
  );

  if (existing.length) {
    console.log('พบบัญชีแอดมินเดิมแล้ว');
    return;
  }

  const passwordHash = await bcrypt.hash(password, 12);

  await pool.execute(
    'INSERT INTO admins (username, password_hash) VALUES (?, ?)',
    [username, passwordHash]
  );

  console.log('สร้างบัญชีแอดมินเริ่มต้นแล้ว');
}

async function startServer() {
  try {
    await pool.query('SELECT 1');
    await ensureAdminAccount();

    app.listen(PORT, () => {
      console.log(`Samui Luxe server running at http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error('เริ่มเซิร์ฟเวอร์ไม่สำเร็จ:', error.message);
    process.exit(1);
  }
}

startServer();
