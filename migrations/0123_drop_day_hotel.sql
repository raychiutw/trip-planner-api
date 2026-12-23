ALTER TABLE trip_days DROP COLUMN hotel_poi_id;

DELETE FROM poi_relations WHERE relation_type = 'parking';
