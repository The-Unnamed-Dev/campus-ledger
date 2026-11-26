-- #103: renewal occurrences move to their own table so a service version released before
-- the contract keeps running on the same schema without seeing or confirming them.

CREATE TABLE IF NOT EXISTS `subscription_reminder_events` (
  `id` CHAR(32) NOT NULL,
  `user_id` CHAR(32) NOT NULL,
  `subscription_id` CHAR(32) NOT NULL,
  `period_on` DATE NOT NULL,
  `title` VARCHAR(120) NOT NULL,
  `detail` VARCHAR(280) NOT NULL,
  `confirmed_at` DATETIME(3) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `subscription_reminder_events_period_key` (`user_id`, `subscription_id`, `period_on`),
  INDEX `subscription_reminder_events_pending_idx` (`user_id`, `confirmed_at`, `created_at`, `id`),
  CONSTRAINT `subscription_reminder_events_user_id_fkey`
    FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `subscription_reminder_events_subscription_id_fkey`
    FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- Every statement below is guarded so the script is re-entrant after a partial failure.
SET @add_renewal_day = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE `subscriptions` ADD COLUMN `renewal_day` SMALLINT UNSIGNED NULL AFTER `next_renewal_on`',
    'DO 0')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscriptions' AND COLUMN_NAME = 'renewal_day');
PREPARE stmt FROM @add_renewal_day;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @add_last_confirmed = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE `subscriptions` ADD COLUMN `last_confirmed_on` DATE NULL AFTER `version`',
    'DO 0')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscriptions' AND COLUMN_NAME = 'last_confirmed_on');
PREPARE stmt FROM @add_last_confirmed;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @add_create_request_hash = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE `subscriptions` ADD COLUMN `create_request_hash` CHAR(64) NULL AFTER `last_confirmed_on`',
    'DO 0')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscriptions' AND COLUMN_NAME = 'create_request_hash');
PREPARE stmt FROM @add_create_request_hash;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @add_create_snapshot = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE `subscriptions` ADD COLUMN `create_snapshot` TEXT NULL AFTER `create_request_hash`',
    'DO 0')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscriptions' AND COLUMN_NAME = 'create_snapshot');
PREPARE stmt FROM @add_create_snapshot;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @add_last_write_version = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE `subscriptions` ADD COLUMN `last_write_version` INTEGER NULL AFTER `create_snapshot`',
    'DO 0')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscriptions' AND COLUMN_NAME = 'last_write_version');
PREPARE stmt FROM @add_last_write_version;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @add_last_write_hash = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE `subscriptions` ADD COLUMN `last_write_hash` CHAR(64) NULL AFTER `last_write_version`',
    'DO 0')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscriptions' AND COLUMN_NAME = 'last_write_hash');
PREPARE stmt FROM @add_last_write_hash;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Rows created before this migration keep the day they already renew on.
UPDATE `subscriptions` SET `renewal_day` = DAY(`next_renewal_on`) WHERE `renewal_day` IS NULL;

-- The per-row column is replaced by the isolated table above; no released version reads it.
SET @drop_subscription_idx = (
  SELECT IF(COUNT(*) > 0, 'ALTER TABLE `reminder_events` DROP INDEX `reminder_events_subscription_pending_idx`', 'DO 0')
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reminder_events'
    AND INDEX_NAME = 'reminder_events_subscription_pending_idx');
PREPARE stmt FROM @drop_subscription_idx;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @drop_subscription_col = (
  SELECT IF(COUNT(*) > 0, 'ALTER TABLE `reminder_events` DROP COLUMN `subscription_id`', 'DO 0')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reminder_events' AND COLUMN_NAME = 'subscription_id');
PREPARE stmt FROM @drop_subscription_col;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
