CREATE TABLE IF NOT EXISTS `game_control` (
  `id` INTEGER NOT NULL,
  `started_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `game_campuses` (
  `user_id` CHAR(32) NOT NULL,
  `rules_version` VARCHAR(24) NOT NULL,
  `season` CHAR(7) NOT NULL,
  `coins` BIGINT NOT NULL DEFAULT 0,
  `vault_milli` BIGINT NOT NULL DEFAULT 0,
  `settled_at` DATETIME(3) NOT NULL,
  `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`user_id`),
  CONSTRAINT `game_campuses_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `game_buildings` (
  `id` CHAR(32) NOT NULL,
  `user_id` CHAR(32) NOT NULL,
  `family` VARCHAR(16) NOT NULL,
  `level` TINYINT NOT NULL,
  `tile_x` TINYINT NOT NULL,
  `tile_y` TINYINT NOT NULL,
  `source_entry_id` CHAR(32) NULL,
  `created_at` DATETIME(3) NOT NULL,
  UNIQUE INDEX `game_buildings_user_id_tile_x_tile_y_key` (`user_id`, `tile_x`, `tile_y`),
  UNIQUE INDEX `game_buildings_user_id_source_entry_id_key` (`user_id`, `source_entry_id`),
  PRIMARY KEY (`id`),
  CONSTRAINT `game_buildings_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `game_build_sources` (
  `user_id` CHAR(32) NOT NULL,
  `entry_id` CHAR(32) NOT NULL,
  `business_day` DATE NOT NULL,
  `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`user_id`, `entry_id`),
  CONSTRAINT `game_build_sources_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `game_daily_quotas` (
  `user_id` CHAR(32) NOT NULL,
  `business_day` DATE NOT NULL,
  `used` TINYINT NOT NULL,
  PRIMARY KEY (`user_id`, `business_day`),
  CONSTRAINT `game_daily_quotas_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
