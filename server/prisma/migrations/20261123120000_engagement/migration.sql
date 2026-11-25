CREATE TABLE IF NOT EXISTS `engagement_control` (
  `id` INTEGER NOT NULL, `started_at` DATETIME(3) NULL,
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
INSERT IGNORE INTO `engagement_control` (`id`) VALUES (1);

CREATE TABLE IF NOT EXISTS `points_accounts` (
  `user_id` CHAR(32) NOT NULL, `balance` BIGINT NOT NULL DEFAULT 0,
  `reserved` BIGINT NOT NULL DEFAULT 0, `version` INTEGER NOT NULL DEFAULT 0,
  `sequence` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (`user_id`),
  CONSTRAINT `points_accounts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `points_accounts_nonnegative` CHECK (`reserved` >= 0 AND `balance` >= `reserved` AND `sequence` >= 0 AND `version` >= 0)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `point_entries` (
  `id` CHAR(32) NOT NULL, `user_id` CHAR(32) NOT NULL, `sequence` BIGINT NOT NULL,
  `reward_key` VARCHAR(100) NOT NULL, `reason` VARCHAR(24) NOT NULL,
  `business_day` DATE NOT NULL, `rules_version` VARCHAR(24) NOT NULL,
  `delta` BIGINT NOT NULL, `balance_after` BIGINT NOT NULL, `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`), UNIQUE INDEX `point_entries_user_id_reward_key_key` (`user_id`, `reward_key`),
  UNIQUE INDEX `point_entries_user_id_sequence_key` (`user_id`, `sequence`),
  INDEX `point_entries_user_id_business_day_reason_idx` (`user_id`, `business_day`, `reason`),
  CONSTRAINT `point_entries_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `point_entries_values` CHECK (`delta` <> 0 AND `balance_after` >= 0 AND `sequence` > 0)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `point_requests` (
  `user_id` CHAR(32) NOT NULL, `key_hash` CHAR(64) NOT NULL, `fingerprint` CHAR(64) NOT NULL, `result` JSON NOT NULL,
  PRIMARY KEY (`user_id`, `key_hash`),
  CONSTRAINT `point_requests_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `activity_days` (
  `user_id` CHAR(32) NOT NULL, `business_day` DATE NOT NULL, `rules_version` VARCHAR(24) NOT NULL,
  PRIMARY KEY (`user_id`, `business_day`),
  CONSTRAINT `activity_days_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `engagement_events` (
  `id` CHAR(32) NOT NULL, `user_id` CHAR(32) NOT NULL, `kind` VARCHAR(16) NOT NULL,
  `source_id` CHAR(32) NOT NULL, `business_day` DATE NOT NULL,
  `rules_version` VARCHAR(24) NOT NULL DEFAULT 'points-v1',
  `created_at` DATETIME(3) NOT NULL, `processed_at` DATETIME(3) NULL, `next_attempt_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`), UNIQUE INDEX `engagement_events_user_id_kind_source_id_key` (`user_id`, `kind`, `source_id`),
  INDEX `engagement_events_processed_at_next_attempt_at_created_at_idx` (`processed_at`, `next_attempt_at`, `created_at`),
  CONSTRAINT `engagement_events_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `point_reservations` (
  `user_id` CHAR(32) NOT NULL, `operation_id` CHAR(32) NOT NULL, `business_day` DATE NOT NULL,
  `amount` BIGINT NOT NULL, `state` VARCHAR(16) NOT NULL, `expires_at` DATETIME(3) NOT NULL,
  `rules_version` VARCHAR(24) NOT NULL DEFAULT 'points-v1',
  PRIMARY KEY (`user_id`, `operation_id`), INDEX `point_reservations_state_expires_at_idx` (`state`, `expires_at`),
  CONSTRAINT `point_reservations_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `point_reservations_values` CHECK (`amount` > 0 AND `state` IN ('pending', 'settled', 'released'))
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
