DELETE FROM trip_permissions WHERE trip_id NOT IN (SELECT id FROM trips);
