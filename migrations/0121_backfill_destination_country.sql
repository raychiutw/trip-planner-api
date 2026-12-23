WITH known (name, code) AS (VALUES
  ('東京', 'JP'), ('東京都', 'JP'), ('沖繩', 'JP'), ('沖繩縣', 'JP'), ('那霸', 'JP'), ('本部・恩納', 'JP'), ('中部', 'JP'),
  ('台北', 'TW'), ('臺北市', 'TW'), ('臺東', 'TW'), ('琉球嶼', 'TW'),
  ('上海', 'CN')
)
UPDATE trip_destinations SET country = known.code
FROM known, trips
WHERE known.name = trip_destinations.name AND trips.id = trip_destinations.trip_id AND trip_destinations.country IS NULL
  AND (trim(coalesce(trips.countries, '')) = '' OR instr(',' || replace(upper(trips.countries), ' ', '') || ',', ',' || known.code || ',') > 0);

UPDATE trips SET countries = (
  SELECT group_concat(country, ',' ORDER BY first_order)
  FROM (SELECT country, MIN(dest_order) AS first_order FROM trip_destinations WHERE trip_id = trips.id AND country IS NOT NULL GROUP BY country)
)
WHERE trim(coalesce(countries, '')) = ''
  AND EXISTS (SELECT 1 FROM trip_destinations WHERE trip_id = trips.id AND country IS NOT NULL);

UPDATE trips SET destination_countries = (
  SELECT group_concat(country, ',' ORDER BY first_order)
  FROM (SELECT country, MIN(dest_order) AS first_order FROM trip_destinations WHERE trip_id = trips.id AND country IS NOT NULL GROUP BY country)
  WHERE instr(',' || replace(upper(trips.countries), ' ', '') || ',', ',' || country || ',') > 0
)
WHERE destination_countries IS NULL;
