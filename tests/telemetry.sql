BEGIN;
DO $$
DECLARE
    ride uuid := gen_random_uuid();
BEGIN
    INSERT INTO activity.rides VALUES (ride, now(), 360000, true);
    INSERT INTO activity.readings
        (ride_id, sequence_no, elapsed_ms, active_ms, source_id, paused, power_w, heart_rate_bpm)
    VALUES (ride, 1, 10, 10, 'trainer', false, 123, NULL),
           (ride, 2, 999, 999, 'trainer', false, 0, NULL),
           (ride, 3, 999, 999, 'strap', false, NULL, 135),
           (ride, 4, 1000, 1000, 'trainer', false, 200, NULL);
    IF (SELECT count(*) FROM activity.ride_seconds WHERE ride_id = ride) <> 360
       OR NOT EXISTS (SELECT FROM activity.ride_seconds WHERE ride_id = ride
           AND elapsed_second = 0 AND power_w = 0 AND heart_rate_bpm = 135 AND packet_count = 3)
       OR NOT EXISTS (SELECT FROM activity.ride_seconds WHERE ride_id = ride
           AND elapsed_second = 1 AND power_w = 200 AND heart_rate_bpm IS NULL)
       OR NOT EXISTS (SELECT FROM activity.ride_seconds WHERE ride_id = ride
           AND elapsed_second = 2 AND packet_count = 0 AND power_w IS NULL)
    THEN RAISE EXCEPTION 'Unexpected telemetry window'; END IF;
END $$;
ROLLBACK;
