CREATE TABLE IF NOT EXISTS `game_visit_days` (
  `user_id` CHAR(32) NOT NULL,
  `business_day` DATE NOT NULL,
  PRIMARY KEY (`user_id`, `business_day`),
  CONSTRAINT `game_visit_days_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

SET @add_vault_remainder = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE `game_campuses` ADD COLUMN `vault_remainder` INT NULL, ALGORITHM=INSTANT',
    'DO 0')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'game_campuses' AND COLUMN_NAME = 'vault_remainder');
PREPARE stmt FROM @add_vault_remainder;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
