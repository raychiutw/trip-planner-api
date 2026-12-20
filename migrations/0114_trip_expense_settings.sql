CREATE TABLE trip_expense_settings (
  trip_id             TEXT    PRIMARY KEY REFERENCES trips(id) ON DELETE CASCADE,
  home_currency       TEXT    NOT NULL DEFAULT 'TWD',
  travel_currencies   TEXT    NOT NULL DEFAULT '[]',
  settlement_currency TEXT,
  rates               TEXT    NOT NULL DEFAULT '{}',
  version             INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
