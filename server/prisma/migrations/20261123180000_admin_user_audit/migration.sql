CREATE TABLE IF NOT EXISTS `admin_user_audits` (
  `id` CHAR(32) NOT NULL,
  `actor_id` CHAR(32) NOT NULL,
  `target_id` CHAR(32) NOT NULL,
  `key_hash` CHAR(64) NOT NULL,
  `fingerprint` CHAR(64) NOT NULL,
  `operation` VARCHAR(16) NOT NULL,
  `changed_fields` VARCHAR(64) NULL,
  `enabled` BOOLEAN NULL,
  `version` INTEGER NOT NULL,
  `announcement_id` CHAR(32) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `admin_user_audits_actor_id_key_hash_key` (`actor_id`, `key_hash`),
  INDEX `admin_user_audits_target_id_created_at_id_idx` (`target_id`, `created_at`, `id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
