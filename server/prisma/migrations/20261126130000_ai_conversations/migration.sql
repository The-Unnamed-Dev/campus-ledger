
CREATE TABLE IF NOT EXISTS `ai_conversations` (
  `id` CHAR(32) NOT NULL,
  `user_id` CHAR(32) NOT NULL,
  `session_id` CHAR(32) NOT NULL,
  `foreground_revision` CHAR(64) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `ai_conversations_user_scope_key` (`user_id`, `session_id`, `foreground_revision`),
  INDEX `ai_conversations_user_created_idx` (`user_id`, `created_at`, `id`),
  CONSTRAINT `ai_conversations_user_id_fkey` FOREIGN KEY (`user_id`)
    REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `ai_question_operations` (
  `id` CHAR(32) NOT NULL,
  `conversation_id` CHAR(32) NOT NULL,
  `operation_key` VARCHAR(36) NOT NULL,
  `position` INTEGER UNSIGNED NOT NULL,
  `question` TEXT NOT NULL,
  `start_on` CHAR(10) NULL,
  `end_on` CHAR(10) NULL,
  `state` ENUM('preparing', 'sending', 'succeeded', 'failed', 'cancelled', 'unknown') NOT NULL,
  `reason` VARCHAR(32) NULL,
  `created_at` DATETIME(3) NOT NULL,
  `expires_at` DATETIME(3) NOT NULL,
  `completed_at` DATETIME(3) NULL,
  `answer` MEDIUMTEXT NULL,
  `consent_revision` CHAR(64) NULL,
  `business_month` CHAR(7) NULL,
  `authorized_years` JSON NULL,
  `provider_id` VARCHAR(32) NULL,
  `model_name` VARCHAR(64) NULL,
  `config_version` VARCHAR(40) NULL,
  `send_claimed_at` DATETIME(3) NULL,
  `input_tokens` INTEGER UNSIGNED NULL,
  `output_tokens` INTEGER UNSIGNED NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `ai_question_operations_key` (`conversation_id`, `operation_key`),
  UNIQUE INDEX `ai_question_operations_position` (`conversation_id`, `position`),
  INDEX `ai_question_operations_active` (`conversation_id`, `state`, `expires_at`),
  CONSTRAINT `ai_question_operations_conversation_id_fkey` FOREIGN KEY (`conversation_id`)
    REFERENCES `ai_conversations` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
