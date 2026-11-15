-- #68: additive merchant alias storage. Existing rows and operations keep NULL alias columns.
ALTER TABLE `import_rows`
  ADD COLUMN `alias_key` CHAR(64) NULL,
  ADD COLUMN `alias_merchant` VARCHAR(400) NULL,
  ADD COLUMN `alias_version` INT NULL,
  ADD CONSTRAINT `import_rows_alias_check` CHECK ((`alias_merchant` IS NULL AND `alias_version` IS NULL)
    OR (`alias_merchant` IS NOT NULL AND `alias_version` IS NOT NULL AND `alias_version` >= 1 AND `alias_key` IS NOT NULL));

ALTER TABLE `import_operations`
  ADD COLUMN `alias_outcome` VARCHAR(16) NULL,
  ADD COLUMN `alias_version` INT NULL,
  ADD CONSTRAINT `import_operations_alias_check` CHECK ((`alias_outcome` IS NULL AND `alias_version` IS NULL)
    OR (`alias_outcome` IS NOT NULL AND `alias_outcome` IN ('created', 'replaced', 'unchanged') AND `alias_version` IS NOT NULL AND `alias_version` >= 1));

-- One alias per user, source type and normalized raw merchant digest. The key serializes concurrent saves.
CREATE TABLE `import_merchant_aliases` (
  `user_id` CHAR(32) NOT NULL, `source_type` VARCHAR(16) NOT NULL, `alias_key` CHAR(64) NOT NULL,
  `merchant` VARCHAR(400) NOT NULL, `version` INT NOT NULL,
  `created_at` DATETIME(3) NOT NULL, `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`user_id`, `source_type`, `alias_key`),
  CONSTRAINT `import_merchant_aliases_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `import_merchant_aliases_check` CHECK (`version` >= 1 AND `merchant` <> '')
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
