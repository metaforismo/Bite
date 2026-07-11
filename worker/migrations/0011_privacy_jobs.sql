-- Durable privacy export/deletion orchestration and external-index ownership.
-- Jobs are intentionally append-only at the identity level: retries update the
-- same idempotent row instead of creating overlapping exports or deletions.

CREATE TABLE `privacy_jobs` (
  `id` text PRIMARY KEY NOT NULL,
  -- Intentionally no FK: the resumable receipt must survive deletion of the
  -- users row until Firebase identity removal has been confirmed.
  `firebase_uid` text,
  `subject_digest` text NOT NULL,
  `kind` text NOT NULL CHECK (`kind` IN ('export', 'deletion')),
  `status` text NOT NULL CHECK (`status` IN ('queued', 'running', 'retry', 'completed', 'failed', 'cancelled')),
  `stage` text NOT NULL,
  `idempotency_key_hash` text NOT NULL,
  `cursor_json` text,
  `result_json` text,
  `archive_manifest_r2_key` text,
  `archive_expires_at` integer,
  `attempt_count` integer NOT NULL DEFAULT 0,
  `requested_at` integer NOT NULL,
  `started_at` integer,
  `heartbeat_at` integer,
  `lease_owner` text,
  `lease_expires_at` integer,
  `next_attempt_at` integer,
  `empty_sweep_count` integer NOT NULL DEFAULT 0,
  `completed_at` integer,
  `error_code` text
);

CREATE UNIQUE INDEX `privacy_job_idempotency_unique_idx`
  ON `privacy_jobs` (`subject_digest`, `kind`, `idempotency_key_hash`);
CREATE INDEX `privacy_job_dispatch_idx`
  ON `privacy_jobs` (`status`, `next_attempt_at`, `lease_expires_at`, `requested_at`);
CREATE INDEX `privacy_job_owner_idx`
  ON `privacy_jobs` (`firebase_uid`, `requested_at` DESC);
CREATE UNIQUE INDEX `privacy_one_active_deletion_idx`
  ON `privacy_jobs` (`firebase_uid`)
  WHERE `kind` = 'deletion' AND `status` IN ('queued', 'running', 'retry');

CREATE TABLE `privacy_archive_entries` (
  `id` text PRIMARY KEY NOT NULL,
  `job_id` text NOT NULL REFERENCES `privacy_jobs`(`id`),
  `firebase_uid` text NOT NULL REFERENCES `users`(`firebase_uid`),
  `kind` text NOT NULL CHECK (`kind` IN ('d1_table', 'r2_object', 'manifest')),
  `logical_name` text NOT NULL,
  `source_ref` text,
  `r2_key` text NOT NULL,
  `sha256` text NOT NULL,
  `size_bytes` integer NOT NULL CHECK (`size_bytes` >= 0),
  `row_count` integer CHECK (`row_count` IS NULL OR `row_count` >= 0),
  `created_at` integer NOT NULL
);

CREATE UNIQUE INDEX `privacy_archive_entry_name_unique_idx`
  ON `privacy_archive_entries` (`job_id`, `logical_name`);
CREATE INDEX `privacy_archive_entry_owner_idx`
  ON `privacy_archive_entries` (`firebase_uid`, `job_id`);

-- Vectorize does not offer a relational ownership query. This ledger makes
-- every external vector deterministically discoverable for export/deletion.
CREATE TABLE `vector_index_records` (
  `id` text PRIMARY KEY NOT NULL,
  `firebase_uid` text NOT NULL REFERENCES `users`(`firebase_uid`),
  `vector_id` text NOT NULL UNIQUE,
  `namespace` text NOT NULL,
  `source_table` text NOT NULL,
  `source_id` text NOT NULL,
  `created_at` integer NOT NULL
);

CREATE INDEX `vector_index_record_owner_idx`
  ON `vector_index_records` (`firebase_uid`, `namespace`);
CREATE UNIQUE INDEX `vector_index_record_source_unique_idx`
  ON `vector_index_records` (`firebase_uid`, `namespace`, `source_table`, `source_id`);
