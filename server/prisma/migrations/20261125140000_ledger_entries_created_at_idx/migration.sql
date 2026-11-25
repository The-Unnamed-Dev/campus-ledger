-- #127: game build sync reads only the current business day by creation time; keep the scan off older history.
ALTER TABLE `ledger_entries` ADD INDEX `ledger_entries_user_id_created_at_id_idx` (`user_id`, `created_at`, `id`);
