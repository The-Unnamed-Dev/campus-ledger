CREATE TABLE IF NOT EXISTS `game_seasons` (
  `user_id` CHAR(32) NOT NULL,
  `season` CHAR(7) NOT NULL,
  `buildings` JSON NOT NULL,
  `level_counts` JSON NOT NULL,
  `building_count` TINYINT UNSIGNED NOT NULL,
  `highest_level` TINYINT UNSIGNED NOT NULL,
  `score` SMALLINT UNSIGNED NOT NULL,
  `building_coins` INT UNSIGNED NOT NULL,
  `vault_coins` INT UNSIGNED NOT NULL,
  `budget_met` BOOLEAN NOT NULL,
  `points_reward` TINYINT UNSIGNED NOT NULL,
  `points_granted_at` DATETIME(3) NULL,
  `settled_at` DATETIME(3) NOT NULL,
  INDEX `game_seasons_pending_idx` (`user_id`, `points_granted_at`, `season`),
  PRIMARY KEY (`user_id`, `season`),
  CONSTRAINT `game_seasons_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
