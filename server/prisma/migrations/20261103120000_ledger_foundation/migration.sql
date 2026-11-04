-- Expand-only migration for #46. Existing account/category services do not reference these tables.
CREATE TABLE `ledger_entries` (
    `id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `amount_minor` BIGINT NOT NULL,
    `direction` ENUM('income', 'expense') NOT NULL,
    `category_id` CHAR(32) NULL,
    `occurred_on` DATE NOT NULL,
    `note` VARCHAR(2000) NULL,
    `version` INTEGER NOT NULL DEFAULT 1,
    `created_at` DATETIME(3) NOT NULL,
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ledger_entries_user_id_occurred_on_id_idx`(`user_id`, `occurred_on`, `id`),
    INDEX `ledger_entries_category_id_user_id_direction_idx`(`category_id`, `user_id`, `direction`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE `ledger_requests` (
    `id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `operation` VARCHAR(32) NOT NULL,
    `key_hash` CHAR(64) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `state` ENUM('pending', 'succeeded') NOT NULL DEFAULT 'pending',
    `owner_token` CHAR(32) NOT NULL,
    `lease_until` DATETIME(3) NOT NULL,
    `entry_id` CHAR(32) NULL,
    `result` JSON NULL,
    `created_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ledger_requests_user_id_operation_key_hash_key`(`user_id`, `operation`, `key_hash`),
    INDEX `ledger_requests_entry_id_idx`(`entry_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE `ledger_audits` (
    `id` CHAR(32) NOT NULL,
    `entry_id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `operation` ENUM('create') NOT NULL,
    `source` VARCHAR(32) NOT NULL,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `ledger_audits_entry_id_created_at_idx`(`entry_id`, `created_at`),
    INDEX `ledger_audits_user_id_created_at_idx`(`user_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

ALTER TABLE `ledger_entries` ADD CONSTRAINT `ledger_entries_user_id_fkey`
  FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `ledger_entries` ADD CONSTRAINT `ledger_entries_category_id_user_id_direction_fkey`
  FOREIGN KEY (`category_id`, `user_id`, `direction`) REFERENCES `categories`(`id`, `user_id`, `direction`)
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `ledger_requests` ADD CONSTRAINT `ledger_requests_user_id_fkey`
  FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `ledger_requests` ADD CONSTRAINT `ledger_requests_entry_id_fkey`
  FOREIGN KEY (`entry_id`) REFERENCES `ledger_entries`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `ledger_audits` ADD CONSTRAINT `ledger_audits_entry_id_fkey`
  FOREIGN KEY (`entry_id`) REFERENCES `ledger_entries`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `ledger_audits` ADD CONSTRAINT `ledger_audits_user_id_fkey`
  FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
