CREATE TABLE IF NOT EXISTS `announcements` (
  `id` CHAR(32) NOT NULL,
  `publisher_id` CHAR(32) NOT NULL,
  `target_id` CHAR(32) NULL,
  `target_account` VARCHAR(32) NULL,
  `key_hash` CHAR(64) NOT NULL,
  `fingerprint` CHAR(64) NOT NULL,
  `title` VARCHAR(120) NOT NULL,
  `body` TEXT NOT NULL,
  `published_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `announcements_publisher_id_key_hash_key` (`publisher_id`, `key_hash`),
  INDEX `announcements_published_at_id_idx` (`published_at`, `id`),
  INDEX `announcements_target_id_published_at_id_idx` (`target_id`, `published_at`, `id`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
