CREATE TABLE IF NOT EXISTS `ai_model_budgets` (
  `environment` VARCHAR(16) NOT NULL,
  `last_slot` TINYINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (`environment`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `ai_model_calls` (
  `operation_id` CHAR(32) NOT NULL,
  `environment` VARCHAR(16) NOT NULL,
  `model` VARCHAR(64) NOT NULL,
  `provider` VARCHAR(32) NOT NULL,
  `scope` VARCHAR(24) NOT NULL,
  `budget_day` CHAR(10) NOT NULL,
  `slot` TINYINT UNSIGNED NOT NULL,
  `credential_lease_key` CHAR(64) NOT NULL,
  `claimed_at` DATETIME(3) NOT NULL,
  `lease_until` DATETIME(3) NOT NULL,
  `dispatch` ENUM('possible', 'sent', 'not_sent') NOT NULL,
  `usage_status` ENUM('complete', 'missing', 'invalid') NULL,
  `input_tokens` INTEGER UNSIGNED NULL,
  `cached_input_tokens` INTEGER UNSIGNED NULL,
  `output_tokens` INTEGER UNSIGNED NULL,
  `quote_points` BIGINT NULL,
  `price_version` VARCHAR(64) NOT NULL,
  `quote_cached` INTEGER UNSIGNED NOT NULL,
  `quote_uncached` INTEGER UNSIGNED NOT NULL,
  `quote_output` INTEGER UNSIGNED NOT NULL,
  `cost_cached` INTEGER UNSIGNED NOT NULL,
  `cost_uncached` INTEGER UNSIGNED NOT NULL,
  `cost_output` INTEGER UNSIGNED NOT NULL,
  `estimated_cost` BIGINT NULL,
  `budget_charge` BIGINT NOT NULL,
  `observed_at` DATETIME(3) NULL,
  PRIMARY KEY (`operation_id`),
  INDEX `ai_model_calls_budget_idx` (`environment`, `budget_day`),
  INDEX `ai_model_calls_lease_idx` (`environment`, `lease_until`, `slot`),
  INDEX `ai_model_calls_report_idx` (`environment`, `claimed_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
