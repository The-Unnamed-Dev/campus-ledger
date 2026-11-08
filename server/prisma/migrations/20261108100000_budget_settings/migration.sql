-- #58: additive tables only. Previous services can continue using existing tables.
CREATE TABLE `budgets` (
    `user_id` CHAR(32) NOT NULL,
    `period` ENUM('week','month') NOT NULL,
    `start_on` DATE NOT NULL,
    `amount_minor` BIGINT NOT NULL,
    `version` INT NOT NULL,
    PRIMARY KEY (`user_id`, `period`, `start_on`),
    CONSTRAINT `budgets_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT `budgets_amount_chk` CHECK (`amount_minor` BETWEEN 0 AND 999999999999),
    CONSTRAINT `budgets_version_chk` CHECK (`version` >= 1)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE `budget_operations` (
    `user_id` CHAR(32) NOT NULL,
    `key_hash` CHAR(64) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `period` ENUM('week','month') NOT NULL,
    `start_on` DATE NOT NULL,
    `version` INT NOT NULL,
    `source` VARCHAR(16) NOT NULL,
    `created_at` DATETIME(3) NOT NULL,
    `receipt_amount_minor` BIGINT NULL,
    `receipt_expires_at` DATETIME(3) NULL,
    PRIMARY KEY (`user_id`, `key_hash`),
    INDEX `budget_operations_budget_idx` (`user_id`, `period`, `start_on`),
    INDEX `budget_operations_receipt_expiry_idx` (`receipt_expires_at`),
    CONSTRAINT `budget_operations_budget_fkey` FOREIGN KEY (`user_id`, `period`, `start_on`)
      REFERENCES `budgets`(`user_id`, `period`, `start_on`) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT `budget_operations_receipt_chk` CHECK (
      (`receipt_amount_minor` IS NULL AND `receipt_expires_at` IS NULL) OR
      (`receipt_amount_minor` IS NOT NULL AND `receipt_amount_minor` BETWEEN 0 AND 999999999999 AND `receipt_expires_at` IS NOT NULL)
    ),
    CONSTRAINT `budget_operations_version_chk` CHECK (`version` >= 1)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
