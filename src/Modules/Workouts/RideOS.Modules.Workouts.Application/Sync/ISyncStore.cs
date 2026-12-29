using System.Text.Json;

namespace RideOS.Modules.Workouts.Application.Sync;

public record SyncProfile(Guid Id, string DisplayName, int FtpWatts, DateTimeOffset UpdatedAt);

public record SyncWorkout(
    Guid Id,
    Guid RiderId,
    string Name,
    string Category,
    JsonElement Payload,
    DateTimeOffset UpdatedAt,
    bool Deleted = false);

public record SyncScheduled(
    Guid Id,
    Guid RiderId,
    DateOnly ScheduledDate,
    string Title,
    JsonElement Payload,
    DateTimeOffset UpdatedAt,
    bool Deleted = false);

public record SyncRideSummary(
    Guid RideId,
    Guid RiderId,
    string Title,
    string Style,
    DateTimeOffset StartedAt,
    int ActiveSeconds,
    int? AvgWatts,
    int? PeakWatts,
    string? FtpTest,
    string Checksum,
    DateTimeOffset UpdatedAt,
    bool Deleted = false);

public record SyncReadingPacket(
    long SequenceNo,
    long ElapsedMs,
    long ActiveMs,
    string SourceId,
    bool Paused,
    int? PowerW,
    decimal? CadenceRpm,
    short? HeartRateBpm,
    decimal? SpeedMS,
    decimal? DistanceM);

public record SyncRideReadingsBatch(
    DateTimeOffset StartedAt,
    long ElapsedMs,
    bool Simulated,
    IReadOnlyList<SyncReadingPacket> Packets);

/// <summary>
/// Application port for multi-device RideOS synchronization.
/// Production deployments bind <c>PostgresSyncStore</c> against Flyway V1–V4 tables.
/// </summary>
public interface ISyncStore
{
    bool IsPersistent { get; }
    Task<SyncProfile?> GetProfileAsync(Guid riderId, CancellationToken ct);
    Task<SyncProfile> UpsertProfileAsync(SyncProfile profile, CancellationToken ct);
    Task<IReadOnlyList<SyncWorkout>> ListWorkoutsAsync(Guid? riderId, DateTimeOffset since, CancellationToken ct);
    Task<SyncWorkout> UpsertWorkoutAsync(SyncWorkout workout, CancellationToken ct);
    Task<IReadOnlyList<SyncScheduled>> ListScheduledAsync(Guid? riderId, DateTimeOffset since, CancellationToken ct);
    Task<SyncScheduled> UpsertScheduledAsync(SyncScheduled item, CancellationToken ct);
    Task<IReadOnlyList<SyncRideSummary>> ListRidesAsync(Guid? riderId, DateTimeOffset since, CancellationToken ct);
    Task<SyncRideSummary> UpsertRideAsync(SyncRideSummary ride, CancellationToken ct);
    Task<int> AppendRideReadingsAsync(Guid rideId, SyncRideReadingsBatch batch, CancellationToken ct);
    Task<IReadOnlyList<SyncReadingPacket>> ListRideReadingsAsync(Guid rideId, long fromSequence, int limit, CancellationToken ct);
}
