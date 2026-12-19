-- #182: 两次 DDL 可分别重入，保留旧版的停用、取消和转换状态。
SET @ddl = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscriptions'
      AND COLUMN_NAME = 'deleted_at') = 0,
  'ALTER TABLE `subscriptions` ADD COLUMN `deleted_at` DATETIME(3) NULL', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planned_expenses'
      AND COLUMN_NAME = 'deleted_at') = 0,
  'ALTER TABLE `planned_expenses` ADD COLUMN `deleted_at` DATETIME(3) NULL', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
