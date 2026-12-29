using Npgsql;
using RideOS.Modules.Workouts.Application.Sync;

namespace RideOS.Api.Sync;

public static class SyncEndpoints
{
    public static WebApplication MapSync(this WebApplication app)
    {
        var store = app.Services.GetRequiredService<ISyncStore>();
        var syncKey = app.Configuration["Sync:ApiKey"];
        var demoEnabled = app.Environment.IsDevelopment() && app.Configuration.GetValue<bool>("EnableDemoSync");
        var enabled = demoEnabled || !string.IsNullOrWhiteSpace(syncKey);

        app.MapGet("/api/v1/sync/status", () => Results.Ok(new
        {
            status = enabled ? (store.IsPersistent ? "ready" : "demo") : "disabled",
            mode = enabled ? (store.IsPersistent ? "postgresql" : "in-memory") : "none",
            persistent = store.IsPersistent,
            authRequired = !string.IsNullOrWhiteSpace(syncKey),
            serverTime = DateTimeOffset.UtcNow
        }));

        if (!enabled) return app;

        var group = app.MapGroup("/api/v1/sync");

        // Enforce X-RideOS-Sync-Key when configured (never allow unauthenticated production writes).
        group.AddEndpointFilter(async (context, next) =>
        {
            if (!string.IsNullOrWhiteSpace(syncKey))
            {
                var header = context.HttpContext.Request.Headers["X-RideOS-Sync-Key"].ToString();
                if (!string.Equals(header, syncKey, StringComparison.Ordinal))
                    return Results.Problem("Invalid or missing sync key.", statusCode: 401);
            }
            return await next(context);
        });

        group.MapGet("/profile/{riderId:guid}", async (Guid riderId, ISyncStore sync, CancellationToken ct) =>
            await sync.GetProfileAsync(riderId, ct) is { } profile ? Results.Ok(profile) : Results.NotFound());

        group.MapPut("/profile", async (SyncProfile body, ISyncStore sync, CancellationToken ct) =>
        {
            if (body.Id == Guid.Empty || string.IsNullOrWhiteSpace(body.DisplayName) || body.FtpWatts is < 30 or > 800)
                return Results.Problem("Valid rider id, display name and FTP (30–800 W) are required.", statusCode: 400);
            return Results.Ok(await sync.UpsertProfileAsync(body, ct));
        });

        group.MapGet("/workouts", async (Guid? riderId, DateTimeOffset? since, ISyncStore sync, CancellationToken ct) =>
            Results.Ok(await sync.ListWorkoutsAsync(riderId, since ?? DateTimeOffset.UnixEpoch, ct)));

        group.MapPut("/workouts", async (SyncWorkout body, ISyncStore sync, CancellationToken ct) =>
        {
            if (body.Id == Guid.Empty || body.RiderId == Guid.Empty || string.IsNullOrWhiteSpace(body.Name))
                return Results.Problem("Valid workout id, riderId and name are required.", statusCode: 400);
            return await ExecuteWriteAsync(() => sync.UpsertWorkoutAsync(body, ct));
        });

        group.MapGet("/schedule", async (Guid? riderId, DateTimeOffset? since, ISyncStore sync, CancellationToken ct) =>
            Results.Ok(await sync.ListScheduledAsync(riderId, since ?? DateTimeOffset.UnixEpoch, ct)));

        group.MapPut("/schedule", async (SyncScheduled body, ISyncStore sync, CancellationToken ct) =>
        {
            if (body.Id == Guid.Empty || body.RiderId == Guid.Empty || string.IsNullOrWhiteSpace(body.Title))
                return Results.Problem("Valid schedule id, riderId and title are required.", statusCode: 400);
            return await ExecuteWriteAsync(() => sync.UpsertScheduledAsync(body, ct));
        });

        group.MapGet("/rides", async (Guid? riderId, DateTimeOffset? since, ISyncStore sync, CancellationToken ct) =>
            Results.Ok(await sync.ListRidesAsync(riderId, since ?? DateTimeOffset.UnixEpoch, ct)));

        group.MapPut("/rides", async (SyncRideSummary body, ISyncStore sync, CancellationToken ct) =>
        {
            if (body.RideId == Guid.Empty || body.RiderId == Guid.Empty || body.ActiveSeconds < 0 || string.IsNullOrWhiteSpace(body.Checksum))
                return Results.Problem("Valid rideId, riderId, activeSeconds and checksum are required.", statusCode: 400);
            return await ExecuteWriteAsync(() => sync.UpsertRideAsync(body, ct));
        });

        group.MapPost("/rides/batch", async (IReadOnlyList<SyncRideSummary> items, ISyncStore sync, CancellationToken ct) =>
        {
            if (items.Count > 200)
                return Results.Problem("Maximum 200 ride summaries per batch.", statusCode: 400);
            try
            {
                var saved = new List<SyncRideSummary>(items.Count);
                foreach (var item in items)
                {
                    if (item.RideId == Guid.Empty || item.RiderId == Guid.Empty || item.ActiveSeconds < 0 || string.IsNullOrWhiteSpace(item.Checksum))
                        return Results.Problem("Batch contains an invalid ride summary.", statusCode: 400);
                    saved.Add(await sync.UpsertRideAsync(item, ct));
                }
                return Results.Ok(new { saved = saved.Count, serverTime = DateTimeOffset.UtcNow });
            }
            catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.ForeignKeyViolation)
            {
                return Results.Problem("Sync the rider profile before uploading rides.", statusCode: 400);
            }
        });

        group.MapPost("/rides/{rideId:guid}/readings", async (Guid rideId, SyncRideReadingsBatch body, ISyncStore sync, CancellationToken ct) =>
        {
            if (rideId == Guid.Empty || body.ElapsedMs < 0)
                return Results.Problem("Valid rideId and non-negative elapsedMs are required.", statusCode: 400);
            if (body.Simulated)
                return Results.Problem("Simulated rides are not accepted by the server.", statusCode: 403);
            if (body.Packets.Count > 2000)
                return Results.Problem("Maximum 2000 telemetry packets per batch.", statusCode: 400);
            foreach (var p in body.Packets)
            {
                if (p.SequenceNo < 0 || p.ElapsedMs < 0 || p.ActiveMs < 0 || p.ActiveMs > p.ElapsedMs || string.IsNullOrWhiteSpace(p.SourceId))
                    return Results.Problem("Packet has invalid sequence, timing or sourceId.", statusCode: 400);
                if (IsForbiddenSource(p.SourceId))
                    return Results.Problem("Simulated or synthetic sensor sources are not accepted.", statusCode: 403);
                if (p.PowerW is < 0 or > 2500 || p.CadenceRpm is < 0 or > 250 || p.HeartRateBpm is < 25 or > 240 || p.SpeedMS is < 0 or > 35 || p.DistanceM is < 0)
                    return Results.Problem("Packet contains an implausible or out-of-range sensor reading.", statusCode: 400);
            }
            var inserted = await sync.AppendRideReadingsAsync(rideId, body, ct);
            return Results.Ok(new { rideId, received = body.Packets.Count, inserted });
        });

        group.MapGet("/rides/{rideId:guid}/readings", async (Guid rideId, long? fromSequence, int? limit, ISyncStore sync, CancellationToken ct) =>
        {
            if (rideId == Guid.Empty)
                return Results.Problem("Valid rideId is required.", statusCode: 400);
            var rows = await sync.ListRideReadingsAsync(rideId, Math.Max(0, fromSequence ?? 0), Math.Clamp(limit ?? 2000, 1, 2000), ct);
            return Results.Ok(rows);
        });

        return app;
    }

    private static readonly string[] ForbiddenSources = ["simulator", "sim", "mock", "fake", "synthetic", "test"];

    private static bool IsForbiddenSource(string sourceId)
    {
        var normalized = sourceId.Trim().ToLowerInvariant();
        return ForbiddenSources.Any(f => normalized == f || normalized.StartsWith(f + "-", StringComparison.Ordinal) || normalized.StartsWith(f + "_", StringComparison.Ordinal));
    }

    private static async Task<IResult> ExecuteWriteAsync<T>(Func<Task<T>> action)
    {
        try
        {
            return Results.Ok(await action());
        }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.ForeignKeyViolation)
        {
            return Results.Problem("Sync the rider profile before uploading child records.", statusCode: 400);
        }
    }
}
