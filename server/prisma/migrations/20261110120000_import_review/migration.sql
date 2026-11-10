-- #66: additive review state and source evidence. Existing rows keep NULL review state (not reviewable).
ALTER TABLE `import_rows`
  ADD COLUMN `source_key` CHAR(64) NULL,
  ADD COLUMN `duplicate` VARCHAR(16) NULL,
  ADD COLUMN `duplicate_of` INT NULL,
  ADD COLUMN `duplicate_override` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `decision` VARCHAR(8) NULL,
  ADD COLUMN `corrections` JSON NULL,
  ADD CONSTRAINT `import_rows_duplicate_check` CHECK (`duplicate` IS NULL OR `duplicate` IN ('in_file', 'history')),
  ADD CONSTRAINT `import_rows_decision_check` CHECK (`decision` IS NULL OR `decision` IN ('include', 'skip'));

CREATE TABLE `import_source_evidences` (
  `id` CHAR(32) NOT NULL, `user_id` CHAR(32) NOT NULL,
  `source_type` VARCHAR(16) NOT NULL, `source_key` CHAR(64) NOT NULL,
  `occurrence` INT NOT NULL, `entry_id` CHAR(32) NOT NULL, `batch_id` CHAR(32) NOT NULL,
  `override` BOOLEAN NOT NULL, `created_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `import_source_evidences_entry_id_key` (`entry_id`),
  UNIQUE KEY `import_source_evidences_source_occurrence_key` (`user_id`, `source_type`, `source_key`, `occurrence`),
  KEY `import_source_evidences_batch_id_user_id_idx` (`batch_id`, `user_id`),
  CONSTRAINT `import_source_evidences_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `import_source_evidences_batch_id_user_id_fkey` FOREIGN KEY (`batch_id`, `user_id`) REFERENCES `import_batches` (`id`, `user_id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `import_source_evidences_occurrence_check` CHECK ((`occurrence` = 0 AND `override` = false) OR (`occurrence` > 0 AND `override` = true))
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin
;
