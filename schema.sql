-- =====================================================================
-- Samui Luxe — database schema (SQLite)
--
-- server.js runs this whole file every time it starts.
-- Everything is idempotent (IF NOT EXISTS / INSERT OR IGNORE), so it is
-- safe to run again and again: it creates missing tables and adds the
-- default spots/titles only if they are not there yet. Edits made from
-- admin.html are never overwritten.
--
-- Spots and titles are never hard-deleted (admin "archives" them with
-- active = 0) so a member's check-in history and points stay intact.
-- =====================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------
-- Members
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  phone           TEXT    NOT NULL UNIQUE,              -- digits only, 9–15
  password_hash   TEXT    NOT NULL,                     -- scrypt$N$r$p$salt$hash
  points          INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
  equipped_title  TEXT    REFERENCES titles(id) ON DELETE SET NULL,
  disabled        INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_login_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at);

-- ---------------------------------------------------------------------
-- Login sessions (members and admin). Only a hash of the cookie token
-- is stored, so a leaked database cannot be used to log in.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT    PRIMARY KEY,
  user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE, -- NULL for admin
  is_admin    INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  ip          TEXT,
  user_agent  TEXT,
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at  TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user    ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- ---------------------------------------------------------------------
-- Attractions
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS spots (
  id          TEXT    PRIMARY KEY CHECK (id GLOB '[a-z0-9_]*' AND length(id) BETWEEN 2 AND 50),
  name        TEXT    NOT NULL,
  name_en     TEXT    NOT NULL,
  short       TEXT    NOT NULL,
  short_en    TEXT    NOT NULL,
  cat         TEXT    NOT NULL CHECK (cat IN ('temple', 'nature', 'club')),
  pts         INTEGER NOT NULL CHECK (pts BETWEEN 0 AND 100000),
  img         TEXT    NOT NULL DEFAULT '',
  icon        TEXT    NOT NULL DEFAULT 'place',
  "desc"      TEXT    NOT NULL DEFAULT '',
  desc_en     TEXT    NOT NULL DEFAULT '',
  intro       TEXT    NOT NULL DEFAULT '',
  intro_en    TEXT    NOT NULL DEFAULT '',
  coords      TEXT    NOT NULL DEFAULT '',
  map_url     TEXT    NOT NULL DEFAULT '',
  lat         REAL,
  lng         REAL,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- ---------------------------------------------------------------------
-- Unlockable titles
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS titles (
  id          TEXT    PRIMARY KEY CHECK (id GLOB '[a-z0-9_]*' AND length(id) BETWEEN 1 AND 50),
  cost        INTEGER NOT NULL CHECK (cost BETWEEN 0 AND 10000000),
  th          TEXT    NOT NULL,
  en          TEXT    NOT NULL,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- ---------------------------------------------------------------------
-- Check-ins: one per member per spot. pts_awarded remembers how many
-- points were given, so revoking a check-in removes exactly that much.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS checkins (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  spot_id      TEXT    NOT NULL REFERENCES spots(id) ON DELETE CASCADE,
  pts_awarded  INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (user_id, spot_id)
);

CREATE INDEX IF NOT EXISTS idx_checkins_spot    ON checkins(spot_id);
CREATE INDEX IF NOT EXISTS idx_checkins_created ON checkins(created_at);

-- ---------------------------------------------------------------------
-- Reviews: one per member per spot (that is what earns the bonus).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reviews (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  spot_id      TEXT    NOT NULL REFERENCES spots(id) ON DELETE CASCADE,
  rating       INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  text         TEXT    NOT NULL CHECK (length(text) BETWEEN 1 AND 1000),
  pts_awarded  INTEGER NOT NULL DEFAULT 0,
  hidden       INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (user_id, spot_id)
);

CREATE INDEX IF NOT EXISTS idx_reviews_created ON reviews(created_at);
CREATE INDEX IF NOT EXISTS idx_reviews_spot    ON reviews(spot_id);

-- ---------------------------------------------------------------------
-- Point history (every change to a member's points, incl. admin edits)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS point_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delta       INTEGER NOT NULL,
  reason      TEXT    NOT NULL,     -- checkin:<spot> | review:<spot> | admin | revoke:<spot> ...
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_point_logs_user ON point_logs(user_id, created_at);

-- ---------------------------------------------------------------------
-- Uploaded images (stored as base64 text; served at /api/img/<id>).
-- The admin panel resizes every photo in the browser before uploading.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS images (
  id          TEXT    PRIMARY KEY,
  mime        TEXT    NOT NULL,
  data        TEXT    NOT NULL,
  size        INTEGER NOT NULL,
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Site-wide images (login background, home hero ...). key = slot name.
CREATE TABLE IF NOT EXISTS site_images (
  key         TEXT    PRIMARY KEY,
  image_id    TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- =====================================================================
-- Default data (inserted once; admin edits are kept)
-- =====================================================================

INSERT OR IGNORE INTO titles (id, cost, th, en, sort_order) VALUES
  ('t1', 150, 'ผู้หลงใหลทะเลสมุย',      'Samui Sunset Muse',  1),
  ('t2', 350, 'เจ้าแห่งบีชคลับสมุย',     'Island Glam Icon',   2),
  ('t3', 600, 'นักสำรวจเกาะสมุยตัวจริง', 'True Samui Explorer', 3),
  ('t4', 900, 'ตำนานแห่งเกาะสมุย',       'Grand Samui Legend', 4);

INSERT OR IGNORE INTO spots (id, name, name_en, short, short_en, cat, pts, img, icon, "desc", desc_en, intro, intro_en, coords, map_url, lat, lng, sort_order) VALUES
  ('wat_plai_laem', 'วัดปลายแหลม • Wat Plai Laem', 'Wat Plai Laem Temple', 'วัดปลายแหลม', 'Wat Plai Laem', 'temple', 150, 'https://lh3.googleusercontent.com/aida/ALJJyrCchy84RmGkwmVuBp32f48eTSYYD-WRjDSb8TllTmPnTny11814syReSQKlFpejyZZnJkDmtHg5IBg4HdW9oQwmIYgHFyD8yGVjVtmXIUFRf3AUaVrOpZnNzIKgV36lJcwfm93bLKio-c_SzlkvjqYz7zvVDvipoX5LtYlVWhBAp-UL1zvt9j5lUFXjbxeUXGiYTfvYnM3_Dz6JMZyCohNXq6KdiYcEtAKByZ3X6xWj_0dm97zXbevfpoYZtMA', 'temple_buddhist', 'สถาปัตยกรรมไทย-จีนกลางสระน้ำมรกต แลนด์มาร์กศักดิ์สิทธิ์คู่เกาะสมุย', 'Ornate Thai-Chinese temple complex rising above an emerald lake in northern Samui.', 'วัดสวยริมทะเลสาบมรกตทางตอนเหนือของเกาะสมุย โดดเด่นด้วยองค์เจ้าแม่กวนอิม 18 กร เวลาแนะนำ: 07:30 – 10:00 น.', 'Famous lakeside temple featuring the 18-arm Guanyin statue and tranquil fish-filled waters. Best time: 07:30 – 10:00.', '4.2 km • 9.5715° N, 100.0665° E', 'https://maps.google.com/?q=Wat+Plai+Laem+Koh+Samui', 9.5715, 100.0665, 1),
  ('coco_tams', 'Coco Tam''s • บ่อผุด', 'Coco Tam''s • Bophut', 'Coco Tam''s', 'Coco Tam''s', 'club', 120, 'https://lh3.googleusercontent.com/aida/ALJJyrCO-Sy0yb6cIRti0ZLolIrNZQvAj8sArpfR8hffe6WV9rd5iPkckrEd1kmeSmudcV4kdqqOV6unkLA8HaqHuRom_j_QTNyCrJwIq5JoRQaptknnJ-wzsVR4ii3iXOc4VOX4CRQ5Tr4EuufvxoS1N4hHe2mwDtK_yHnNQ6DSgGc4h7jj2wyw4i6p9G5ZOnZgavi3At5tF3pk_KF8JwrfR2ApJwOhA7hA1FikYBXWgz_ppj-VkUHFImEfdQ', 'beach_access', 'บีชคลับสุดแกรมริมหาด Fisherman''s Village ชมโชว์ควงไฟยามค่ำคืน', 'Glamorous beachfront lounge at Fisherman''s Village famous for sunset beanbags and fire shows.', 'บีชคลับริมหาด Fisherman''s Village ขึ้นชื่อเรื่องบีนแบ็กบนทรายขาวและโชว์ควงไฟ เวลาแนะนำ: 17:00 – 21:00 น.', 'Iconic beach bar with swings, craft cocktails, and nightly fire dancing on Bophut sand. Best time: 17:00 – 21:00.', '2.8 km • 9.5608° N, 100.0312° E', 'https://maps.google.com/?q=Coco+Tams+Koh+Samui', 9.5608, 100.0312, 2),
  ('overlap_stone', 'Overlap Stone • ละไม', 'Overlap Stone • Lamai', 'Overlap Stone', 'Overlap Stone', 'temple', 100, 'https://lh3.googleusercontent.com/aida/ALJJyrCKwJFvQUObHvjrbccGaVtc-MHNXf1F2Ufpzb1D760eDkEAl3nLFvFrwEv_8f8h6iquWTPNrKK3GM0kqd7MZtOQPcZ_t7Gyp_N6vEa48l7lWGqGLWGMQOlBIgGG_V0rLrhZY8wDHnt_CgZ6iwI8qfV65ZIpy8u72lEWNTLw2LW_jRdQteQau1AwrZM-72LgDg5V2X4gDDpjcJh_yisZE-XSr2wuVn8v-9gnd_1mxgFdN5Skcy4BZYJThN76mNM', 'landscape', 'จุดชมวิวพาโนรามาเหนือทิวต้นมะพร้าวและอ่าวละไม ยามเช้าสวยสะกดตา', 'Dramatic perched boulder offering panoramic views over coconut palms and Lamai Bay.', 'จุดชมวิวบนก้อนหินแกรนิตขนาดใหญ่เหนืออ่าวละไม 180 องศา เวลาแนะนำ: 08:00 – 11:00 น.', '180-degree cliffside viewpoint reached via a scenic jungle walkway above Lamai. Best time: 08:00 – 11:00.', '9.5 km • 9.4552° N, 100.0341° E', 'https://maps.google.com/?q=Overlap+Stone+Koh+Samui', 9.4552, 100.0341, 3),
  ('hin_ta_hin_yai', 'หินตาหินยาย • ละไม', 'Hin Ta & Hin Yai Rocks', 'หินตาหินยาย', 'Hin Ta Hin Yai', 'nature', 100, 'https://lh3.googleusercontent.com/aida/ALJJyrCZsCnrIE0Npa3hVTyXW6QGfak-a83M57nSe-nsPUJiEgm8hmID1FGSEJ7HBmy-tdAheIYUj_ptFEEixVIZJ__BkQ7ITgFSX6w9CdPFvyZMTdlDq5xVwju2Xz-VNkVq8RyTRtYP6MnsyJxHR1O_uYAJOV14TXrV6te02IuSuQhAvBXO40QsimPhBOOy3XlfHy92PyMn3W0U4ijd4DE6rlRKhEGcVnwxj2zibY5XnTB_NvPJsn-hQvAhVac7Jkbb', 'waves', 'โขดหินแกรนิตธรรมชาติริมทะเลอ่าวละไม เอกลักษณ์แห่งเกาะสมุย', 'Iconic coastal granite formations along the southern edge of Lamai Beach.', 'โขดหินรูปทรงแปลกตาริมชายฝั่งละไม พร้อมร้านกาละแมของฝากขึ้นชื่อ เวลาแนะนำ: 16:00 – 18:00 น.', 'Natural sculpted seaside rocks paired with famous local coconut caramel stalls. Best time: 16:00 – 18:00.', '11.2 km • 9.4488° N, 100.0439° E', 'https://maps.google.com/?q=Hin+Ta+Hin+Yai+Koh+Samui', 9.4488, 100.0439, 4),
  ('chaweng_beach', 'หาดเฉวง • Chaweng Beach', 'Chaweng Beach', 'หาดเฉวง', 'Chaweng', 'nature', 120, 'https://lh3.googleusercontent.com/aida/ALJJyrAMh-vEmEqLKsDs3yKXbgl1Mk83CiQ8z6nqOMzdynv2Gj31wjgdKWTkpwwv56KEeAcQudYBMV20IuAPkrcpU0giWD0iCPq6WBggIZInveVLPAYFIJjRkJlJoJs0hGXtsF-2ngS-EpAk9zYdEBshr4QlFSscDw01KUAVfVwviGbdX-Zt33CA2g8NFObVO-DyToDOnbRxevc-JjDvXd1TBrmHtvvFR85XUpFKSUDOTWqD5jIlRSo3QtA5t5MSOhs', 'beach_access', 'หาดทรายขาวละเอียดยาวที่สุดบนเกาะสมุย น้ำใสสีฟ้าครามตลอดแนว', 'Samui’s longest powdery white-sand beach with vibrant turquoise waters.', 'ชายหาดยอดนิยมที่คึกคักที่สุดบนเกาะสมุย เหมาะกับการเล่นน้ำและเดินเล่นยามเย็น เวลาแนะนำ: 15:30 – 18:30 น.', 'Lively 7 km coastline ideal for swimming, paddleboarding, and sunset strolls. Best time: 15:30 – 18:30.', '5.6 km • 9.5284° N, 100.0628° E', 'https://maps.google.com/?q=Chaweng+Beach+Koh+Samui', 9.5284, 100.0628, 5),
  ('na_muang', 'น้ำตกหน้าเมือง • Na Muang', 'Na Muang Waterfall', 'น้ำตกหน้าเมือง', 'Na Muang', 'nature', 150, 'https://lh3.googleusercontent.com/aida/ALJJyrAJTRnJgtUXViFkrmjBchPdYQ3B5LN9Yp9pqEwpYxUL_eLEzC99Qs53EmlGJvGYYq3hskARzXf1c6-cinC09Ak7asR3iAyyLG2EgmiL2-vtYSj13ccn6x-sK7Y3CKFYFP1igge212Cob47CWhicI9n2CH7FWm42h2w02GsCltYJnh69HjrtoFeHJOVQSe680HKSJNW0hkkYmR_Etg6i-1h7iBlSfGxBY3PWR4Do0iPtn_T4kVJhPU-J', 'water', 'น้ำตกหินสีม่วงกลางป่าดิบชื้นร่มรื่น เย็นสบายตลอดทั้งปี', 'Lush jungle waterfall cascading down striking purple-hued rocks into a cool pool.', 'น้ำตกธรรมชาติขนาดใหญ่ใจกลางเกาะสมุย ล้อมรอบด้วยป่าเขียวขจี เวลาแนะนำ: 09:00 – 14:00 น.', 'Refreshing tropical cascade surrounded by shaded rainforest trails. Best time: 09:00 – 14:00.', '16.4 km • 9.4682° N, 99.9825° E', 'https://maps.google.com/?q=Na+Muang+Waterfall+Koh+Samui', 9.4682, 99.9825, 6),
  ('big_buddha', 'วัดพระใหญ่ • Big Buddha', 'Big Buddha Temple', 'วัดพระใหญ่', 'Big Buddha', 'temple', 130, 'https://lh3.googleusercontent.com/aida/ALJJyrAbx33wIeBXCeEzXdG7ZHsAZrQ_sp1U_Keewq__tcZcJfmGzGO0_md3ihNJDmRz44pTMnpovfebQxS3QWoTKDAzwIYdW0b37n7sYjHCHz0Dpe_GHz0F4J7Qv3ce2Tj8k8sGDFnXfmLyNdN4Ne_9QqcionZ3t5nOSQvMpIdnC-aKg1ONIUAc39lJeigTQ3a4byVEoJJICY3rUkBB-TjDlAzuCTo6Ug7362HV8gTg0vdww37nwmyO2bpWgK0', 'temple_buddhist', 'พระพุทธรูปสีทององค์ใหญ่ริมทะเล สัญลักษณ์สำคัญของเกาะสมุย', 'Towering 12-meter golden Buddha statue overlooking the Gulf of Thailand.', 'วัดพระใหญ่เกาะฟาน มองเห็นวิวทะเลอ่าวไทยแบบพาโนรามา เวลาแนะนำ: 16:30 – 18:30 น.', 'Sacred island landmark on Koh Fan with panoramic sea views at sunset. Best time: 16:30 – 18:30.', '4.8 km • 9.5707° N, 100.0604° E', 'https://maps.google.com/?q=Big+Buddha+Temple+Koh+Samui', 9.5707, 100.0604, 7),
  ('silver_beach', 'Silver Beach • Crystal Bay', 'Silver Beach • Crystal Bay', 'Silver Beach', 'Silver Beach', 'nature', 110, 'https://lh3.googleusercontent.com/aida/ALJJyrCDRd73gO1jX0DQSzb9XEkHjvhuIiuiLA6W4jdPB3XRNCC_jqqA67IK9hNbBD_8yZ5igWjOlUtUy-mIm9Ufhe8h2Go0TTZJVSclBZjeHhwX8R3rC6wHY8oWW802Lfd9L6ZEHTMGZFtHivyw7KqIz2sPOR3mfmPbyjhDpLNxAP8CRxfTKIWpVm0mtWdK55GJExf7UxSt0zhcKrLogYsw4YOlO87ckCT6PI--gY_br3WjpXaBedgjlfj3yxc_', 'surfing', 'อ่าวลับน้ำใสสีมรกต หาดทรายเงียบสงบเหมาะกับการดำน้ำตื้น', 'Secluded crescent bay with crystal-clear water ideal for snorkeling.', 'หาดทรายโค้งสวยระหว่างเฉวงและละไม น้ำสงบใสเหมือนคริสตัล เวลาแนะนำ: 10:00 – 15:00 น.', 'Peaceful hidden cove tucked between Chaweng and Lamai with granite boulders. Best time: 10:00 – 15:00.', '8.3 km • 9.4765° N, 100.0674° E', 'https://maps.google.com/?q=Silver+Beach+Koh+Samui', 9.4765, 100.0674, 8),
  ('jungle_club', 'The Jungle Club • เฉวงน้อย', 'The Jungle Club • Chaweng Noi', 'The Jungle Club', 'Jungle Club', 'club', 140, 'https://lh3.googleusercontent.com/aida/ALJJyrBKM-ABa-eL9higO5LgSjEICDFGZVFxDB3eGL4XDGC4AqDWaFtsvDeYjnMtvKYoltwChOR_H-V42wxnaWdIFmdYhSwK1KaXv_CvtXwlFl0ZNN4miP796KaY-nBu-SHL9q4sbSWgzIX5z9bVFjP55ibkiIPBvoklBJ9aKN0SgBZ0C9xdc2nWXVYopwJOT-BrC16xf1hYvJj6OgFtFd8l1IT545CJ1YMhzYQD_CdSVZ9YRIcpG_B2rTeUSbqm', 'restaurant', 'ร้านอาหารและเลานจ์บนยอดเขาชมวิวอ่าวเฉวงแบบ 360 องศา', 'Hilltop dining lounge with sweeping 360-degree views across Chaweng Bay.', 'คาเฟ่และร้านอาหารวิวหลักล้านบนเนินเขาเฉวงน้อย นั่งบีนแบ็กชมวิวทะเล เวลาแนะนำ: 16:30 – 19:30 น.', 'Elevated wooden deck and colorful beanbags high above Chaweng Noi. Best time: 16:30 – 19:30.', '7.1 km • 9.4961° N, 100.0522° E', 'https://maps.google.com/?q=The+Jungle+Club+Koh+Samui', 9.4961, 100.0522, 9),
  ('fishermans_village', 'Fisherman''s Village • บ่อผุด', 'Fisherman''s Village • Bophut', 'Fisherman''s Village', 'Fisherman''s', 'club', 120, 'https://lh3.googleusercontent.com/aida/ALJJyrA4SmTTifq9wcYu-W3X7OzO2bpkpp64aYeWcD4kMmRqI7ZqDUKje9G657W9JueSmE5lCmILHnVIVKVPJdW1ElhERhZpX37_fEgW33At6vzwwSjw_70ZEQbhg27XbKXCe_WHIrt96I1te1dHVwIqze-RKvgIFbMMFjRWb5T-KmHeJ6G3tWw1_8VYSki0xCmemOa8UnpDBHVOpXli5T9tpepzzgjuD9WRRRBH42EzDnR0Wc_ENRLpy0t4z10ZjELiod5Y', 'storefront', 'ถนนคนเดินริมทะเลสุดคลาสสิก เต็มไปด้วยร้านอาหารและบาร์บรรยากาศดี', 'Charming historic seaside walking street lined with boutiques and cafés.', 'ย่านเดินเล่นริมหาดบ่อผุดที่มีทั้งร้านอาหารหรู คาเฟ่ และตลาดนัดกลางคืน เวลาแนะนำ: 17:30 – 22:00 น.', 'Evening beachfront promenade with lantern-lit dining and night market stalls. Best time: 17:30 – 22:00.', '2.5 km • 9.5596° N, 100.0321° E', 'https://maps.google.com/?q=Fishermans+Village+Bophut+Koh+Samui', 9.5596, 100.0321, 10),
  ('lamai_beach', 'หาดละไม • Lamai Beach', 'Lamai Beach', 'หาดละไม', 'Lamai', 'nature', 110, 'https://lh3.googleusercontent.com/aida/ALJJyrAfHIOIHBRZMp27PNmESADDjzIUDinOsvy5W1ErJZxHZxD4NEpk_TUm5Cp-FQBXiE91s6Mhs7aDygNSKsrrK6x2CZIKT89aAD0jRj9AD97J7lplzy5NBjPDBWF-BzvkPV_iQILbMak2aV3vjrHrxcRvZAahSESnG1Bbw8epEtBEDeFtTjEMO7mtY8zi0ba_x96VSEyGmRN42vPZWiyfT5DpzULmd_C6kX-D7LbX25seY-0MjBpr8PjByyI', 'beach_access', 'ชายหาดโค้งสวยน้ำใส เงียบสงบกว่าเฉวง เหมาะแก่การพักผ่อนและเล่นน้ำ', 'Relaxed golden-sand bay with calm deep water and palm-lined resorts.', 'หาดทรายขาวสะอาดทางตะวันออกเฉียงใต้ของเกาะ มีร้านอาหารริมหาดเรียงราย เวลาแนะนำ: 15:00 – 18:00 น.', 'Laid-back southeastern shore perfect for swimming and beachfront dining. Best time: 15:00 – 18:00.', '10.4 km • 9.4636° N, 100.0445° E', 'https://maps.google.com/?q=Lamai+Beach+Koh+Samui', 9.4636, 100.0445, 11),
  ('secret_garden', 'Secret Buddha Garden • เขาป้อม', 'Secret Buddha Garden', 'Secret Garden', 'Secret Garden', 'temple', 140, 'https://lh3.googleusercontent.com/aida/ALJJyrAVHjfTqPNDbrRFWJD9nMJRsvSsaVLOicZG1hACDEjZVDotOu0kfpMQD_vp9sD1hn7V2fLjG9VTQB9IsiZ7ZKzgKvOmhUe7_mJPz9FAQrWvZxyugLXV5sv_ZSSJecamQ3B_ZWaND-Rvgr908DfUt8GGboE1HQklUVdcw8nXWVEahxTwCikD1EhGiHEcjOvY0qS70FcH-038dhJXZ0xJJDlxKEPmlCJkoH3QlrwEISfxHWXNawmnhSPZ34kIIrg', 'park', 'สวนประติมากรรมพระพุทธรูปกลางป่าลึกและลำธารบนยอดเขา', 'Mystical hilltop sculpture garden hidden inside lush mountain rainforest.', 'สวนลับบนยอดเขาป้อมที่เต็มไปด้วยรูปปั้นโบราณท่ามกลางธรรมชาติร่มรื่น เวลาแนะนำ: 09:00 – 15:00 น.', 'Ancient stone statues and cool mountain streams atop Khao Pom peak. Best time: 09:00 – 15:00.', '14.8 km • 9.4912° N, 99.9974° E', 'https://maps.google.com/?q=Secret+Buddha+Garden+Koh+Samui', 9.4912, 99.9974, 12),
  ('wat_khunaram', 'วัดคุณาราม • Wat Khunaram', 'Wat Khunaram Temple', 'วัดคุณาราม', 'Wat Khunaram', 'temple', 120, 'https://lh3.googleusercontent.com/aida/ALJJyrAtS8qeeTp7EYekKfRKSaTXkJZAzawpMHJ20LvqnWOhls560MrH_pIgeOd_fTlBgl9lR7RjTWhDOBVfKIHTyyHCmW6rn8O5xqIqr5dTZOWqwugUV2F_uPp6AQxRnzUHB0sCBVN1052RAlaY8krcrgt9NiKhjCZ7I1sGC5uNIPkH-B4nIxHOsGGHG6vGC5SHIjkCn7qiVrm3Q95CdvpGbLZ5lRq4eTUmUCmLdcKjQo_Az8J5xGOlG8tDCuna', 'temple_buddhist', 'วัดดังคู่สมุยที่ประดิษฐานสรีระสังขารที่ไม่เน่าเปื่อยของหลวงพ่อแดง', 'Revered southern temple known for the preserved monk Luang Pho Daeng.', 'วัดศักดิ์สิทธิ์ทางตอนใต้ของเกาะสมุย เป็นที่เคารพศรัทธาของชาวเกาะและนักท่องเที่ยว เวลาแนะนำ: 08:30 – 16:30 น.', 'Cultural heritage site in southern Samui with ornate golden shrines. Best time: 08:30 – 16:30.', '15.9 km • 9.4494° N, 99.9912° E', 'https://maps.google.com/?q=Wat+Khunaram+Koh+Samui', 9.4494, 99.9912, 13),
  ('lad_koh', 'จุดชมวิวลาดเกาะ • Lad Koh', 'Lad Koh Viewpoint', 'จุดชมวิวลาดเกาะ', 'Lad Koh', 'temple', 100, 'https://lh3.googleusercontent.com/aida/ALJJyrDJctZuLGJthu5UefyEu0DiJ2n7FwB3307CFW6tKveB9GhYwXGTDgPxQ6ivm0QN6007VWxvwQfg9r0XvVTXqMLbIn25m9WsBx3KtOe9XN7xDbJxb3mhSnNxIlfbCzom6lcumzfEi4r6t9Ko-ynMU1rF6bxGMrpfUh9qK1vSpLeDFqTjv86rLxkwrUyhuoKJQNSO3V9H_LZ2TcRmeG2Mamwh9bxGn8zSs7HlZkRBBEpHwot4U1s9vA', 'landscape', 'จุดชมวิวริมผาเหนืออ่าวเฉวง มองเห็นท้องทะเลสีฟ้าครามสุดสายตา', 'Cliffside pavilion overlooking the entire sweep of Chaweng Bay.', 'ศาลาชมวิวริมถนนสายหลักระหว่างเฉวงกับละไม เหมาะแก่การแวะถ่ายรูปและชมพระอาทิตย์ขึ้น เวลาแนะนำ: 06:00 – 09:00 น.', 'Scenic coastal overlook along the ring road, famous for sunrise photos. Best time: 06:00 – 09:00.', '7.4 km • 9.4926° N, 100.0641° E', 'https://maps.google.com/?q=Lad+Koh+Viewpoint+Koh+Samui', 9.4926, 100.0641, 14),
  ('bophut_beach', 'หาดบ่อผุด • Bophut Beach', 'Bophut Beach', 'หาดบ่อผุด', 'Bophut', 'nature', 110, 'https://lh3.googleusercontent.com/aida/ALJJyrC3qPK0t4GznKJ20D6pbxJFwVkq2GHLEBcZOHyGA_-yX_k6We1NSLrabPXaZzClk9TW5-7gnbiFqlv6KOXBUqYgq6aiqXpR1XLJ8artYmiWPHtAZNMq8USScq3ITJKSVOf3w_Su6BatLZUcBZch0-_QXS09qo3OBIeiCunU7AWJHsBfkz8dmaCoK4nTEaKNh5SVJ9CATSs7zkE-pIeTuxifJko6zIAvAJfGVJ60r0vCcMznOWfJmGiSuLYcBQ', 'waves', 'ชายหาดน้ำนิ่งวิวเกาะพะงัน บรรยากาศโรแมนติกยามพระอาทิตย์ตก', 'Calm northern bay looking out toward Koh Phangan with romantic sunsets.', 'หาดทรายยาว 2 กิโลเมตรทางตอนเหนือของเกาะ เหมาะกับการเดินเล่นและล่องเรือ เวลาแนะนำ: 16:30 – 18:30 น.', 'Two-kilometer crescent beach ideal for boat trips and sunset walks. Best time: 16:30 – 18:30.', '2.9 km • 9.5592° N, 100.0298° E', 'https://maps.google.com/?q=Bophut+Beach+Koh+Samui', 9.5592, 100.0298, 15),
  ('maenam_beach', 'หาดแม่น้ำ • Maenam Beach', 'Maenam Beach', 'หาดแม่น้ำ', 'Maenam', 'nature', 110, 'https://lh3.googleusercontent.com/aida/ALJJyrBo6J_p2B-jBOkHqkI4qP2OMH5be9k4m66DovGvv3XK5IVzDrMftZusv28-aOVPD6IMIISS80WW7Jl5h9VPBz38ad-WzHeUghdWmQ4bVQ9PKVhG_usL_0E7DcoTJfybfuba54h6haZqd3dReciVunAQDqAyMOF1Lk9kTzqpKTob9NP5DQip3akra9jbrql00JTiCcd5WL_WkqDO-zrNI3KXiNppntfBdXYN_h1wCo5C6rgYW8T-IqbJymfF', 'beach_access', 'หาดทรายสีทองเงียบสงบ ล้อมรอบด้วยทิวต้นมะพร้าวหนาแน่น', 'Tranquil palm-fringed golden beach for peaceful morning swims.', 'ชายหาดยอดนิยมสำหรับคนรักความสงบ น้ำลึกพอเหมาะสำหรับว่ายน้ำ เวลาแนะนำ: 08:00 – 11:00 น.', 'Quiet northern stretch with soft sand and views of Koh Phangan. Best time: 08:00 – 11:00.', '6.8 km • 9.5724° N, 99.9921° E', 'https://maps.google.com/?q=Maenam+Beach+Koh+Samui', 9.5724, 99.9921, 16),
  ('lipa_noi', 'หาดลิปะน้อย • Lipa Noi', 'Lipa Noi Beach', 'หาดลิปะน้อย', 'Lipa Noi', 'nature', 120, 'https://lh3.googleusercontent.com/aida/ALJJyrBA0QfJRz4hgX3ovJ2HElRjKbyk1uy-AYImYFCG5Yulc-a6Sg_zmCCs_5afdn74JS00B7QIAnbsopSv1VWB8RhU6Er2Y3ZiF3x-F7PJBP_PZvVAn8ZGypJIhn61_lmDdPext-vnK1_iZYs55qXlMPc5mFIcNn0y9qZ4N6PlRkNMmnFiv4mgbVkTPZiUakoVrfqJ-MfWMjU9vQhyCTWEHrfQbkFlP5J-QKpXUFOGdzt-GduXYhAkPfE', 'wb_twilight', 'จุดชมพระอาทิตย์ตกที่สวยที่สุดฝั่งตะวันตก หาดทรายขาวละเอียดไร้โขดหิน', 'West-coast sunset sanctuary with shallow, rock-free white sand.', 'ชายหาดฝั่งตะวันตกที่น้ำตื้นและคลื่นสงบ เหมาะกับครอบครัวและการชมอาทิตย์อัสดง เวลาแนะนำ: 17:00 – 18:45 น.', 'Gentle western waters famous for glowing crimson sunsets. Best time: 17:00 – 18:45.', '21.5 km • 9.4898° N, 99.9325° E', 'https://maps.google.com/?q=Lipa+Noi+Beach+Koh+Samui', 9.4898, 99.9325, 17),
  ('seen_beach_club', 'SEEN Beach Club • เฉวง', 'SEEN Beach Club • Chaweng', 'SEEN Beach Club', 'SEEN Club', 'club', 130, 'https://lh3.googleusercontent.com/aida/ALJJyrBSnTOqjqyQT0dbM-a17w2wWkfz_TPsMXuVE4WbN95xriClbMxWTCmw2xG3LmBXWdEv4JGNTAppUngjGNq3MQwGqXPISDx1wY4Tnu6uZqJlIlrRI_EbIIEIPh1HzhrnvLoZONa9i5WqQ-Flq3cg6esv_qnJbBMnaA0xlRkKxv5X-7cNOvnddVOCqMJRmhtsJWkwvj5iFjEW5adBvlqi8ncbih9FkK36t6X92sZ_4KJE16yE0itzxzN6XcuOZinkYQ', 'pool', 'บีชคลับสไตล์เรโทรริมหาดเฉวง พร้อมสระว่ายน้ำอินฟินิตี้และดีเจสด', 'Retro-chic beach club with infinity pools, cabanas, and live DJs.', 'แลนด์มาร์กปาร์ตี้ริมทะเลสุดชิคใจกลางหาดเฉวง ถ่ายรูปสวยทุกมุม เวลาแนะนำ: 14:00 – 21:00 น.', 'Stylish poolside hotspot right on Chaweng Beach with sunset sets. Best time: 14:00 – 21:00.', '5.2 km • 9.5328° N, 100.0642° E', 'https://maps.google.com/?q=SEEN+Beach+Club+Samui', 9.5328, 100.0642, 18),
  ('koh_madsum', 'เกาะมัดสุม • เกาะหมูสมุย', 'Koh Madsum (Pig Island)', 'เกาะมัดสุม', 'Pig Island', 'nature', 160, 'https://lh3.googleusercontent.com/aida/ALJJyrBro781nfOmUiHwDyryyjgySVNAIfpjVtbS9ziURYdF_dU-GZeNhFZP03JmvqTHt66pwpdUh0y9WluE-8H9UA6xggvtGTpcvgbiyqxgpmCT_KrIutZmsCh3YQHMmQ0LQJsGb7uRZ6bImbRlRpsC8YFDAsVefsLwZnDTwcThDzqi_TSXmYYs6FaTncxIgVuSuVKafI8dEVUzKVtVhTcUxQYGFiWVyk6EmNrqVNyRIJJzMMDiTA3P0uuRJV4', 'sailing', 'เกาะสวรรค์น้ำใสที่ขึ้นชื่อเรื่องน้องหมูเดินเล่นบนหาดทรายขาว', 'Turquoise-water islet famous for friendly pigs strolling the white sand.', 'นั่งเรือหางยาวเพียง 15 นาทีจากท่าเรือท้องกรูด เพื่อมาถ่ายรูปกับน้องหมูและดำน้ำตื้น เวลาแนะนำ: 09:00 – 14:00 น.', '15-minute longtail boat ride from Thong Krut for beach pigs and snorkeling. Best time: 09:00 – 14:00.', '26.0 km • 9.3736° N, 99.9692° E', 'https://maps.google.com/?q=Koh+Madsum+Samui', 9.3736, 99.9692, 19),
  ('ang_thong', 'หมู่เกาะอ่างทอง • Ang Thong', 'Mu Ko Ang Thong Marine Park', 'หมู่เกาะอ่างทอง', 'Ang Thong', 'nature', 180, 'https://lh3.googleusercontent.com/aida/ALJJyrDcxUu56RV_0qM-tWQllZUbH7nL_MEIEaGMTGrpRg_DkNIx5Daq_eWKVs02gbK8n4-vUWSeW5R-TvLRNd9bahuYSpvYp9VXIYGqLRCLHGnTAztnehjOCJmtiGVQCPLLSn4ZuAE6kxHFmchHB2gOXTijxTaWS8jx5howD65i88IXjlCETbW62kjsQrRPQqau540N_-_L7hwEpmHRZXJee8BHO1QhpXtcjllDW1oLokohkHa3RSHx0Bl72w', 'kayaking', 'อุทยานแห่งชาติทางทะเล 42 เกาะ พร้อมทะเลในสีมรกตและจุดชมวิวยอดเขา', '42-island marine park featuring the emerald lagoon and dramatic peaks.', 'ทริปเรือสุดอลังการชมทะเลสาบสีมรกตและพายคายัคท่ามกลางผาหินปูน เวลาแนะนำ: 08:30 – 16:00 น.', 'Full-day archipelago excursion with kayaking and panoramic island viewpoints. Best time: 08:30 – 16:00.', '32.0 km • 9.6317° N, 99.6754° E', 'https://maps.google.com/?q=Mu+Ko+Ang+Thong+National+Park', 9.6317, 99.6754, 20);

-- The placeholder photo links from the original design are private to its
-- Google account and never load for visitors: clear them so the admin can
-- upload real photos. (Only touches those exact links.)
UPDATE spots SET img = '' WHERE img LIKE 'https://lh3.googleusercontent.com/aida/%';
