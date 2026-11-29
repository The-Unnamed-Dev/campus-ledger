CREATE TABLE IF NOT EXISTS `game_exchanges` (
  `id` CHAR(32) NOT NULL,
  `user_id` CHAR(32) NOT NULL,
  `week_start` DATE NOT NULL,
  `coins` BIGINT NOT NULL,
  `points` TINYINT NOT NULL,
  `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  INDEX `game_exchanges_user_id_week_start_idx` (`user_id`, `week_start`),
  CONSTRAINT `game_exchanges_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
