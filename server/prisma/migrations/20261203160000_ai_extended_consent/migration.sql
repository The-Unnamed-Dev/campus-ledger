SET @add_extended_revision := IF(
  EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'ai_consents' AND COLUMN_NAME = 'extended_revision'),
  'DO 0',
  'ALTER TABLE `ai_consents` ADD COLUMN `extended_revision` CHAR(64) NULL, ALGORITHM=INSTANT'
);
PREPARE add_extended_revision FROM @add_extended_revision;
EXECUTE add_extended_revision;
DEALLOCATE PREPARE add_extended_revision;
