-- #49: Expand-only migration. Adds merchant to ledger_entries, creates ledger_tombstones,
-- makes ledger_audits.entry_id nullable, adds tombstone_id to audits and requests, and extends
-- LedgerAuditOperation with 'edit' and 'delete'.

-- Step 1: Add merchant column to ledger_entries (nullable, no existing data to touch).
ALTER TABLE `ledger_entries`
    ADD COLUMN `merchant` VARCHAR(400) NULL AFTER `note`;

-- Step 2: Create the tombstone table (minimal: id, user attribution, deleted timestamp).
CREATE TABLE `ledger_tombstones` (
    `id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `deleted_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

ALTER TABLE `ledger_tombstones` ADD CONSTRAINT `ledger_tombstones_user_id_restrict_fkey`
    FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Step 3: Extend the audit operation enum and modify the audits table.
-- Make entry_id nullable (audit rows transferred to tombstone on delete),
-- add tombstone_id column, extend the enum.
ALTER TABLE `ledger_audits`
    MODIFY COLUMN `entry_id` CHAR(32) NULL,
    ADD COLUMN `tombstone_id` CHAR(32) NULL AFTER `entry_id`,
    MODIFY COLUMN `operation` ENUM('create', 'edit', 'delete') NOT NULL,
    ADD INDEX `ledger_audits_tombstone_id_created_at_idx`(`tombstone_id`, `created_at`);

-- The existing entry_id FK allows NULL from MySQL's perspective (FK only enforces non-NULL values).
-- The tombstone_id FK provides user attribution after entry deletion.
ALTER TABLE `ledger_audits` ADD CONSTRAINT `ledger_audits_tombstone_id_restrict_fkey`
    FOREIGN KEY (`tombstone_id`) REFERENCES `ledger_tombstones`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Step 4: Add tombstone_id to ledger_requests so create/edit dedup records retain a traceable
-- link to the tombstone after the entry is deleted (§7.2.7 "最小追溯关联").
-- This allows replayed create/edit keys to return IDEMPOTENCY_CONFLICT (409) instead of
-- IDEMPOTENCY_RESULT_UNAVAILABLE (503) when the referenced entry has since been deleted.
ALTER TABLE `ledger_requests`
    ADD COLUMN `tombstone_id` CHAR(32) NULL AFTER `entry_id`,
    ADD INDEX `ledger_requests_tombstone_id_idx`(`tombstone_id`);

ALTER TABLE `ledger_requests` ADD CONSTRAINT `ledger_requests_tombstone_id_restrict_fkey`
    FOREIGN KEY (`tombstone_id`) REFERENCES `ledger_tombstones`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;
