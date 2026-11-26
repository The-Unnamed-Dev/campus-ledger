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

-- Nullable so existing reminder rows stay valid and old services can insert without it.
ALTER TABLE `reminder_events`
  ADD COLUMN `subscription_id` CHAR(32) NULL,
  ADD INDEX `reminder_events_subscription_pending_idx` (`subscription_id`, `confirmed_at`);

-- Existing rows read the same default as a fresh account; old services ignore the column.
ALTER TABLE `reminder_preferences`
  ADD COLUMN `subscription_lead_days` SMALLINT UNSIGNED NOT NULL DEFAULT 3;
