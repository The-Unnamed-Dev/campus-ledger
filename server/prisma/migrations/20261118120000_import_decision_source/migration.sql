-- #94: provenance of a row decision. Existing rows keep NULL: every decision stored before this
-- migration was made by the user, and reviewView reads NULL as "user".
ALTER TABLE `import_rows`
  ADD COLUMN `decision_source` VARCHAR(8) NULL,
  ADD CONSTRAINT `import_rows_decision_source_check` CHECK (`decision_source` IS NULL
    OR (`decision_source` IN ('auto', 'user') AND `decision` IS NOT NULL));
