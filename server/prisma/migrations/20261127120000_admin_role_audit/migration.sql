-- #105：管理员角色授予/收回的审计表。只新增表，不改动既有表与既有行。
CREATE TABLE IF NOT EXISTS `admin_role_audits` (
  `id` CHAR(32) NOT NULL,
  `operator` VARCHAR(64) NOT NULL,
  `target_id` CHAR(32) NOT NULL,
  `target_account` VARCHAR(32) NOT NULL,
  `operation` VARCHAR(16) NOT NULL,
  `previous_role` VARCHAR(16) NOT NULL,
  `role` VARCHAR(16) NOT NULL,
  `security_version` INTEGER NOT NULL,
  `reason` VARCHAR(200) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `admin_role_audits_target_id_created_at_id_idx` (`target_id`, `created_at`, `id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
