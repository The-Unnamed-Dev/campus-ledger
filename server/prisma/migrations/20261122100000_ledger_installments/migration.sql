CREATE TABLE IF NOT EXISTS `ledger_installment_batches` (
    `id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `request_id` CHAR(32) NOT NULL,
    `period_count` INT NOT NULL,
    `algorithm_version` INT NOT NULL,
    `created_at` DATETIME(3) NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `ledger_installment_batches_request_id_key` (`request_id`),
    UNIQUE KEY `ledger_installment_batches_id_owner_count_key` (`id`, `user_id`, `period_count`),
    CONSTRAINT `ledger_installment_batches_count_check` CHECK (`period_count` BETWEEN 2 AND 36),
    CONSTRAINT `ledger_installment_batches_request_id_fkey`
        FOREIGN KEY (`request_id`) REFERENCES `ledger_requests` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `ledger_installment_periods` (
    `batch_id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `period_index` INT NOT NULL,
    `period_count` INT NOT NULL,
    `original_entry_id` CHAR(32) NOT NULL,
    PRIMARY KEY (`batch_id`, `period_index`),
    UNIQUE KEY `ledger_installment_periods_owner_entry_key` (`user_id`, `original_entry_id`),
    KEY `ledger_installment_periods_batch_owner_count_idx` (`batch_id`, `user_id`, `period_count`),
    CONSTRAINT `ledger_installment_periods_index_check` CHECK (`period_index` BETWEEN 1 AND `period_count`),
    CONSTRAINT `ledger_installment_periods_batch_owner_count_fkey`
        FOREIGN KEY (`batch_id`, `user_id`, `period_count`)
        REFERENCES `ledger_installment_batches` (`id`, `user_id`, `period_count`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
