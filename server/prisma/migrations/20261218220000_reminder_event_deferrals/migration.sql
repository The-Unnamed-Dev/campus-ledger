-- #181: 条目级当日推迟，仅新增可空列，向后兼容旧服务与既有数据。
-- 每步先探测 information_schema，重跑本迁移即为 no-op。

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reminder_events'
      AND COLUMN_NAME = 'deferred_day') = 0,
  'ALTER TABLE `reminder_events` ADD COLUMN `deferred_day` CHAR(10) NULL', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscription_reminder_events'
      AND COLUMN_NAME = 'deferred_day') = 0,
  'ALTER TABLE `subscription_reminder_events` ADD COLUMN `deferred_day` CHAR(10) NULL', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planned_expense_reminder_events'
      AND COLUMN_NAME = 'deferred_day') = 0,
  'ALTER TABLE `planned_expense_reminder_events` ADD COLUMN `deferred_day` CHAR(10) NULL', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
