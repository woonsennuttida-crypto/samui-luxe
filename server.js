'use strict';

// Samui Luxe backend
// ติดตั้งแพ็กเกจก่อน: npm install express mysql2 bcryptjs
// เริ่มเซิร์ฟเวอร์: node server.js

const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

const PORT = Number(process.env.PORT || 3000);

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

// เก็บ session ในหน่วยความจำ อายุ 7 วัน
// เมื่อปิดหรือเริ่มเซิร์ฟเวอร์ใหม่ ผู้ใช้ต้องเข้าสู่ระบบอีกครั้ง
const sessions = new Map();
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;

function asyncRoute(fn) {
  return (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);
}

function cleanString(value, max = 255) {
  return typeof value === 'string'
    ? value.trim().slice(0, max)
    : '';
}

function publicUser(row) {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    points: Number(row.points || 0),
    checkedIn: Array.isArray(row.checkedIn) ? row.checkedIn : [],
    equippedTitle: row.equippedTitle || null
  };
}

function issueSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');

  sessions.set(token, {
    userId,
    expiresAt: Date.now() + SESSION_TTL
  });

  return token;
}

// ตรวจสอบ token ของผู้ใช้
async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ')
    ? header.slice(7)
    : '';

  const session = sessions.get(token);

  if (!session || session.expiresAt < Date.now()) {
    if (token) sessions.delete(token);

    return res.status(401).json({
      error: 'กรุณาเข้าสู่ระบบใหม่'
    });
  }

  try {
    const [rows] = await pool.execute(
      `SELECT id, name, phone, points, equipped_title
       FROM users
       WHERE id = ?`,
      [session.userId]
    );

    if (!rows.length) {
      sessions.delete(token);

      return res.status(401).json({
        error: 'ไม่พบบัญชีผู้ใช้'
      });
    }

    req.user = rows[0];
    req.token = token;
    next();
  } catch (err) {
    next(err);
  }
}

// ตรวจสอบเซิร์ฟเวอร์
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'samui-luxe'
  });
});

// สมัครสมาชิก
app.post('/api/auth/register', asyncRoute(async (req, res) => {
  const name = cleanString(req.body.name, 100);
  const phone = cleanString(req.body.phone, 30);
  const password =
    typeof req.body.password === 'string'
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
    return res.status(409).json({
      error: 'เบอร์โทรนี้สมัครแล้ว'
    });
  }

  const passwordHash = await bcrypt.hash(password, 12);

  const [result] = await pool.execute(
    `INSERT INTO users
      (name, phone, password_hash, points, equipped_title)
     VALUES (?, ?, ?, 0, NULL)`,
    [name, phone, passwordHash]
  );

  const user = {
    id: result.insertId,
    name,
    phone,
    points: 0,
    checkedIn: [],
    equippedTitle: null
  };

  res.status(201).json({
    user,
    token: issueSession(user.id)
  });
}));

// เข้าสู่ระบบ
app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const phone = cleanString(req.body.phone, 30);
  const password =
    typeof req.body.password === 'string'
      ? req.body.password
      : '';

  const [rows] = await pool.execute(
    `SELECT id, name, phone, password_hash, points, equipped_title
     FROM users
     WHERE phone = ?`,
    [phone]
  );

  if (
    !rows.length ||
    !(await bcrypt.compare(password, rows[0].password_hash))
  ) {
    return res.status(401).json({
      error: 'เบอร์โทรหรือรหัสผ่านไม่ถูกต้อง'
    });
  }

  const row = rows[0];

  const [checkins] = await pool.execute(
    'SELECT spot_id FROM checkins WHERE user_id = ?',
    [row.id]
  );

  const user = publicUser({
    ...row,
    checkedIn: checkins.map(item => item.spot_id),
    equippedTitle: row.equipped_title
  });

  res.json({
    user,
    token: issueSession(row.id)
  });
}));

// ออกจากระบบ
app.post('/api/auth/logout', requireAuth, (req, res) => {
  sessions.delete(req.token);

  res.json({ ok: true });
});

// ดึงข้อมูลผู้ใช้ที่เข้าสู่ระบบอยู่
app.get('/api/me', requireAuth, asyncRoute(async (req, res) => {
  const [checkins] = await pool.execute(
    'SELECT spot_id FROM checkins WHERE user_id = ?',
    [req.user.id]
  );

  res.json({
    user: publicUser({
      ...req.user,
      checkedIn: checkins.map(item => item.spot_id),
      equippedTitle: req.user.equipped_title
    })
  });
}));

// แก้ไขข้อมูลโปรไฟล์
app.put('/api/me', requireAuth, asyncRoute(async (req, res) => {
  const name = cleanString(req.body.name, 100);
  const phone = cleanString(req.body.phone, 30);
  const password =
    typeof req.body.password === 'string'
      ? req.body.password
      : '';

  if (!name || !phone || (password && password.length < 6)) {
    return res.status(400).json({
      error: 'ข้อมูลไม่ถูกต้อง หรือรหัสผ่านสั้นเกินไป'
    });
  }

  const [duplicate] = await pool.execute(
    'SELECT id FROM users WHERE phone = ? AND id <> ?',
    [phone, req.user.id]
  );

  if (duplicate.length) {
    return res.status(409).json({
      error: 'เบอร์โทรนี้ถูกใช้แล้ว'
    });
  }

  if (password) {
    const hash = await bcrypt.hash(password, 12);

    await pool.execute(
      `UPDATE users
       SET name = ?, phone = ?, password_hash = ?
       WHERE id = ?`,
      [name, phone, hash, req.user.id]
    );
  } else {
    await pool.execute(
      `UPDATE users
       SET name = ?, phone = ?
       WHERE id = ?`,
      [name, phone, req.user.id]
    );
  }

  const [rows] = await pool.execute(
    `SELECT id, name, phone, points, equipped_title
     FROM users
     WHERE id = ?`,
    [req.user.id]
  );

  res.json({
    user: publicUser({
      ...rows[0],
      checkedIn: [],
      equippedTitle: rows[0].equipped_title
    })
  });
}));

// ดึงรายการสถานที่ท่องเที่ยว
app.get('/api/spots', asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT
       id, name, name_en, category, points,
       description, description_en, image_url,
       latitude, longitude, map_url
     FROM spots
     ORDER BY sort_order, id`
  );

  res.json({ spots: rows });
}));

// เช็คอินสถานที่และรับแต้ม
app.post('/api/checkins', requireAuth, asyncRoute(async (req, res) => {
  const spotId = cleanString(req.body.spotId, 100);

  if (!spotId) {
    return res.status(400).json({
      error: 'กรุณาระบุสถานที่'
    });
  }

  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    const [spots] = await conn.execute(
      'SELECT id, name, points FROM spots WHERE id = ? FOR UPDATE',
      [spotId]
    );

    if (!spots.length) {
      await conn.rollback();

      return res.status(404).json({
        error: 'ไม่พบสถานที่นี้'
      });
    }

    const [prior] = await conn.execute(
      'SELECT id FROM checkins WHERE user_id = ? AND spot_id = ?',
      [req.user.id, spotId]
    );

    if (prior.length) {
      await conn.rollback();

      return res.status(409).json({
        error: 'คุณเช็คอินสถานที่นี้แล้ว'
      });
    }

    await conn.execute(
      `INSERT INTO checkins (user_id, spot_id, points_awarded)
       VALUES (?, ?, ?)`,
      [req.user.id, spotId, spots[0].points]
    );

    await conn.execute(
      'UPDATE users SET points = points + ? WHERE id = ?',
      [spots[0].points, req.user.id]
    );

    await conn.commit();

    const [users] = await pool.execute(
      'SELECT points FROM users WHERE id = ?',
      [req.user.id]
    );

    res.status(201).json({
      spotId,
      pointsAwarded: Number(spots[0].points),
      totalPoints: Number(users[0].points)
    });
  } catch (err) {
    await conn.rollback();

    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({
        error: 'คุณเช็คอินสถานที่นี้แล้ว'
      });
    }

    throw err;
  } finally {
    conn.release();
  }
}));

// เปลี่ยนฉายาที่ใช้งาน
app.put('/api/me/title', requireAuth, asyncRoute(async (req, res) => {
  const titleId = cleanString(req.body.titleId, 100) || null;

  await pool.execute(
    'UPDATE users SET equipped_title = ? WHERE id = ?',
    [titleId, req.user.id]
  );

  res.json({ equippedTitle: titleId });
}));

// ดึงรีวิวทั้งหมด
app.get('/api/reviews', asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT
       r.id,
       u.name AS author,
       s.name AS spot,
       s.name_en AS spotEn,
       r.rating,
       r.review_text AS text,
       r.created_at
     FROM reviews r
     JOIN users u ON u.id = r.user_id
     JOIN spots s ON s.id = r.spot_id
     ORDER BY r.created_at DESC
     LIMIT 200`
  );

  res.json({ reviews: rows });
}));

// ส่งรีวิวและรับแต้ม
app.post('/api/reviews', requireAuth, asyncRoute(async (req, res) => {
  const spotId = cleanString(req.body.spotId, 100);
  const rating = Number(req.body.rating);
  const text = cleanString(req.body.text, 2000);

  if (
    !spotId ||
    !Number.isInteger(rating) ||
    rating < 1 ||
    rating > 5 ||
    !text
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
    return res.status(404).json({
      error: 'ไม่พบสถานที่นี้'
    });
  }

  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    await conn.execute(
      `INSERT INTO reviews (user_id, spot_id, rating, review_text)
       VALUES (?, ?, ?, ?)`,
      [req.user.id, spotId, rating, text]
    );

    await conn.execute(
      'UPDATE users SET points = points + 30 WHERE id = ?',
      [req.user.id]
    );

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  const [rows] = await pool.execute(
    'SELECT points FROM users WHERE id = ?',
    [req.user.id]
  );

  res.status(201).json({
    pointsAwarded: 30,
    totalPoints: Number(rows[0].points)
  });
}));

// ให้เปิด index.html จากโฟลเดอร์เดียวกับ server.js
app.use(express.static(__dirname));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// จัดการข้อผิดพลาด
app.use((err, req, res, next) => {
  console.error(err);

  res.status(500).json({
    error: 'เกิดข้อผิดพลาดในเซิร์ฟเวอร์'
  });
});

app.listen(PORT, () => {
  console.log(`Samui Luxe server running at http://localhost:${PORT}`);
});
