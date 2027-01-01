namespace RideOS.Modules.Workouts.Application.Activities;

public sealed record StravaResult(long Activity, bool? Indoor);

public interface IStravaUpload
{
    Task<StravaResult?> UploadAsync(Guid rideId, string code, byte[] fit, CancellationToken cancellationToken);
}
