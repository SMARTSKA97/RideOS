namespace RideOS.Modules.Workouts.Application.Activities;

public enum UploadOutcome { Uploaded, Denied, Unconfirmed }

public interface IActivityUpload
{
    Task<UploadOutcome> UploadAsync(Guid rideId, string code, string verifier, byte[] fit, CancellationToken cancellationToken);
}
