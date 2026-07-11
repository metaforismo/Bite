ALTER TABLE `files` ADD `upload_state` text DEFAULT 'stored' NOT NULL;
ALTER TABLE `files` ADD `upload_started_at` integer;
