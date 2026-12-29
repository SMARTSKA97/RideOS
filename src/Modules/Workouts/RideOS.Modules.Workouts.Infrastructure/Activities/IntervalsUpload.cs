using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using RideOS.Modules.Workouts.Application.Activities;

namespace RideOS.Modules.Workouts.Infrastructure.Activities;

public sealed record IntervalsOptions(string ClientId, string ClientSecret, string Callback);

public sealed class IntervalsUpload(HttpClient client, IntervalsOptions options) : IActivityUpload
{
    public async Task<UploadOutcome> UploadAsync(Guid rideId, string code, string verifier, byte[] fit, CancellationToken cancellationToken)
    {
        using var form = new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["client_id"] = options.ClientId,
            ["client_secret"] = options.ClientSecret,
            ["redirect_uri"] = options.Callback,
            ["code"] = code,
            ["code_verifier"] = verifier
        });
        using var auth = await client.PostAsync("api/oauth/token", form, cancellationToken);
        if (!auth.IsSuccessStatusCode) return UploadOutcome.Denied;
        var grant = await auth.Content.ReadFromJsonAsync<JsonElement>(cancellationToken);
        if (!grant.TryGetProperty("access_token", out var token) || string.IsNullOrEmpty(token.GetString()) ||
            !grant.TryGetProperty("scope", out var scope) || scope.GetString()?.Split(',').Contains("ACTIVITY:WRITE") != true)
            return UploadOutcome.Denied;

        using var multipart = new MultipartFormDataContent();
        using var file = new ByteArrayContent(fit);
        file.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        multipart.Add(file, "file", "rideos.fit");
        using var upload = new HttpRequestMessage(HttpMethod.Post,
            $"api/v1/athlete/0/activities?external_id={rideId:D}&name=RideOS%20Indoor%20Ride");
        upload.Content = multipart;
        upload.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token.GetString());
        using var response = await client.SendAsync(upload, cancellationToken);
        return response.IsSuccessStatusCode ? UploadOutcome.Uploaded : UploadOutcome.Unconfirmed;
    }
}
