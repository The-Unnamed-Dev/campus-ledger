-- #107 / Spec 15：受控备份、单账户受控导出、细粒度权限与不可篡改审计。
-- 仅新增表，不改动既有用户、会话与账务表，保持旧版本服务兼容。
CREATE TABLE IF NOT EXISTS `admin_backup_permissions` (
  `user_id` CHAR(32) NOT NULL,
  `backup_read` BOOLEAN NOT NULL DEFAULT false,
  `backup_trigger` BOOLEAN NOT NULL DEFAULT false,
  `account_export` BOOLEAN NOT NULL DEFAULT false,
  `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`user_id`),
  CONSTRAINT `admin_backup_permissions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `backup_jobs` (
  `id` CHAR(32) NOT NULL,
  `actor_id` CHAR(32) NOT NULL,
  `key_hash` CHAR(64) NOT NULL,
  `request_digest` CHAR(64) NOT NULL,
  `purpose` VARCHAR(120) NOT NULL,
  `state` VARCHAR(16) NOT NULL,
  `environment` VARCHAR(16) NULL,
  `recovery_point` VARCHAR(64) NULL,
  `artifact_id` CHAR(32) NULL,
  `manifest_digest` CHAR(64) NULL,
  `artifact_digest` CHAR(64) NULL,
  `artifact_bytes` BIGINT UNSIGNED NULL,
  `reason` VARCHAR(48) NULL,
  `created_at` DATETIME(3) NOT NULL,
  `started_at` DATETIME(3) NULL,
  `finished_at` DATETIME(3) NULL,
  `expires_at` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `backup_jobs_artifact_id_key` (`artifact_id`),
  UNIQUE INDEX `backup_jobs_actor_key` (`actor_id`, `key_hash`),
  INDEX `backup_jobs_created_idx` (`created_at`, `id`),
  INDEX `backup_jobs_state_idx` (`state`, `created_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `account_export_jobs` (
  `id` CHAR(32) NOT NULL,
  `actor_id` CHAR(32) NOT NULL,
  `target_user_id` CHAR(32) NOT NULL,
  `key_hash` CHAR(64) NOT NULL,
  `request_digest` CHAR(64) NOT NULL,
  `purpose` VARCHAR(120) NOT NULL,
  `start_on` DATE NOT NULL,
  `end_on` DATE NOT NULL,
  `state` VARCHAR(16) NOT NULL,
  `record_count` INTEGER UNSIGNED NULL,
  `artifact_digest` CHAR(64) NULL,
  `artifact_bytes` BIGINT UNSIGNED NULL,
  `reason` VARCHAR(48) NULL,
  `created_at` DATETIME(3) NOT NULL,
  `finished_at` DATETIME(3) NULL,
  `expires_at` DATETIME(3) NULL,
  `cleaned_at` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `account_export_jobs_actor_key` (`actor_id`, `key_hash`),
  INDEX `account_export_jobs_actor_created_idx` (`actor_id`, `created_at`, `id`),
  INDEX `account_export_jobs_actor_state_idx` (`actor_id`, `state`),
  INDEX `account_export_jobs_expiry_idx` (`state`, `expires_at`, `cleaned_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `backup_export_audits` (
  `id` CHAR(32) NOT NULL,
  `actor_id` CHAR(32) NULL,
  `operator` VARCHAR(64) NOT NULL,
  `target_user_id` CHAR(32) NULL,
  `job_id` CHAR(32) NULL,
  `scope` VARCHAR(24) NOT NULL,
  `action` VARCHAR(32) NOT NULL,
  `purpose` VARCHAR(120) NULL,
  `outcome` VARCHAR(24) NOT NULL,
  `reason` VARCHAR(48) NULL,
  `artifact_digest` CHAR(64) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `backup_export_audits_created_idx` (`created_at`, `id`),
  INDEX `backup_export_audits_actor_idx` (`actor_id`, `created_at`, `id`),
  INDEX `backup_export_audits_scope_idx` (`scope`, `created_at`, `id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
