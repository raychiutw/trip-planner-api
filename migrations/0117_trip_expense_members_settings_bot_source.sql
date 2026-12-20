ALTER TABLE trip_expense_members ADD COLUMN created_by_bot_name TEXT;
ALTER TABLE trip_expense_members ADD COLUMN created_by_credential_id TEXT;
ALTER TABLE trip_expense_members ADD COLUMN updated_by_bot_name TEXT;
ALTER TABLE trip_expense_members ADD COLUMN updated_by_credential_id TEXT;
ALTER TABLE trip_expense_settings ADD COLUMN created_by_bot_name TEXT;
ALTER TABLE trip_expense_settings ADD COLUMN created_by_credential_id TEXT;
ALTER TABLE trip_expense_settings ADD COLUMN updated_by_bot_name TEXT;
ALTER TABLE trip_expense_settings ADD COLUMN updated_by_credential_id TEXT;
