CREATE TABLE IF NOT EXISTS `phone_auth_bindings` (
    `user_id` CHAR(32) NOT NULL,
    `phone` VARCHAR(15) NOT NULL,
    `verified_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `phone_auth_bindings_phone_key`(`phone`),
    PRIMARY KEY (`user_id`),
    CONSTRAINT `phone_auth_bindings_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `phone_auth_challenges` (
    `id` CHAR(32) NOT NULL,
    `purpose` VARCHAR(24) NOT NULL,
    `account` VARCHAR(32) NOT NULL,
    `phone` VARCHAR(15) NOT NULL,
    `user_id` CHAR(32) NULL,
    `session_id` CHAR(32) NULL,
    `security_version` INTEGER NULL,
    `new_phone` VARCHAR(15) NULL,
    `parent_id` CHAR(32) NULL,
    `key_id` VARCHAR(32) NOT NULL,
    `secret_digest` CHAR(64) NOT NULL,
    `state` ENUM('pending', 'active', 'consumed', 'superseded', 'failed', 'locked') NOT NULL DEFAULT 'pending',
    `failed_attempts` INTEGER NOT NULL DEFAULT 0,
    `expires_at` DATETIME(3) NOT NULL,
    `activation_deadline` DATETIME(3) NOT NULL,
    `consumed_at` DATETIME(3) NULL,

    INDEX `phone_auth_challenges_phone_purpose_state_idx`(`phone`, `purpose`, `state`),
    INDEX `phone_auth_challenges_user_id_state_idx`(`user_id`, `state`),
    INDEX `phone_auth_challenges_expires_at_idx`(`expires_at`),
    PRIMARY KEY (`id`),
    CONSTRAINT `phone_auth_challenges_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
