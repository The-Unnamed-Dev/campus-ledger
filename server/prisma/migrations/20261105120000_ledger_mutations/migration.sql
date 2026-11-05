-- #49: Expand-only migration. Adds merchant to ledger_entries, creates ledger_tombstones
-- (with original_entry_id for traceability §2.13/§8.1.9), extends ledger_audits/requests.

-- Step 1: Add merchant column to ledger_entries (nullable, no existing data to touch).
ALTER TABLE `ledger_entries`
    ADD COLUMN `merchant` VARCHAR(400) NULL AFTER `note`;

-- Step 2: Create tombstone table.
-- original_entry_id preserves the stable entry identity after hard-delete (§2.13/§8.1.9).
-- UNIQUE KEY(id, user_id) is required so audits and requests can reference it with a
-- composite FK that also enforces user attribution consistency.
CREATE TABLE `ledger_tombstones` (
    `id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `original_entry_id` CHAR(32) NOT NULL,
    `deleted_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`),
    UNIQUE KEY `ledger_tombstones_id_user_id_uk` (`id`, `user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

ALTER TABLE `ledger_tombstones` ADD CONSTRAINT `ledger_tombstones_user_id_restrict_fkey`
    FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Step 3a: Extend the audit operation enum and add tombstone_id column BEFORE making
-- entry_id nullable — this avoids a window where both columns could simultaneously be NULL.
ALTER TABLE `ledger_audits`
    ADD COLUMN `tombstone_id` CHAR(32) NULL AFTER `entry_id`,
    MODIFY COLUMN `operation` ENUM('create', 'edit', 'delete') NOT NULL,
    ADD INDEX `ledger_audits_tombstone_id_created_at_idx`(`tombstone_id`, `created_at`);

-- Step 3b: Add composite tombstone FK (tombstone_id, user_id) while entry_id is still NOT NULL.
-- The composite key enforces that the user_id on the audit always matches the tombstone owner,
-- preventing cross-user tombstone linkage even under a buggy write path.
ALTER TABLE `ledger_audits` ADD CONSTRAINT `ledger_audits_tombstone_id_user_id_fkey`
    FOREIGN KEY (`tombstone_id`, `user_id`) REFERENCES `ledger_tombstones`(`id`, `user_id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Step 3c: Now make entry_id nullable, adding a CHECK constraint in the same statement.
-- XOR semantics: exactly one of entry_id / tombstone_id must be non-null per audit row,
-- preventing both double-null (orphaned audit) and double-non-null (ambiguous object link).
ALTER TABLE `ledger_audits`
    MODIFY COLUMN `entry_id` CHAR(32) NULL,
    ADD CONSTRAINT `ledger_audits_object_required_chk`
    CHECK ((`entry_id` IS NOT NULL AND `tombstone_id` IS NULL) OR (`entry_id` IS NULL AND `tombstone_id` IS NOT NULL));

-- Step 4: Add tombstone_id and result_version to ledger_requests.
-- result_version survives receipt cleanup (§7.2.8): stores the entry version produced by an
-- edit so the original result can be reconstructed without retaining the full response body.
-- It uses the same INT range as ledger_entries.version so a legal edit can never overflow it.
-- The created_at index keeps the periodic receipt cleanup (§7.2.6) a bounded range scan.
ALTER TABLE `ledger_requests`
    ADD COLUMN `tombstone_id` CHAR(32) NULL AFTER `entry_id`,
    ADD COLUMN `result_version` INT NULL AFTER `result`,
    ADD INDEX `ledger_requests_tombstone_id_idx`(`tombstone_id`),
    ADD INDEX `ledger_requests_created_at_idx`(`created_at`);

ALTER TABLE `ledger_requests` ADD CONSTRAINT `ledger_requests_tombstone_id_user_id_fkey`
    FOREIGN KEY (`tombstone_id`, `user_id`) REFERENCES `ledger_tombstones`(`id`, `user_id`) ON DELETE RESTRICT ON UPDATE RESTRICT;
