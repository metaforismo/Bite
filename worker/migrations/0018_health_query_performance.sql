-- Query-plan-backed indexes for the bounded presentation and scheduler reads.
-- Keep these aligned with scripts/verify-performance.mjs, which fails if
-- SQLite regresses to a full table scan for the production query shapes.
CREATE INDEX `health_observation_presentation_idx`
  ON `health_observations` (`firebase_uid`, `provider`, `physical_end_at`, `physical_start_at`);
CREATE INDEX `health_civil_observation_presentation_idx`
  ON `health_civil_observations` (`firebase_uid`, `provider`, `civil_date`);
CREATE INDEX `google_health_connection_seed_idx`
  ON `google_health_connections` (`status`, `updated_at`, `firebase_uid`);

