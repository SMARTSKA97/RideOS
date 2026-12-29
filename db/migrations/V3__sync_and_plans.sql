-- Flyway V3: Multi-device sync tables for profiles, workouts, schedules and provider upload state.
-- All schema changes are managed exclusively by Flyway (no EF migrations or startup DDL).

CREATE TABLE activity.rider_profiles (
    id uuid PRIMARY KEY,
    display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 64),
    ftp_watts integer NOT NULL CHECK (ftp_watts BETWEEN 30 AND 800),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE activity.workouts (
    id uuid PRIMARY KEY,
    rider_id uuid NOT NULL REFERENCES activity.rider_profiles(id),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
    category text NOT NULL DEFAULT 'custom',
    payload_json jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted boolean NOT NULL DEFAULT false
);

CREATE INDEX workouts_rider_updated ON activity.workouts (rider_id, updated_at DESC);

CREATE TABLE activity.scheduled_workouts (
    id uuid PRIMARY KEY,
    rider_id uuid NOT NULL REFERENCES activity.rider_profiles(id),
    scheduled_date date NOT NULL,
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
    payload_json jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted boolean NOT NULL DEFAULT false
);

CREATE INDEX scheduled_rider_date ON activity.scheduled_workouts (rider_id, scheduled_date ASC);

CREATE TABLE activity.provider_uploads (
    ride_id uuid NOT NULL,
    rider_id uuid NOT NULL REFERENCES activity.rider_profiles(id),
    provider text NOT NULL,
    external_id text,
    status text NOT NULL CHECK (status IN ('queued', 'uploading', 'sent', 'paused')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (rider_id, provider, ride_id)
);
