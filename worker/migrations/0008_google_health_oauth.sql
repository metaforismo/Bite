CREATE TABLE `google_health_oauth_attempts` (
  `id` text PRIMARY KEY NOT NULL,
  `firebase_uid` text NOT NULL REFERENCES `users`(`firebase_uid`),
  `state_hash` text NOT NULL UNIQUE,
  `encrypted_code_verifier` text NOT NULL,
  `requested_scopes_json` text NOT NULL,
  `status` text NOT NULL,
  `created_at` integer NOT NULL,
  `expires_at` integer NOT NULL,
  `claimed_at` integer,
  `completed_at` integer,
  `error_code` text
);
CREATE INDEX `google_health_oauth_attempt_uid_status_idx`
  ON `google_health_oauth_attempts` (`firebase_uid`, `status`);
CREATE INDEX `google_health_oauth_attempt_expiry_idx`
  ON `google_health_oauth_attempts` (`expires_at`);
CREATE UNIQUE INDEX `google_health_oauth_one_pending_per_user_idx`
  ON `google_health_oauth_attempts` (`firebase_uid`) WHERE `status` = 'pending';

CREATE TABLE `google_health_connections` (
  `firebase_uid` text PRIMARY KEY NOT NULL REFERENCES `users`(`firebase_uid`),
  `health_user_id` text NOT NULL UNIQUE,
  `encrypted_access_token` text NOT NULL,
  `encrypted_refresh_token` text NOT NULL,
  `access_token_expires_at` integer NOT NULL,
  `granted_scopes_json` text NOT NULL,
  `status` text NOT NULL,
  `token_version` integer DEFAULT 1 NOT NULL,
  `connected_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  `last_refresh_at` integer,
  `last_sync_at` integer,
  `error_code` text,
  `revocation_requested_at` integer
);
