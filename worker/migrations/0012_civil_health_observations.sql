ALTER TABLE health_observations ADD COLUMN provider_session_end_at integer;

CREATE TABLE health_civil_observations (
  id text PRIMARY KEY NOT NULL,
  firebase_uid text NOT NULL REFERENCES users(firebase_uid),
  provider text NOT NULL,
  source_family text NOT NULL,
  source_origin_id text NOT NULL,
  source_app text NOT NULL,
  device_model text,
  recording_method text NOT NULL,
  provider_field text NOT NULL,
  measurement_protocol text NOT NULL,
  physiological_context text NOT NULL,
  provider_algorithm_version text,
  external_id text NOT NULL,
  revision integer NOT NULL,
  metric text NOT NULL,
  statistic text NOT NULL,
  value real,
  unit text NOT NULL,
  civil_date text NOT NULL,
  synced_at integer NOT NULL,
  ingested_at integer NOT NULL,
  missing_reason text,
  deleted integer DEFAULT false NOT NULL,
  quality_flags_json text DEFAULT '[]' NOT NULL,
  payload_digest text NOT NULL
);
CREATE UNIQUE INDEX health_civil_observation_revision_unique
  ON health_civil_observations(firebase_uid, provider, external_id, provider_field, revision);
CREATE INDEX health_civil_observation_metric_date_idx
  ON health_civil_observations(firebase_uid, metric, civil_date);
