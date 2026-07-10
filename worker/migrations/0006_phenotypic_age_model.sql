ALTER TABLE `bio_age_snapshots` ADD `model_id` text DEFAULT 'legacy-heuristic-v0' NOT NULL;
ALTER TABLE `bio_age_snapshots` ADD `model_version` integer DEFAULT 0 NOT NULL;
ALTER TABLE `bio_age_snapshots` ADD `source_lab_report_id` text;
ALTER TABLE `bio_age_snapshots` ADD `input_digest` text;
ALTER TABLE `lab_reports` ADD `specimen_date_known` integer DEFAULT false NOT NULL;
ALTER TABLE `lab_reports` ADD `specimen_date_evidence` text;
CREATE INDEX `bio_age_model_lookup_idx` ON `bio_age_snapshots` (`firebase_uid`, `model_id`, `model_version`, `computed_at`);
CREATE UNIQUE INDEX `bio_age_input_digest_unique_idx` ON `bio_age_snapshots` (`firebase_uid`, `model_id`, `model_version`, `input_digest`) WHERE `input_digest` IS NOT NULL;
