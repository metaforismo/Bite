-- Authenticated Google Health webhook delivery inbox. The raw notification is
-- deliberately not retained: only the resolved Bite owner, bounded interval,
-- operation, and an idempotency digest are required to trigger reconciliation.
CREATE TABLE `google_health_webhook_inbox` (
  `id` text PRIMARY KEY NOT NULL,
  `firebase_uid` text NOT NULL,
  `delivery_digest` text NOT NULL UNIQUE,
  `subscription_name_digest` text NOT NULL,
  `data_type` text NOT NULL,
  `operation` text NOT NULL CHECK (`operation` IN ('UPSERT', 'DELETE')),
  `window_start_at` integer,
  `window_end_at` integer,
  `status` text NOT NULL DEFAULT 'pending' CHECK (`status` IN ('pending', 'processing', 'retry', 'complete', 'dead_letter')),
  `attempt_count` integer NOT NULL DEFAULT 0,
  `next_attempt_at` integer NOT NULL,
  `lease_owner` text,
  `lease_expires_at` integer,
  `received_at` integer NOT NULL,
  `completed_at` integer,
  `error_code` text,
  FOREIGN KEY (`firebase_uid`) REFERENCES `users`(`firebase_uid`) ON UPDATE no action ON DELETE no action
);
CREATE INDEX `google_health_webhook_due_idx` ON `google_health_webhook_inbox` (`status`,`next_attempt_at`,`lease_expires_at`,`received_at`);
CREATE INDEX `google_health_webhook_owner_idx` ON `google_health_webhook_inbox` (`firebase_uid`,`received_at`);
