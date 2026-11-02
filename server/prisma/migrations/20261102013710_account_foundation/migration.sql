-- CreateTable
CREATE TABLE `users` (
    `id` CHAR(32) NOT NULL,
    `account` VARCHAR(32) NOT NULL,
    `password_hash` VARCHAR(256) NOT NULL,
    `role` VARCHAR(16) NOT NULL DEFAULT 'user',
    `enabled` BOOLEAN NOT NULL DEFAULT true,
    `security_version` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `users_account_key`(`account`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- CreateTable
CREATE TABLE `user_contacts` (
    `id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `type` ENUM('phone', 'email') NOT NULL,
    `contact` VARCHAR(254) NOT NULL,
    `verified_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `user_contacts_type_contact_key`(`type`, `contact`),
    UNIQUE INDEX `user_contacts_user_id_type_key`(`user_id`, `type`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- CreateTable
CREATE TABLE `auth_sessions` (
    `id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `token_hash` CHAR(64) NOT NULL,
    `security_version` INTEGER NOT NULL,
    `login_request_id` CHAR(32) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expires_at` DATETIME(3) NOT NULL,
    `last_used_at` DATETIME(3) NOT NULL,
    `revoked_at` DATETIME(3) NULL,

    UNIQUE INDEX `auth_sessions_token_hash_key`(`token_hash`),
    UNIQUE INDEX `auth_sessions_login_request_id_key`(`login_request_id`),
    INDEX `auth_sessions_user_id_revoked_at_idx`(`user_id`, `revoked_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- CreateTable
CREATE TABLE `auth_challenges` (
    `id` CHAR(32) NOT NULL,
    `purpose` ENUM('registration', 'password_reset') NOT NULL,
    `account` VARCHAR(32) NOT NULL,
    `contact_type` ENUM('phone', 'email') NOT NULL,
    `contact` VARCHAR(254) NOT NULL,
    `key_id` VARCHAR(32) NOT NULL,
    `secret_digest` CHAR(64) NOT NULL,
    `state` ENUM('pending', 'active', 'consumed', 'superseded', 'failed', 'locked') NOT NULL DEFAULT 'pending',
    `failed_attempts` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL,
    `expires_at` DATETIME(3) NOT NULL,
    `activation_deadline` DATETIME(3) NOT NULL,
    `consumed_at` DATETIME(3) NULL,
    `user_id` CHAR(32) NULL,

    INDEX `auth_challenges_contact_type_contact_purpose_state_idx`(`contact_type`, `contact`, `purpose`, `state`),
    INDEX `auth_challenges_expires_at_idx`(`expires_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- CreateTable
CREATE TABLE `auth_requests` (
    `id` CHAR(32) NOT NULL,
    `key_hash` CHAR(64) NOT NULL,
    `operation` VARCHAR(32) NOT NULL,
    `key_id` VARCHAR(32) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `state` ENUM('pending', 'succeeded', 'failed') NOT NULL DEFAULT 'pending',
    `owner_token` CHAR(32) NOT NULL,
    `lease_until` DATETIME(3) NOT NULL,
    `status_code` INTEGER NULL,
    `result_code` VARCHAR(40) NULL,
    `result` JSON NULL,
    `challenge_id` CHAR(32) NULL,
    `user_id` CHAR(32) NULL,
    `created_at` DATETIME(3) NOT NULL,
    `expires_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `auth_requests_key_hash_key`(`key_hash`),
    INDEX `auth_requests_user_id_operation_key_hash_idx`(`user_id`, `operation`, `key_hash`),
    INDEX `auth_requests_expires_at_idx`(`expires_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- CreateTable
CREATE TABLE `auth_key_versions` (
    `id` VARCHAR(32) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `retain_until` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- CreateTable
CREATE TABLE `auth_rate_buckets` (
    `id` CHAR(64) NOT NULL,
    `key_id` VARCHAR(32) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- CreateTable
CREATE TABLE `auth_rate_events` (
    `id` CHAR(32) NOT NULL,
    `bucket_id` CHAR(64) NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `created_at` DATETIME(3) NOT NULL,

    INDEX `auth_rate_events_bucket_id_kind_created_at_idx`(`bucket_id`, `kind`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- AddForeignKey
ALTER TABLE `user_contacts` ADD CONSTRAINT `user_contacts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `auth_sessions` ADD CONSTRAINT `auth_sessions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `auth_challenges` ADD CONSTRAINT `auth_challenges_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `auth_requests` ADD CONSTRAINT `auth_requests_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `auth_rate_events` ADD CONSTRAINT `auth_rate_events_bucket_id_fkey` FOREIGN KEY (`bucket_id`) REFERENCES `auth_rate_buckets`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
