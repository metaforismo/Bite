ALTER TABLE users ADD COLUMN civil_time_zone_id text;

ALTER TABLE google_health_sync_checkpoints
  ADD COLUMN quarantined_count integer DEFAULT 0 NOT NULL;

CREATE TABLE google_health_sync_quarantine (
  id text PRIMARY KEY NOT NULL,
  firebase_uid text NOT NULL REFERENCES users(firebase_uid),
  data_type text NOT NULL,
  scan_id text NOT NULL,
  page_token text,
  point_name text,
  error_code text NOT NULL,
  payload_digest text NOT NULL,
  first_seen_at integer NOT NULL,
  last_seen_at integer NOT NULL,
  occurrence_count integer DEFAULT 1 NOT NULL,
  UNIQUE(firebase_uid, data_type, payload_digest)
);
CREATE INDEX google_health_sync_quarantine_user_time_idx
  ON google_health_sync_quarantine(firebase_uid, last_seen_at);
