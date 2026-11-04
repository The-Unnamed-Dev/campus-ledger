-- #46: keep the original expand migration checksum and replace each table's
-- constraints in one atomic MySQL 8.4 ALTER, never committing an FK-free state.
ALTER TABLE `ledger_entries`
  DROP FOREIGN KEY `ledger_entries_user_id_fkey`,
  DROP FOREIGN KEY `ledger_entries_category_id_user_id_direction_fkey`,
  ADD CONSTRAINT `ledger_entries_user_id_restrict_fkey`
    FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT `ledger_entries_category_id_user_id_direction_restrict_fkey`
    FOREIGN KEY (`category_id`, `user_id`, `direction`) REFERENCES `categories`(`id`, `user_id`, `direction`)
    ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE `ledger_requests`
  DROP FOREIGN KEY `ledger_requests_user_id_fkey`,
  DROP FOREIGN KEY `ledger_requests_entry_id_fkey`,
  ADD CONSTRAINT `ledger_requests_user_id_restrict_fkey`
    FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT `ledger_requests_entry_id_restrict_fkey`
    FOREIGN KEY (`entry_id`) REFERENCES `ledger_entries`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE `ledger_audits`
  DROP FOREIGN KEY `ledger_audits_entry_id_fkey`,
  DROP FOREIGN KEY `ledger_audits_user_id_fkey`,
  ADD CONSTRAINT `ledger_audits_entry_id_restrict_fkey`
    FOREIGN KEY (`entry_id`) REFERENCES `ledger_entries`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT `ledger_audits_user_id_restrict_fkey`
    FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;
