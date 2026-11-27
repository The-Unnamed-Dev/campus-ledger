SET @ai_points_settlement_ddl = IF(
  EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'ai_question_operations' AND COLUMN_NAME = 'points_settlement'),
  'SELECT 1',
  'ALTER TABLE `ai_question_operations` ADD COLUMN `points_settlement` JSON NULL'
);
PREPARE ai_points_settlement_stmt FROM @ai_points_settlement_ddl;
EXECUTE ai_points_settlement_stmt;
DEALLOCATE PREPARE ai_points_settlement_stmt;
