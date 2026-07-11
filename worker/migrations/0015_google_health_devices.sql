CREATE TABLE google_health_device_caches (
  firebase_uid text PRIMARY KEY NOT NULL REFERENCES users(firebase_uid),
  devices_json text NOT NULL,
  fetched_at integer NOT NULL,
  expires_at integer NOT NULL
);
