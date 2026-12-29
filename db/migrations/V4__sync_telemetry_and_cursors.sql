-- Flyway V4: Sync cursors and lightweight ride summary records for fast cross-device history sync.
-- Keeps raw millisecond telemetry in activity.readings (optional TimescaleDB hypertable on supported hosts).
-- Example (run only manually on TimescaleDB-enabled deployments, never required on standard PostgreSQL 18):
--   SELECT create_hypertable('activity.readings', 'elapsed_ms', if_not_exists => TRUE);

CREATE TABLE activity.sync_cursors (
    rider_id uuid NOT NULL REFERENCES activity.rider_profiles(id),
    entity_type text NOT NULL CHECK (entity_type IN ('profile', 'workouts', 'schedule', 'rides')),
    last_cursor timestamptz NOT NULL DEFAULT to_timestamp(0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (rider_id, entity_type)
);

CREATE TABLE activity.ride_summaries (
    ride_id uuid PRIMARY KEY,
    rider_id uuid NOT NULL REFERENCES activity.rider_profiles(id),
    title text NOT NULL DEFAULT 'Ride',
    style text NOT NULL DEFAULT 'Workout' CHECK (style IN ('Workout', 'Free', 'Route')),
    started_at timestamptz NOT NULL,
    active_seconds integer NOT NULL CHECK (active_seconds >= 0),
    avg_watts integer,
    peak_watts integer,
    ftp_test text,
    checksum text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted boolean NOT NULL DEFAULT false
);

CREATE INDEX ride_summaries_rider_cursor ON activity.ride_summaries (rider_id, updated_at DESC);
