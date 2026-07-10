CREATE TABLE `google_health_sync_checkpoints` (
  `firebase_uid` text NOT NULL REFERENCES `users`(`firebase_uid`),
  `data_type` text NOT NULL,
  `high_watermark_at` integer,
  `scan_id` text,
  `window_start_at` integer,
  `window_end_at` integer,
  `page_token` text,
  `status` text DEFAULT 'idle' NOT NULL,
  `lease_owner` text,
  `lease_expires_at` integer,
  `consecutive_failures` integer DEFAULT 0 NOT NULL,
  `next_attempt_at` integer,
  `next_poll_at` integer,
  `last_success_at` integer,
  `last_error_code` text,
  `updated_at` integer NOT NULL,
  PRIMARY KEY (`firebase_uid`, `data_type`)
);
CREATE INDEX `google_health_sync_due_idx`
  ON `google_health_sync_checkpoints` (`status`, `next_attempt_at`, `next_poll_at`);
CREATE INDEX `google_health_sync_lease_idx`
  ON `google_health_sync_checkpoints` (`lease_expires_at`);

CREATE TABLE `google_health_sync_seen` (
  `firebase_uid` text NOT NULL REFERENCES `users`(`firebase_uid`),
  `data_type` text NOT NULL,
  `scan_id` text NOT NULL,
  `external_id` text NOT NULL,
  `provider_field` text NOT NULL,
  PRIMARY KEY (`firebase_uid`, `data_type`, `scan_id`, `external_id`, `provider_field`)
);
CREATE INDEX `google_health_sync_seen_scan_idx`
  ON `google_health_sync_seen` (`firebase_uid`, `data_type`, `scan_id`);
