-- #57: Add the receipt and its ownership constraint in one atomic InnoDB DDL.
CREATE TABLE `category_mutations` (
    `user_id` CHAR(32) NOT NULL,
    `operation` ENUM('update', 'delete') NOT NULL,
    `key_hash` CHAR(64) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `result` JSON NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`user_id`, `operation`, `key_hash`),
    CONSTRAINT `category_mutations_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
