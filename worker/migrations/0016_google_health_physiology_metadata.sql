ALTER TABLE health_observations ADD COLUMN provider_metadata_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE health_civil_observations ADD COLUMN provider_metadata_json TEXT NOT NULL DEFAULT '{}';
