
CREATE TABLE IF NOT EXISTS `ai_consents` (
  `user_id` CHAR(32) NOT NULL,
  `granted` BOOLEAN NOT NULL,
  `revision` CHAR(64) NOT NULL,
  `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`user_id`),
  CONSTRAINT `ai_consents_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `ai_foreground_scopes` (
  `session_id` CHAR(32) NOT NULL,
  `revision` CHAR(64) NOT NULL,
  `consent_revision` CHAR(64) NOT NULL,
  `active` BOOLEAN NOT NULL,
  `additional_years` JSON NOT NULL,
  PRIMARY KEY (`session_id`),
  CONSTRAINT `ai_foreground_scopes_session_id_fkey` FOREIGN KEY (`session_id`) REFERENCES `auth_sessions` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
