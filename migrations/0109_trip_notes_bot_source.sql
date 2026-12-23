ALTER TABLE trip_flights
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'human'
  CHECK(origin IN ('human', 'ai'));
ALTER TABLE trip_flights
  ADD COLUMN managed_by TEXT NOT NULL DEFAULT 'human'
  CHECK(managed_by IN ('human', 'ai'));
ALTER TABLE trip_flights ADD COLUMN semantic_key TEXT;

ALTER TABLE trip_lodgings
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'human'
  CHECK(origin IN ('human', 'ai'));
ALTER TABLE trip_lodgings
  ADD COLUMN managed_by TEXT NOT NULL DEFAULT 'human'
  CHECK(managed_by IN ('human', 'ai'));
ALTER TABLE trip_lodgings ADD COLUMN semantic_key TEXT;

ALTER TABLE trip_reservations
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'human'
  CHECK(origin IN ('human', 'ai'));
ALTER TABLE trip_reservations
  ADD COLUMN managed_by TEXT NOT NULL DEFAULT 'human'
  CHECK(managed_by IN ('human', 'ai'));
ALTER TABLE trip_reservations ADD COLUMN semantic_key TEXT;

ALTER TABLE trip_flights ADD COLUMN bot_name TEXT;
ALTER TABLE trip_flights ADD COLUMN bot_written_at TEXT;
ALTER TABLE trip_lodgings ADD COLUMN bot_name TEXT;
ALTER TABLE trip_lodgings ADD COLUMN bot_written_at TEXT;
ALTER TABLE trip_reservations ADD COLUMN bot_name TEXT;
ALTER TABLE trip_reservations ADD COLUMN bot_written_at TEXT;
ALTER TABLE trip_pretrip_notes ADD COLUMN bot_name TEXT;
ALTER TABLE trip_pretrip_notes ADD COLUMN bot_written_at TEXT;
ALTER TABLE trip_emergency_contacts ADD COLUMN bot_name TEXT;
ALTER TABLE trip_emergency_contacts ADD COLUMN bot_written_at TEXT;
