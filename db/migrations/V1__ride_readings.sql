CREATE SCHEMA activity;

CREATE TABLE activity.rides (
    id uuid PRIMARY KEY,
    started_at timestamptz NOT NULL,
    elapsed_ms bigint CHECK (elapsed_ms >= 0),
    simulated boolean NOT NULL DEFAULT false
);

-- One row per received packet. Keep timestamp ties and deduplicate retries by sequence.
CREATE TABLE activity.readings (
    ride_id uuid NOT NULL REFERENCES activity.rides(id),
    sequence_no bigint NOT NULL CHECK (sequence_no >= 0),
    elapsed_ms bigint NOT NULL CHECK (elapsed_ms >= 0),
    active_ms bigint NOT NULL CHECK (active_ms BETWEEN 0 AND elapsed_ms),
    source_id text NOT NULL,
    paused boolean NOT NULL,
    power_w integer,
    cadence_rpm numeric(8,3) CHECK (cadence_rpm >= 0),
    heart_rate_bpm smallint CHECK (heart_rate_bpm > 0),
    speed_m_s numeric(10,5) CHECK (speed_m_s >= 0),
    distance_m numeric(14,3) CHECK (distance_m >= 0),
    PRIMARY KEY (ride_id, sequence_no)
);

CREATE INDEX readings_time ON activity.readings (ride_id, elapsed_ms, sequence_no);
