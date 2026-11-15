-- #51：PRD 账目展示字段与预置分类。仅新增可空/带默认值的列，不重写既有行、不放启动路径。
-- 旧账目 scene 为 NULL、source 为 manual；旧分类不是预置分类，已有账号不回填。
ALTER TABLE `ledger_entries`
  ADD COLUMN `scene` VARCHAR(16) NULL,
  ADD COLUMN `source` VARCHAR(16) NOT NULL DEFAULT 'manual';
ALTER TABLE `categories`
  ADD COLUMN `is_preset` BOOLEAN NOT NULL DEFAULT FALSE;
