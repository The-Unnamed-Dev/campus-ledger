CREATE TABLE IF NOT EXISTS `reminder_preferences` (
  `user_id` CHAR(32) NOT NULL,
  `daily_ledger_enabled` BOOLEAN NOT NULL DEFAULT false,
  `budget_enabled` BOOLEAN NOT NULL DEFAULT true,
  `subscription_enabled` BOOLEAN NOT NULL DEFAULT true,
  `planned_expense_enabled` BOOLEAN NOT NULL DEFAULT true,
  `custom_budget_percent` SMALLINT UNSIGNED NULL,
  `version` INTEGER NOT NULL,
  PRIMARY KEY (`user_id`),
  CONSTRAINT `reminder_preferences_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `reminder_events` (
  `id` CHAR(32) NOT NULL,
  `user_id` CHAR(32) NOT NULL,
  `reminder_group` ENUM('week_budget', 'month_budget', 'subscription', 'planned_expense') NOT NULL,
  `source_key_hash` CHAR(64) NOT NULL,
  `title` VARCHAR(120) NOT NULL,
  `detail` VARCHAR(280) NOT NULL,
  `budget_percent` SMALLINT UNSIGNED NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `confirmed_at` DATETIME(3) NULL,
  UNIQUE INDEX `reminder_events_user_id_reminder_group_source_key_hash_key` (`user_id`, `reminder_group`, `source_key_hash`),
  INDEX `reminder_events_user_id_reminder_group_confirmed_at_create_idx` (`user_id`, `reminder_group`, `confirmed_at`, `created_at`, `id`),
  PRIMARY KEY (`id`),
  CONSTRAINT `reminder_events_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `reminder_deferrals` (
  `user_id` CHAR(32) NOT NULL,
  `reminder_group` ENUM('week_budget', 'month_budget', 'subscription', 'planned_expense') NOT NULL,
  `business_day` CHAR(10) NOT NULL,
  PRIMARY KEY (`user_id`, `reminder_group`),
  CONSTRAINT `reminder_deferrals_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
