-- Nullable for existing events and mixed-version consumers; do not infer a batch winner from a daily reward.
ALTER TABLE `engagement_events` ADD COLUMN `reward_result` JSON NULL,
  ADD INDEX `engagement_events_user_id_kind_business_day_idx` (`user_id`, `kind`, `business_day`);
