-- #103: registered subscriptions and their renewal reminders.
CREATE TABLE IF NOT EXISTS `subscriptions` (
  `id` CHAR(32) NOT NULL,
  `user_id` CHAR(32) NOT NULL,
  `name` VARCHAR(60) NOT NULL,
  `amount_minor` BIGINT NOT NULL,
  `cycle` ENUM('monthly', 'quarterly', 'yearly') NOT NULL,
  `next_renewal_on` DATE NOT NULL,
  `lead_days` SMALLINT UNSIGNED NULL,
  `note` VARCHAR(120) NULL,
  `enabled` BOOLEAN NOT NULL DEFAULT true,
  `version` INTEGER NOT NULL,
  `canceled_at` DATETIME(3) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  INDEX `subscriptions_user_enabled_renewal_idx` (`user_id`, `enabled`, `next_renewal_on`),
  CONSTRAINT `subscriptions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- Every statement below is guarded: a run interrupted after the first column can be
-- replayed without hitting 1060 Duplicate column and without skipping the rest.
-- The column and index are dropped again in 20261126180000_subscription_occurrences,
-- but they are kept here so a database that already stopped halfway converges too.

SET @add_event_subscription = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE `reminder_events` ADD COLUMN `subscription_id` CHAR(32) NULL',
    'DO 0')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reminder_events' AND COLUMN_NAME = 'subscription_id');
PREPARE stmt FROM @add_event_subscription;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @add_event_subscription_idx = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE `reminder_events` ADD INDEX `reminder_events_subscription_pending_idx` (`subscription_id`, `confirmed_at`)',
    'DO 0')
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reminder_events'
    AND INDEX_NAME = 'reminder_events_subscription_pending_idx');
PREPARE stmt FROM @add_event_subscription_idx;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Existing rows read the same default as a fresh account; old services ignore the column.
SET @add_pref_lead_days = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE `reminder_preferences` ADD COLUMN `subscription_lead_days` SMALLINT UNSIGNED NOT NULL DEFAULT 3',
    'DO 0')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reminder_preferences'
    AND COLUMN_NAME = 'subscription_lead_days');
PREPARE stmt FROM @add_pref_lead_days;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
