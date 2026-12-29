using System.Text.Json;
using Npgsql;
using NpgsqlTypes;
using RideOS.Modules.Workouts.Application.Sync;

namespace RideOS.Modules.Workouts.Infrastructure.Sync;

/// <summary>
/// PostgreSQL implementation of <see cref="ISyncStore"/> targeting Flyway V3–V4 schema.
/// Uses parameterized async commands only; never executes DDL or migrations at runtime.
/// </summary>
public sealed class PostgresSyncStore(NpgsqlDataSource dataSource) : ISyncStore
{
    public bool IsPersistent => true;

    public async Task<SyncProfile?> GetProfileAsync(Guid riderId, CancellationToken ct)
    {
        const string sql = """
            SELECT id, display_name, ftp_watts, updated_at
            FROM activity.rider_profiles
            WHERE id = $1;
            """;

        await using var cmd = dataSource.CreateCommand(sql);
        cmd.Parameters.AddWithValue(riderId);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct)) return null;

        return new SyncProfile(
            reader.GetGuid(0),
            reader.GetString(1),
            reader.GetInt32(2),
            reader.GetFieldValue<DateTimeOffset>(3));
    }

    public async Task<SyncProfile> UpsertProfileAsync(SyncProfile profile, CancellationToken ct)
    {
        const string sql = """
            INSERT INTO activity.rider_profiles (id, display_name, ftp_watts, updated_at)
            VALUES ($1, $2, $3, now())
            ON CONFLICT (id) DO UPDATE
              SET display_name = EXCLUDED.display_name,
                  ftp_watts = EXCLUDED.ftp_watts,
                  updated_at = now()
            RETURNING id, display_name, ftp_watts, updated_at;
            """;

        await using var cmd = dataSource.CreateCommand(sql);
        cmd.Parameters.AddWithValue(profile.Id);
        cmd.Parameters.AddWithValue(profile.DisplayName.Trim());
        cmd.Parameters.AddWithValue(profile.FtpWatts);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        await reader.ReadAsync(ct);

        return new SyncProfile(
            reader.GetGuid(0),
            reader.GetString(1),
            reader.GetInt32(2),
            reader.GetFieldValue<DateTimeOffset>(3));
    }

    public async Task<IReadOnlyList<SyncWorkout>> ListWorkoutsAsync(Guid? riderId, DateTimeOffset since, CancellationToken ct)
    {
        const string sql = """
            SELECT id, rider_id, name, category, payload_json, updated_at, deleted
            FROM activity.workouts
            WHERE ($1::uuid IS NULL OR rider_id = $1)
              AND updated_at > $2
            ORDER BY updated_at DESC;
            """;

        await using var cmd = dataSource.CreateCommand(sql);
        cmd.Parameters.Add(new NpgsqlParameter { Value = riderId.HasValue ? riderId.Value : DBNull.Value, NpgsqlDbType = NpgsqlDbType.Uuid });
        cmd.Parameters.AddWithValue(since.ToUniversalTime());

        var rows = new List<SyncWorkout>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            rows.Add(new SyncWorkout(
                reader.GetGuid(0),
                reader.GetGuid(1),
                reader.GetString(2),
                reader.GetString(3),
                ParseJson(reader.GetString(4)),
                reader.GetFieldValue<DateTimeOffset>(5),
                reader.GetBoolean(6)));
        }
        return rows;
    }

    public async Task<SyncWorkout> UpsertWorkoutAsync(SyncWorkout workout, CancellationToken ct)
    {
        const string sql = """
            INSERT INTO activity.workouts (id, rider_id, name, category, payload_json, updated_at, deleted)
            VALUES ($1, $2, $3, $4, $5::jsonb, now(), $6)
            ON CONFLICT (id) DO UPDATE
              SET name = EXCLUDED.name,
                  category = EXCLUDED.category,
                  payload_json = EXCLUDED.payload_json,
                  updated_at = now(),
                  deleted = EXCLUDED.deleted
            RETURNING id, rider_id, name, category, payload_json, updated_at, deleted;
            """;

        var category = string.IsNullOrWhiteSpace(workout.Category) ? "custom" : workout.Category.Trim();
        var payload = workout.Payload.ValueKind == JsonValueKind.Undefined ? "{}" : workout.Payload.GetRawText();

        await using var cmd = dataSource.CreateCommand(sql);
        cmd.Parameters.AddWithValue(workout.Id);
        cmd.Parameters.AddWithValue(workout.RiderId);
        cmd.Parameters.AddWithValue(workout.Name.Trim());
        cmd.Parameters.AddWithValue(category);
        cmd.Parameters.AddWithValue(NpgsqlDbType.Jsonb, payload);
        cmd.Parameters.AddWithValue(workout.Deleted);

        await using var reader = await cmd.ExecuteReaderAsync(ct);
        await reader.ReadAsync(ct);

        return new SyncWorkout(
            reader.GetGuid(0),
            reader.GetGuid(1),
            reader.GetString(2),
            reader.GetString(3),
            ParseJson(reader.GetString(4)),
            reader.GetFieldValue<DateTimeOffset>(5),
            reader.GetBoolean(6));
    }

    public async Task<IReadOnlyList<SyncScheduled>> ListScheduledAsync(Guid? riderId, DateTimeOffset since, CancellationToken ct)
    {
        const string sql = """
            SELECT id, rider_id, scheduled_date, title, payload_json, updated_at, deleted
            FROM activity.scheduled_workouts
            WHERE ($1::uuid IS NULL OR rider_id = $1)
              AND updated_at > $2
            ORDER BY scheduled_date ASC;
            """;

        await using var cmd = dataSource.CreateCommand(sql);
        cmd.Parameters.Add(new NpgsqlParameter { Value = riderId.HasValue ? riderId.Value : DBNull.Value, NpgsqlDbType = NpgsqlDbType.Uuid });
        cmd.Parameters.AddWithValue(since.ToUniversalTime());

        var rows = new List<SyncScheduled>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            rows.Add(new SyncScheduled(
                reader.GetGuid(0),
                reader.GetGuid(1),
                reader.GetFieldValue<DateOnly>(2),
                reader.GetString(3),
                ParseJson(reader.GetString(4)),
                reader.GetFieldValue<DateTimeOffset>(5),
                reader.GetBoolean(6)));
        }
        return rows;
    }

    public async Task<SyncScheduled> UpsertScheduledAsync(SyncScheduled item, CancellationToken ct)
    {
        const string sql = """
            INSERT INTO activity.scheduled_workouts (id, rider_id, scheduled_date, title, payload_json, updated_at, deleted)
            VALUES ($1, $2, $3, $4, $5::jsonb, now(), $6)
            ON CONFLICT (id) DO UPDATE
              SET scheduled_date = EXCLUDED.scheduled_date,
                  title = EXCLUDED.title,
                  payload_json = EXCLUDED.payload_json,
                  updated_at = now(),
                  deleted = EXCLUDED.deleted
            RETURNING id, rider_id, scheduled_date, title, payload_json, updated_at, deleted;
            """;

        var payload = item.Payload.ValueKind == JsonValueKind.Undefined ? "{}" : item.Payload.GetRawText();

        await using var cmd = dataSource.CreateCommand(sql);
        cmd.Parameters.AddWithValue(item.Id);
        cmd.Parameters.AddWithValue(item.RiderId);
        cmd.Parameters.AddWithValue(item.ScheduledDate);
        cmd.Parameters.AddWithValue(item.Title.Trim());
        cmd.Parameters.AddWithValue(NpgsqlDbType.Jsonb, payload);
        cmd.Parameters.AddWithValue(item.Deleted);

        await using var reader = await cmd.ExecuteReaderAsync(ct);
        await reader.ReadAsync(ct);

        return new SyncScheduled(
            reader.GetGuid(0),
            reader.GetGuid(1),
            reader.GetFieldValue<DateOnly>(2),
            reader.GetString(3),
            ParseJson(reader.GetString(4)),
            reader.GetFieldValue<DateTimeOffset>(5),
            reader.GetBoolean(6));
    }

    public async Task<IReadOnlyList<SyncRideSummary>> ListRidesAsync(Guid? riderId, DateTimeOffset since, CancellationToken ct)
    {
        const string sql = """
            SELECT ride_id, rider_id, title, style, started_at, active_seconds,
                   avg_watts, peak_watts, ftp_test, checksum, updated_at, deleted
            FROM activity.ride_summaries
            WHERE ($1::uuid IS NULL OR rider_id = $1)
              AND updated_at > $2
            ORDER BY updated_at DESC;
            """;

        await using var cmd = dataSource.CreateCommand(sql);
        cmd.Parameters.Add(new NpgsqlParameter { Value = riderId.HasValue ? riderId.Value : DBNull.Value, NpgsqlDbType = NpgsqlDbType.Uuid });
        cmd.Parameters.AddWithValue(since.ToUniversalTime());

        var rows = new List<SyncRideSummary>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            rows.Add(new SyncRideSummary(
                reader.GetGuid(0),
                reader.GetGuid(1),
                reader.GetString(2),
                reader.GetString(3),
                reader.GetFieldValue<DateTimeOffset>(4),
                reader.GetInt32(5),
                reader.IsDBNull(6) ? null : reader.GetInt32(6),
                reader.IsDBNull(7) ? null : reader.GetInt32(7),
                reader.IsDBNull(8) ? null : reader.GetString(8),
                reader.GetString(9),
                reader.GetFieldValue<DateTimeOffset>(10),
                reader.GetBoolean(11)));
        }
        return rows;
    }

    public async Task<SyncRideSummary> UpsertRideAsync(SyncRideSummary ride, CancellationToken ct)
    {
        const string sql = """
            INSERT INTO activity.ride_summaries (
                ride_id, rider_id, title, style, started_at, active_seconds,
                avg_watts, peak_watts, ftp_test, checksum, updated_at, deleted
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), $11)
            ON CONFLICT (ride_id) DO UPDATE
              SET title = EXCLUDED.title,
                  style = EXCLUDED.style,
                  started_at = EXCLUDED.started_at,
                  active_seconds = EXCLUDED.active_seconds,
                  avg_watts = EXCLUDED.avg_watts,
                  peak_watts = EXCLUDED.peak_watts,
                  ftp_test = EXCLUDED.ftp_test,
                  checksum = EXCLUDED.checksum,
                  updated_at = now(),
                  deleted = EXCLUDED.deleted
            RETURNING ride_id, rider_id, title, style, started_at, active_seconds,
                      avg_watts, peak_watts, ftp_test, checksum, updated_at, deleted;
            """;

        var title = string.IsNullOrWhiteSpace(ride.Title) ? "Ride" : ride.Title.Trim();
        var style = ride.Style is "Workout" or "Free" or "Route" ? ride.Style : "Workout";

        await using var cmd = dataSource.CreateCommand(sql);
        cmd.Parameters.AddWithValue(ride.RideId);
        cmd.Parameters.AddWithValue(ride.RiderId);
        cmd.Parameters.AddWithValue(title);
        cmd.Parameters.AddWithValue(style);
        cmd.Parameters.AddWithValue(ride.StartedAt.ToUniversalTime());
        cmd.Parameters.AddWithValue(ride.ActiveSeconds);
        cmd.Parameters.Add(new NpgsqlParameter { Value = ride.AvgWatts.HasValue ? ride.AvgWatts.Value : DBNull.Value, NpgsqlDbType = NpgsqlDbType.Integer });
        cmd.Parameters.Add(new NpgsqlParameter { Value = ride.PeakWatts.HasValue ? ride.PeakWatts.Value : DBNull.Value, NpgsqlDbType = NpgsqlDbType.Integer });
        cmd.Parameters.Add(new NpgsqlParameter { Value = ride.FtpTest is not null ? ride.FtpTest : DBNull.Value, NpgsqlDbType = NpgsqlDbType.Text });
        cmd.Parameters.AddWithValue(ride.Checksum);
        cmd.Parameters.AddWithValue(ride.Deleted);

        await using var reader = await cmd.ExecuteReaderAsync(ct);
        await reader.ReadAsync(ct);

        return new SyncRideSummary(
            reader.GetGuid(0),
            reader.GetGuid(1),
            reader.GetString(2),
            reader.GetString(3),
            reader.GetFieldValue<DateTimeOffset>(4),
            reader.GetInt32(5),
            reader.IsDBNull(6) ? null : reader.GetInt32(6),
            reader.IsDBNull(7) ? null : reader.GetInt32(7),
            reader.IsDBNull(8) ? null : reader.GetString(8),
            reader.GetString(9),
            reader.GetFieldValue<DateTimeOffset>(10),
            reader.GetBoolean(11));
    }

    public async Task<int> AppendRideReadingsAsync(Guid rideId, SyncRideReadingsBatch batch, CancellationToken ct)
    {
        await using var conn = await dataSource.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);

        const string upsertRideSql = """
            INSERT INTO activity.rides (id, started_at, elapsed_ms, simulated)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (id) DO UPDATE
              SET elapsed_ms = GREATEST(COALESCE(activity.rides.elapsed_ms, 0), EXCLUDED.elapsed_ms),
                  simulated = activity.rides.simulated OR EXCLUDED.simulated;
            """;

        await using (var rideCmd = new NpgsqlCommand(upsertRideSql, conn, tx))
        {
            rideCmd.Parameters.AddWithValue(rideId);
            rideCmd.Parameters.AddWithValue(batch.StartedAt.ToUniversalTime());
            rideCmd.Parameters.AddWithValue(batch.ElapsedMs);
            rideCmd.Parameters.AddWithValue(batch.Simulated);
            await rideCmd.ExecuteNonQueryAsync(ct);
        }

        const string insertPacketSql = """
            INSERT INTO activity.readings (
                ride_id, sequence_no, elapsed_ms, active_ms, source_id, paused,
                power_w, cadence_rpm, heart_rate_bpm, speed_m_s, distance_m
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            ON CONFLICT (ride_id, sequence_no) DO NOTHING;
            """;

        var inserted = 0;
        await using (var pktCmd = new NpgsqlCommand(insertPacketSql, conn, tx))
        {
            var pRideId = pktCmd.Parameters.Add(new NpgsqlParameter { Value = rideId, NpgsqlDbType = NpgsqlDbType.Uuid });
            var pSeq = pktCmd.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Bigint });
            var pElapsed = pktCmd.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Bigint });
            var pActive = pktCmd.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Bigint });
            var pSource = pktCmd.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Text });
            var pPaused = pktCmd.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Boolean });
            var pPower = pktCmd.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Integer });
            var pCadence = pktCmd.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Numeric });
            var pHr = pktCmd.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Smallint });
            var pSpeed = pktCmd.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Numeric });
            var pDist = pktCmd.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Numeric });

            foreach (var packet in batch.Packets)
            {
                pRideId.Value = rideId;
                pSeq.Value = packet.SequenceNo;
                pElapsed.Value = packet.ElapsedMs;
                pActive.Value = packet.ActiveMs;
                pSource.Value = packet.SourceId.Trim();
                pPaused.Value = packet.Paused;
                pPower.Value = packet.PowerW.HasValue ? packet.PowerW.Value : DBNull.Value;
                pCadence.Value = packet.CadenceRpm.HasValue ? packet.CadenceRpm.Value : DBNull.Value;
                pHr.Value = packet.HeartRateBpm.HasValue ? packet.HeartRateBpm.Value : DBNull.Value;
                pSpeed.Value = packet.SpeedMS.HasValue ? packet.SpeedMS.Value : DBNull.Value;
                pDist.Value = packet.DistanceM.HasValue ? packet.DistanceM.Value : DBNull.Value;
                inserted += await pktCmd.ExecuteNonQueryAsync(ct);
            }
        }

        await tx.CommitAsync(ct);
        return inserted;
    }

    public async Task<IReadOnlyList<SyncReadingPacket>> ListRideReadingsAsync(Guid rideId, long fromSequence, int limit, CancellationToken ct)
    {
        const string sql = """
            SELECT sequence_no, elapsed_ms, active_ms, source_id, paused,
                   power_w, cadence_rpm, heart_rate_bpm, speed_m_s, distance_m
            FROM activity.readings
            WHERE ride_id = $1
              AND sequence_no >= $2
            ORDER BY elapsed_ms ASC, sequence_no ASC
            LIMIT $3;
            """;

        await using var cmd = dataSource.CreateCommand(sql);
        cmd.Parameters.AddWithValue(rideId);
        cmd.Parameters.AddWithValue(fromSequence);
        cmd.Parameters.AddWithValue(Math.Clamp(limit, 1, 2000));

        var rows = new List<SyncReadingPacket>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            rows.Add(new SyncReadingPacket(
                reader.GetInt64(0),
                reader.GetInt64(1),
                reader.GetInt64(2),
                reader.GetString(3),
                reader.GetBoolean(4),
                reader.IsDBNull(5) ? null : reader.GetInt32(5),
                reader.IsDBNull(6) ? null : reader.GetDecimal(6),
                reader.IsDBNull(7) ? null : reader.GetInt16(7),
                reader.IsDBNull(8) ? null : reader.GetDecimal(8),
                reader.IsDBNull(9) ? null : reader.GetDecimal(9)));
        }
        return rows;
    }

    private static JsonElement ParseJson(string raw)
    {
        using var doc = JsonDocument.Parse(raw);
        return doc.RootElement.Clone();
    }
}
