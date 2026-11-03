-- CreateTable
CREATE TABLE `categories` (
    `id` CHAR(32) NOT NULL,
    `user_id` CHAR(32) NOT NULL,
    `name` VARCHAR(32) NOT NULL,
    `icon` ENUM('food', 'transport', 'shopping', 'study', 'entertainment', 'housing', 'health', 'salary', 'scholarship', 'gift', 'other') NOT NULL,
    `direction` ENUM('income', 'expense') NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `categories_user_id_direction_name_key`(`user_id`, `direction`, `name`),
    UNIQUE INDEX `categories_id_user_id_direction_key`(`id`, `user_id`, `direction`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- CreateTable
CREATE TABLE `category_creations` (
    `user_id` CHAR(32) NOT NULL,
    `key_hash` CHAR(64) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `result` JSON NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`user_id`, `key_hash`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- AddForeignKey
ALTER TABLE `categories` ADD CONSTRAINT `categories_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `category_creations` ADD CONSTRAINT `category_creations_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
