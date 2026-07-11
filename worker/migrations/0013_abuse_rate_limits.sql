-- Durable, privacy-preserving request admission counters.
-- Subject keys are HMAC digests; raw Firebase UIDs and IP addresses are never stored.
CREATE TABLE `abuse_rate_limits` (
  `namespace` text NOT NULL,
  `subject_digest` text NOT NULL,
  `window_start` integer NOT NULL,
  `request_count` integer NOT NULL,
  `expires_at` integer NOT NULL,
  PRIMARY KEY (`namespace`, `subject_digest`, `window_start`)
);

CREATE INDEX `abuse_rate_limits_expiry_idx`
  ON `abuse_rate_limits` (`expires_at`);
