-- Input packets contain only metrics selected for that source at capture time.
-- Elapsed windows are half-open. Select the latest non-null reading per metric.
CREATE VIEW activity.ride_seconds AS
SELECT r.id AS ride_id, s.idx AS elapsed_second,
       r.started_at + s.idx * interval '1 second' AS recorded_at,
       m.packet_count, m.power_w, m.cadence_rpm, m.heart_rate_bpm,
       m.speed_m_s, m.distance_m, m.paused
FROM activity.rides r
CROSS JOIN LATERAL generate_series(0::bigint, (r.elapsed_ms + 999) / 1000 - 1) AS s(idx)
CROSS JOIN LATERAL (
    SELECT count(*) AS packet_count,
           (array_agg(power_w ORDER BY elapsed_ms DESC, sequence_no DESC)
               FILTER (WHERE power_w IS NOT NULL))[1] AS power_w,
           (array_agg(cadence_rpm ORDER BY elapsed_ms DESC, sequence_no DESC)
               FILTER (WHERE cadence_rpm IS NOT NULL))[1] AS cadence_rpm,
           (array_agg(heart_rate_bpm ORDER BY elapsed_ms DESC, sequence_no DESC)
               FILTER (WHERE heart_rate_bpm IS NOT NULL))[1] AS heart_rate_bpm,
           (array_agg(speed_m_s ORDER BY elapsed_ms DESC, sequence_no DESC)
               FILTER (WHERE speed_m_s IS NOT NULL))[1] AS speed_m_s,
           (array_agg(distance_m ORDER BY elapsed_ms DESC, sequence_no DESC)
               FILTER (WHERE distance_m IS NOT NULL))[1] AS distance_m,
           (array_agg(paused ORDER BY elapsed_ms DESC, sequence_no DESC))[1] AS paused
    FROM activity.readings p
    WHERE p.ride_id = r.id AND p.elapsed_ms >= s.idx * 1000
      AND p.elapsed_ms < least((s.idx + 1) * 1000, r.elapsed_ms)
) m;
