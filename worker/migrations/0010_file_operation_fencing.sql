ALTER TABLE `files` ADD `upload_claim_token` text;
ALTER TABLE `files` ADD `analysis_state` text DEFAULT 'idle' NOT NULL;
ALTER TABLE `files` ADD `analysis_started_at` integer;
ALTER TABLE `files` ADD `analysis_claim_token` text;
ALTER TABLE `files` ADD `analysis_lab_report_id` text;
