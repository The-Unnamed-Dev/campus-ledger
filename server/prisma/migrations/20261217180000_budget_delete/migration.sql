-- #175 (D-13): 清除预算需要真正删除 budgets 行，同时保留 budget_operations 的去重与追溯证据。
-- 1) 移除 budget_operations -> budgets 的外键，使预算行可被删除而不删除操作证据；
-- 2) budget_operations 增加 operation 列区分 put / delete，旧服务不写该列时默认 'put'；
-- 3) budget_operations 直接以外键归属 users，替代原来的间接归属约束。
-- 每步先探测 information_schema，重跑本迁移即为 no-op；不重写任何既有行。

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'budget_operations'
      AND CONSTRAINT_NAME = 'budget_operations_budget_fkey'
      AND CONSTRAINT_TYPE = 'FOREIGN KEY') > 0,
  'ALTER TABLE `budget_operations` DROP FOREIGN KEY `budget_operations_budget_fkey`',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'budget_operations'
      AND COLUMN_NAME = 'operation') = 0,
  'ALTER TABLE `budget_operations` ADD COLUMN `operation` VARCHAR(16) NOT NULL DEFAULT ''put'' AFTER `fingerprint`',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'budget_operations'
      AND CONSTRAINT_NAME = 'budget_operations_user_id_fkey'
      AND CONSTRAINT_TYPE = 'FOREIGN KEY') = 0,
  'ALTER TABLE `budget_operations` ADD CONSTRAINT `budget_operations_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
