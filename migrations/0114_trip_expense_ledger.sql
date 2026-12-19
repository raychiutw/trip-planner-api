CREATE TABLE trip_expense_members (
  id               TEXT    PRIMARY KEY,
  trip_id          TEXT    NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  name             TEXT    NOT NULL,
  user_id          TEXT    REFERENCES users(id) ON DELETE SET NULL,
  default_included INTEGER NOT NULL DEFAULT 1,
  default_shares   INTEGER NOT NULL DEFAULT 1,
  sort_order       INTEGER NOT NULL DEFAULT 0,
  deleted_at       TEXT,
  created_by       TEXT    REFERENCES users(id) ON DELETE SET NULL,
  updated_by       TEXT    REFERENCES users(id) ON DELETE SET NULL,
  version          INTEGER NOT NULL DEFAULT 1,
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_trip_expense_members_trip ON trip_expense_members(trip_id, sort_order);
CREATE UNIQUE INDEX idx_trip_expense_members_user ON trip_expense_members(trip_id, user_id) WHERE user_id IS NOT NULL;

CREATE TABLE trip_expenses (
  id                     TEXT    PRIMARY KEY,
  trip_id                TEXT    NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  currency               TEXT    NOT NULL,
  amount                 INTEGER NOT NULL,
  payer_id               TEXT    NOT NULL,
  split_method           TEXT    NOT NULL,
  splits                 TEXT    NOT NULL DEFAULT '[]',
  title                  TEXT,
  date                   TEXT,
  category               TEXT,
  note                   TEXT,
  created_by             TEXT    REFERENCES users(id) ON DELETE SET NULL,
  updated_by             TEXT    REFERENCES users(id) ON DELETE SET NULL,
  created_by_bot_name    TEXT,
  created_by_credential_id TEXT,
  updated_by_bot_name    TEXT,
  updated_by_credential_id TEXT,
  version                INTEGER NOT NULL DEFAULT 1,
  created_at             TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at             TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_trip_expenses_trip ON trip_expenses(trip_id, date, created_at);
