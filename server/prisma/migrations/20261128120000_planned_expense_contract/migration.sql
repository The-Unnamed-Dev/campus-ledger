-- Spec 13 §2/§4：计划 ID 按账号唯一；创建快照、最近一次修改与转换指纹落库。
-- 每步先探测 information_schema，重跑本迁移即为 no-op。

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planned_expenses'
      AND COLUMN_NAME = 'create_snapshot') = 0,
  'ALTER TABLE `planned_expenses` ADD COLUMN `create_snapshot` JSON NULL', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planned_expenses'
      AND COLUMN_NAME = 'last_mutation_hash') = 0,
  'ALTER TABLE `planned_expenses` ADD COLUMN `last_mutation_hash` CHAR(64) NULL', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planned_expenses'
      AND COLUMN_NAME = 'last_mutation_version') = 0,
  'ALTER TABLE `planned_expenses` ADD COLUMN `last_mutation_version` INT NULL', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @ddl = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planned_expenses'
      AND COLUMN_NAME = 'convert_request_hash') = 0,
  'ALTER TABLE `planned_expenses` ADD COLUMN `convert_request_hash` CHAR(64) NULL', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 历史行没有首次快照：按当前业务字段生成，状态与版本固定为首次创建时的值。
UPDATE `planned_expenses`
SET `create_snapshot` = JSON_OBJECT(
      'name', `name`,
      'amountMinor', CAST(`amount_minor` AS CHAR),
      'plannedOn', DATE_FORMAT(`planned_on`, '%Y-%m-%d'),
      'categoryId', `category_id`,
      'note', `note`),
    `last_mutation_version` = `version`
WHERE `create_snapshot` IS NULL;

-- 先撤提醒事件指向计划单列主键的外键，才能改主键。
SET @ddl = IF((SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'planned_expense_reminder_events'
      AND CONSTRAINT_NAME = 'planned_expense_reminder_events_planned_expense_id_fkey'
      AND CONSTRAINT_TYPE = 'FOREIGN KEY') > 0,
  'ALTER TABLE `planned_expense_reminder_events` DROP FOREIGN KEY `planned_expense_reminder_events_planned_expense_id_fkey`',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 旧外键在 InnoDB 里隐式建了单列索引（名字与约束同名），DROP FOREIGN KEY 不会带走它。
-- 复合外键改用 (user_id, planned_expense_id)，这个单列索引已无用；模型也不声明它，
-- 留着会让「迁移结果」与 schema 产生差异，部署校验过不去。
SET @ddl = IF((SELECT COUNT(*) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planned_expense_reminder_events'
      AND INDEX_NAME = 'planned_expense_reminder_events_planned_expense_id_fkey') > 0,
  'ALTER TABLE `planned_expense_reminder_events` DROP INDEX `planned_expense_reminder_events_planned_expense_id_fkey`',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 主键从 (id) 改为 (user_id, id)：STATISTICS 里 PRIMARY 只有一列时说明仍是旧主键。
SET @ddl = IF((SELECT COUNT(*) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planned_expenses'
      AND INDEX_NAME = 'PRIMARY') = 1,
  'ALTER TABLE `planned_expenses` DROP PRIMARY KEY', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 加主键的条件是「完全没有 PRIMARY」：既覆盖首次执行，也覆盖在 DROP 之后中断的重跑。
-- 不能用「只有一列」判断——DROP 成功后剩 0 列，那样永远补不回主键。
SET @ddl = IF((SELECT COUNT(*) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planned_expenses'
      AND INDEX_NAME = 'PRIMARY') = 0,
  'ALTER TABLE `planned_expenses` ADD PRIMARY KEY (`user_id`, `id`)', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 外键跟随复合主键，删除账号时仍然级联。
-- 名字必须用 Prisma 按列生成的那个：MySQL 上 diff 会比较约束名，
-- 沿用旧的单列名会被判成「删掉再建」，部署校验永远不收敛。
SET @ddl = IF((SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'planned_expense_reminder_events'
      AND CONSTRAINT_NAME = 'planned_expense_reminder_events_user_id_planned_expense_id_fkey'
      AND CONSTRAINT_TYPE = 'FOREIGN KEY') = 0,
  'ALTER TABLE `planned_expense_reminder_events` ADD CONSTRAINT `planned_expense_reminder_events_user_id_planned_expense_id_fkey` FOREIGN KEY (`user_id`, `planned_expense_id`) REFERENCES `planned_expenses` (`user_id`, `id`) ON DELETE CASCADE ON UPDATE CASCADE',
  'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
