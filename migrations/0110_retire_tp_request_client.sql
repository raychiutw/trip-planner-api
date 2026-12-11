DELETE FROM oauth_models WHERE json_extract(payload, '$.client_id') = 'tripline-tp-request';

UPDATE client_apps SET status = 'suspended', updated_at = datetime('now') WHERE client_id = 'tripline-tp-request';
