-- Additive import preview staging. Existing tables and data remain unchanged.
CREATE TABLE `import_batches` (
  `id` CHAR(32) NOT NULL, `user_id` CHAR(32) NOT NULL,
  `state` VARCHAR(24) NOT NULL, `version` INT NOT NULL DEFAULT 1,
  `created_at` DATETIME(3) NOT NULL, `expires_at` DATETIME(3) NOT NULL,
  `terminal_at` DATETIME(3) NULL, `cleaned_at` DATETIME(3) NULL, `summary` JSON NULL,
  PRIMARY KEY (`id`), UNIQUE KEY `import_batches_id_user_id_key` (`id`, `user_id`),
  KEY `import_batches_state_expires_at_idx` (`state`, `expires_at`),
  KEY `import_batches_state_terminal_at_idx` (`state`, `terminal_at`),
  KEY `import_batches_state_cleaned_at_expires_at_idx` (`state`, `cleaned_at`, `expires_at`),
  CONSTRAINT `import_batches_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `import_batches_version_check` CHECK (`version` >= 1)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE `import_rows` (
  `batch_id` CHAR(32) NOT NULL, `user_id` CHAR(32) NOT NULL,
  `ordinal` INT NOT NULL, `data` JSON NOT NULL,
  PRIMARY KEY (`batch_id`, `ordinal`),
  CONSTRAINT `import_rows_batch_id_user_id_fkey` FOREIGN KEY (`batch_id`, `user_id`) REFERENCES `import_batches` (`id`, `user_id`) ON DELETE CASCADE ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE `import_operations` (
  `user_id` CHAR(32) NOT NULL, `operation` VARCHAR(16) NOT NULL,
  `key_hash` CHAR(64) NOT NULL, `fingerprint` CHAR(64) NOT NULL,
  `batch_id` CHAR(32) NOT NULL, `result_version` INT NOT NULL,
  PRIMARY KEY (`user_id`, `operation`, `key_hash`),
  KEY `import_operations_batch_id_user_id_idx` (`batch_id`, `user_id`),
  CONSTRAINT `import_operations_batch_id_user_id_fkey` FOREIGN KEY (`batch_id`, `user_id`) REFERENCES `import_batches` (`id`, `user_id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
