CREATE TABLE IF NOT EXISTS maps_monthly_usage (
  month      TEXT    NOT NULL,
  method     TEXT    NOT NULL,
  count      INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (month, method)
);
