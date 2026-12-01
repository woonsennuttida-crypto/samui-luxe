CREATE DATABASE IF NOT EXISTS samui_luxe
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE samui_luxe;

-- ตารางสมาชิก
CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(100) NOT NULL,
  phone VARCHAR(30) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  points INT UNSIGNED NOT NULL DEFAULT 0,
  equipped_title VARCHAR(100) DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_phone (phone)
) ENGINE=InnoDB;

-- ตารางสถานที่
CREATE TABLE IF NOT EXISTS spots (
  id VARCHAR(100) NOT NULL,
  name VARCHAR(255) NOT NULL,
  name_en VARCHAR(255) DEFAULT NULL,
  category VARCHAR(50) DEFAULT NULL,
  points INT UNSIGNED NOT NULL DEFAULT 0,
  description TEXT,
  description_en TEXT,
  image_url TEXT,
  latitude DECIMAL(10,7) DEFAULT NULL,
  longitude DECIMAL(10,7) DEFAULT NULL,
  map_url TEXT,
  sort_order INT NOT NULL DEFAULT 0,
  PRIMARY KEY (id)
) ENGINE=InnoDB;

-- ตารางเช็คอิน
CREATE TABLE IF NOT EXISTS checkins (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  spot_id VARCHAR(100) NOT NULL,
  points_awarded INT UNSIGNED NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_checkins_user_spot (user_id, spot_id),
  KEY idx_checkins_spot (spot_id),
  CONSTRAINT fk_checkins_user
    FOREIGN KEY (user_id) REFERENCES users(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_checkins_spot
    FOREIGN KEY (spot_id) REFERENCES spots(id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

-- ตารางรีวิว
CREATE TABLE IF NOT EXISTS reviews (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  spot_id VARCHAR(100) NOT NULL,
  rating TINYINT UNSIGNED NOT NULL,
  review_text VARCHAR(2000) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_reviews_created (created_at),
  KEY idx_reviews_spot (spot_id),
  CONSTRAINT fk_reviews_user
    FOREIGN KEY (user_id) REFERENCES users(id)
    ON DELETE CASCADE,
  CONSTRAINT fk_reviews_spot
    FOREIGN KEY (spot_id) REFERENCES spots(id)
    ON DELETE CASCADE,
  CONSTRAINT chk_reviews_rating CHECK (rating BETWEEN 1 AND 5)
) ENGINE=InnoDB;

-- ข้อมูลสถานที่จาก spotsCatalog ใน index.html
INSERT INTO spots (id, name, name_en, category, points, sort_order)
VALUES
('wat_plai_laem', 'วัดปลายแหลม • Wat Plai Laem', 'Wat Plai Laem Temple', 'temple', 150, 1),
('coco_tams', 'Coco Tam''s • บ่อผุด', 'Coco Tam''s • Bophut', 'club', 120, 2),
('overlap_stone', 'Overlap Stone • ละไม', 'Overlap Stone • Lamai', 'temple', 100, 3),
('hin_ta_hin_yai', 'หินตาหินยาย • ละไม', 'Hin Ta & Hin Yai Rocks', 'nature', 100, 4),
('chaweng_beach', 'หาดเฉวง • Chaweng Beach', 'Chaweng Beach', 'nature', 120, 5),
('na_muang', 'น้ำตกหน้าเมือง • Na Muang', 'Na Muang Waterfall', 'nature', 150, 6),
('big_buddha', 'วัดพระใหญ่ • Big Buddha', 'Big Buddha Temple', 'temple', 130, 7),
('silver_beach', 'Silver Beach • Crystal Bay', 'Silver Beach • Crystal Bay', 'nature', 110, 8),
('jungle_club', 'The Jungle Club • เฉวงน้อย', 'The Jungle Club • Chaweng Noi', 'club', 140, 9),
('fishermans_village', 'Fisherman''s Village • บ่อผุด', 'Fisherman''s Village • Bophut', 'club', 120, 10),
('lamai_beach', 'หาดละไม • Lamai Beach', 'Lamai Beach', 'nature', 110, 11),
('secret_garden', 'Secret Buddha Garden • เขาป้อม', 'Secret Buddha Garden', 'temple', 140, 12),
('wat_khunaram', 'วัดคุณาราม • Wat Khunaram', 'Wat Khunaram Temple', 'temple', 120, 13),
('lad_koh', 'จุดชมวิวลาดเกาะ • Lad Koh', 'Lad Koh Viewpoint', 'temple', 100, 14),
('bophut_beach', 'หาดบ่อผุด • Bophut Beach', 'Bophut Beach', 'nature', 110, 15),
('maenam_beach', 'หาดแม่น้ำ • Maenam Beach', 'Maenam Beach', 'nature', 110, 16),
('lipa_noi', 'หาดลิปะน้อย • Lipa Noi', 'Lipa Noi Beach', 'nature', 120, 17),
('seen_beach_club', 'SEEN Beach Club • เฉวง', 'SEEN Beach Club • Chaweng', 'club', 130, 18),
('koh_madsum', 'เกาะมัดสุม • เกาะหมูสมุย', 'Koh Madsum (Pig Island)', 'nature', 160, 19),
('ang_thong', 'หมู่เกาะอ่างทอง • Ang Thong', 'Mu Ko Ang Thong Marine Park', 'nature', 180, 20)
ON DUPLICATE KEY UPDATE
  name = VALUES(name),
  name_en = VALUES(name_en),
  category = VALUES(category),
  points = VALUES(points),
  sort_order = VALUES(sort_order);
CREATE TABLE IF NOT EXISTS admins (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  username VARCHAR(100) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_admins_username (username)
) ENGINE=InnoDB;
