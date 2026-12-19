CREATE TABLE trip_expense_repayments (
  id                       TEXT    PRIMARY KEY,
  trip_id                  TEXT    NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  currency                 TEXT    NOT NULL,
  amount                   INTEGER NOT NULL,
  from_id                  TEXT    NOT NULL,
  to_id                    TEXT    NOT NULL,
  date                     TEXT,
  note                     TEXT,
  created_by               TEXT    REFERENCES users(id) ON DELETE SET NULL,
  updated_by               TEXT    REFERENCES users(id) ON DELETE SET NULL,
  created_by_bot_name      TEXT,
  created_by_credential_id TEXT,
  updated_by_bot_name      TEXT,
  updated_by_credential_id TEXT,
  version                  INTEGER NOT NULL DEFAULT 1,
  created_at               TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at               TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_trip_expense_repayments_trip ON trip_expense_repayments(trip_id, date, created_at);
