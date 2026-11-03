-- CreateTable
CREATE TABLE `user_profiles` (
    `user_id` CHAR(32) NOT NULL,
    `school` VARCHAR(100) NULL,
    `grade` VARCHAR(32) NULL,
    `version` INTEGER NOT NULL DEFAULT 0,
    `avatar_id` CHAR(32) NULL,

    UNIQUE INDEX `user_profiles_avatar_id_key`(`avatar_id`),
    PRIMARY KEY (`user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- CreateTable
CREATE TABLE `profile_requests` (
    `id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `key_hash` CHAR(64) NOT NULL,
    `key_id` VARCHAR(32) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `operation` VARCHAR(16) NOT NULL,
    `state` VARCHAR(16) NOT NULL,
    `version` INTEGER NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expires_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `profile_requests_key_hash_key`(`key_hash`),
    INDEX `profile_requests_user_id_expires_at_idx`(`user_id`, `expires_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- CreateTable
CREATE TABLE `avatar_resources` (
    `id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `request_id` CHAR(32) NOT NULL,
    `volume_id` CHAR(32) NOT NULL,
    `bytes` INTEGER NOT NULL,
    `checksum` CHAR(64) NULL,
    `state` VARCHAR(16) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `retain_until` DATETIME(3) NOT NULL,

    UNIQUE INDEX `avatar_resources_request_id_key`(`request_id`),
    INDEX `avatar_resources_volume_id_state_retain_until_idx`(`volume_id`, `state`, `retain_until`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- CreateTable
CREATE TABLE `avatar_volumes` (
    `id` CHAR(32) NOT NULL,
    `reserved` BIGINT NOT NULL DEFAULT 0,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- AddForeignKey
ALTER TABLE `user_profiles` ADD CONSTRAINT `user_profiles_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `user_profiles` ADD CONSTRAINT `user_profiles_avatar_id_fkey` FOREIGN KEY (`avatar_id`) REFERENCES `avatar_resources`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `profile_requests` ADD CONSTRAINT `profile_requests_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `avatar_resources` ADD CONSTRAINT `avatar_resources_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `avatar_resources` ADD CONSTRAINT `avatar_resources_request_id_fkey` FOREIGN KEY (`request_id`) REFERENCES `profile_requests`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
