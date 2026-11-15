-- Receipts are optional and may be cleared without losing durable operation evidence.
ALTER TABLE `import_operations`
  ADD COLUMN `receipt` JSON NULL,
  ADD COLUMN `request_fingerprint` CHAR(64) NULL,
  ADD COLUMN `receipt_expires_at` DATETIME(3) NULL,
  ADD INDEX `import_operations_receipt_expiry_idx` (`receipt_expires_at`);
