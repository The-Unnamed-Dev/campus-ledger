-- #104 (US-605): planned expenses occupy their month's budget until converted or canceled.

CREATE TABLE IF NOT EXISTS `planned_expenses` (
  `id` CHAR(32) NOT NULL,
  `user_id` CHAR(32) NOT NULL,
  `name` VARCHAR(60) NOT NULL,
  `amount_minor` BIGINT NOT NULL,
  `category_id` CHAR(32) NULL,
  `planned_on` DATE NOT NULL,
  `note` VARCHAR(120) NULL,
  `status` ENUM('planned', 'converted', 'canceled') NOT NULL DEFAULT 'planned',
  `create_request_hash` CHAR(64) NULL,
  `converted_entry_id` CHAR(32) NULL,
  `converted_at` DATETIME(3) NULL,
  `canceled_at` DATETIME(3) NULL,
  `version` INTEGER NOT NULL DEFAULT 1,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  INDEX `planned_expenses_user_status_planned_idx` (`user_id`, `status`, `planned_on`, `id`),
  INDEX `planned_expenses_user_planned_idx` (`user_id`, `planned_on`, `id`),
  PRIMARY KEY (`id`),
  CONSTRAINT `planned_expenses_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- Occurrences live in their own table, like #103's renewal events: a service released
-- before this contract keeps running on the same schema without seeing or confirming them.
CREATE TABLE IF NOT EXISTS `planned_expense_reminder_events` (
  `id` CHAR(32) NOT NULL,
  `user_id` CHAR(32) NOT NULL,
  `planned_expense_id` CHAR(32) NOT NULL,
  `period_on` DATE NOT NULL,
  `title` VARCHAR(120) NOT NULL,
  `detail` VARCHAR(280) NOT NULL,
  `confirmed_at` DATETIME(3) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `planned_expense_reminder_events_period_key` (`user_id`, `planned_expense_id`, `period_on`),
  INDEX `planned_expense_reminder_events_pending_idx` (`user_id`, `confirmed_at`, `created_at`, `id`),
  CONSTRAINT `planned_expense_reminder_events_user_id_fkey`
    FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `planned_expense_reminder_events_planned_expense_id_fkey`
    FOREIGN KEY (`planned_expense_id`) REFERENCES `planned_expenses` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- MySQL has no ADD COLUMN IF NOT EXISTS. Probe information_schema so a re-run is a no-op.
SET @planned_lead_exists := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'reminder_preferences'
    AND column_name = 'planned_expense_lead_days');
SET @planned_lead_sql := IF(@planned_lead_exists = 0,
  'ALTER TABLE `reminder_preferences` ADD COLUMN `planned_expense_lead_days` SMALLINT UNSIGNED NOT NULL DEFAULT 3',
  'DO 0');
PREPARE planned_lead_stmt FROM @planned_lead_sql;
EXECUTE planned_lead_stmt;
DEALLOCATE PREPARE planned_lead_stmt;
