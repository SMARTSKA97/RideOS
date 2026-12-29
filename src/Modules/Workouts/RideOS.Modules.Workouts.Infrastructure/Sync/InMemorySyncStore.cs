using System.Collections.Concurrent;
using RideOS.Modules.Workouts.Application.Sync;

namespace RideOS.Modules.Workouts.Infrastructure.Sync;

public sealed class InMemorySyncStore : ISyncStore
{
    private readonly ConcurrentDictionary<Guid, SyncProfile> _profiles = new();
    private readonly ConcurrentDictionary<Guid, SyncWorkout> _workouts = new();
    private readonly ConcurrentDictionary<Guid, SyncScheduled> _schedule = new();
    private readonly ConcurrentDictionary<Guid, SyncRideSummary> _rides = new();
    private readonly ConcurrentDictionary<Guid, ConcurrentDictionary<long, SyncReadingPacket>> _readings = new();

    public bool IsPersistent => false;

    public Task<SyncProfile?> GetProfileAsync(Guid riderId, CancellationToken ct) =>
        Task.FromResult(_profiles.TryGetValue(riderId, out var p) ? p : null);

    public Task<SyncProfile> UpsertProfileAsync(SyncProfile profile, CancellationToken ct)
    {
        var saved = profile with { DisplayName = profile.DisplayName.Trim(), UpdatedAt = DateTimeOffset.UtcNow };
        _profiles[saved.Id] = saved;
        return Task.FromResult(saved);
    }

    public Task<IReadOnlyList<SyncWorkout>> ListWorkoutsAsync(Guid? riderId, DateTimeOffset since, CancellationToken ct)
    {
        IReadOnlyList<SyncWorkout> rows = _workouts.Values
            .Where(w => (riderId is null || w.RiderId == riderId) && w.UpdatedAt > since)
            .OrderByDescending(w => w.UpdatedAt)
            .ToArray();
        return Task.FromResult(rows);
    }

    public Task<SyncWorkout> UpsertWorkoutAsync(SyncWorkout workout, CancellationToken ct)
    {
        var saved = workout with { Name = workout.Name.Trim(), UpdatedAt = DateTimeOffset.UtcNow };
        _workouts[saved.Id] = saved;
        return Task.FromResult(saved);
    }

    public Task<IReadOnlyList<SyncScheduled>> ListScheduledAsync(Guid? riderId, DateTimeOffset since, CancellationToken ct)
    {
        IReadOnlyList<SyncScheduled> rows = _schedule.Values
            .Where(s => (riderId is null || s.RiderId == riderId) && s.UpdatedAt > since)
            .OrderBy(s => s.ScheduledDate)
            .ToArray();
        return Task.FromResult(rows);
    }

    public Task<SyncScheduled> UpsertScheduledAsync(SyncScheduled item, CancellationToken ct)
    {
        var saved = item with { Title = item.Title.Trim(), UpdatedAt = DateTimeOffset.UtcNow };
        _schedule[saved.Id] = saved;
        return Task.FromResult(saved);
    }

    public Task<IReadOnlyList<SyncRideSummary>> ListRidesAsync(Guid? riderId, DateTimeOffset since, CancellationToken ct)
    {
        IReadOnlyList<SyncRideSummary> rows = _rides.Values
            .Where(r => (riderId is null || r.RiderId == riderId) && r.UpdatedAt > since)
            .OrderByDescending(r => r.UpdatedAt)
            .ToArray();
        return Task.FromResult(rows);
    }

    public Task<SyncRideSummary> UpsertRideAsync(SyncRideSummary ride, CancellationToken ct)
    {
        var saved = ride with
        {
            Title = string.IsNullOrWhiteSpace(ride.Title) ? "Ride" : ride.Title.Trim(),
            UpdatedAt = DateTimeOffset.UtcNow
        };
        _rides[saved.RideId] = saved;
        return Task.FromResult(saved);
    }

    public Task<int> AppendRideReadingsAsync(Guid rideId, SyncRideReadingsBatch batch, CancellationToken ct)
    {
        var bucket = _readings.GetOrAdd(rideId, _ => new ConcurrentDictionary<long, SyncReadingPacket>());
        var inserted = 0;
        foreach (var packet in batch.Packets)
        {
            if (bucket.TryAdd(packet.SequenceNo, packet))
                inserted++;
        }
        return Task.FromResult(inserted);
    }

    public Task<IReadOnlyList<SyncReadingPacket>> ListRideReadingsAsync(Guid rideId, long fromSequence, int limit, CancellationToken ct)
    {
        if (!_readings.TryGetValue(rideId, out var bucket))
            return Task.FromResult<IReadOnlyList<SyncReadingPacket>>([]);

        IReadOnlyList<SyncReadingPacket> rows = bucket.Values
            .Where(p => p.SequenceNo >= fromSequence)
            .OrderBy(p => p.ElapsedMs)
            .ThenBy(p => p.SequenceNo)
            .Take(Math.Clamp(limit, 1, 2000))
            .ToArray();
        return Task.FromResult(rows);
    }
}
