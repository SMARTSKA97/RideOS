namespace RideOS.Modules.Workouts.Application.Activities;

public interface IStravaUpload
{
    Task<long?> UploadAsync(Guid rideId, string code, byte[] fit, CancellationToken cancellationToken);
}
