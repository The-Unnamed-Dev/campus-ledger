CREATE TABLE IF NOT EXISTS `ai_credential_pools` (
  `environment` VARCHAR(16) NOT NULL,
  `revision` INTEGER UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (`environment`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `ai_managed_credentials` (
  `environment` VARCHAR(16) NOT NULL,
  `slot` TINYINT UNSIGNED NOT NULL,
  `ciphertext` VARCHAR(512) NOT NULL,
  `fingerprint` CHAR(64) NOT NULL,
  `enabled` BOOLEAN NOT NULL,
  `version` VARCHAR(64) NOT NULL,
  `verified_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`environment`, `slot`),
  UNIQUE INDEX `ai_managed_credentials_identity` (`environment`, `fingerprint`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `ai_credential_operations` (
  `id` CHAR(32) NOT NULL,
  `environment` VARCHAR(16) NOT NULL,
  `actor_id` CHAR(32) NOT NULL,
  `operation_key` VARCHAR(128) NOT NULL,
  `request_digest` CHAR(64) NOT NULL,
  `action` VARCHAR(16) NOT NULL,
  `slot` TINYINT UNSIGNED NULL,
  `state` VARCHAR(16) NOT NULL,
  `reason` VARCHAR(32) NULL,
  `revision` INTEGER UNSIGNED NOT NULL,
  `created_at` DATETIME(3) NOT NULL,
  `expires_at` DATETIME(3) NOT NULL,
  `finished_at` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `ai_credential_operations_key` (`environment`, `actor_id`, `operation_key`),
  INDEX `ai_credential_operations_audit` (`environment`, `created_at`, `id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
