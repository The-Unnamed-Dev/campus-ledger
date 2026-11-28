CREATE TABLE IF NOT EXISTS `game_citizens` (
  `id` CHAR(32) NOT NULL,
  `user_id` CHAR(32) NOT NULL,
  `template_key` VARCHAR(32) NOT NULL,
  `status` VARCHAR(16) NOT NULL,
  `building_id` CHAR(32) NULL,
  `visit_day` DATE NOT NULL,
  `assigned_at` DATETIME(3) NULL,
  `resident_at` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `game_citizens_user_id_template_key_key` (`user_id`, `template_key`),
  INDEX `game_citizens_user_id_building_id_idx` (`user_id`, `building_id`),
  INDEX `game_citizens_building_id_idx` (`building_id`),
  CONSTRAINT `game_citizens_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `game_citizens_building_id_fkey` FOREIGN KEY (`building_id`) REFERENCES `game_buildings` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `game_requests` (
  `user_id` CHAR(32) NOT NULL,
  `key_hash` CHAR(64) NOT NULL,
  `scope` VARCHAR(32) NOT NULL,
  `fingerprint` CHAR(64) NOT NULL,
  `result` JSON NULL,
  `created_at` DATETIME(3) NOT NULL,
  `receipt_expires_at` DATETIME(3) NULL,
  PRIMARY KEY (`user_id`, `key_hash`),
  INDEX `game_requests_receipt_expires_at_idx` (`receipt_expires_at`),
  CONSTRAINT `game_requests_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
