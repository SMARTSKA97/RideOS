using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Serialization;
using RideOS.Modules.Workouts.Application.Activities;

namespace RideOS.Modules.Workouts.Infrastructure.Activities;

public sealed record StravaOptions(string ClientId, string ClientSecret, string Callback, string WebOrigin);

public sealed class StravaUpload(HttpClient client, StravaOptions options) : IStravaUpload
{
    private sealed record Grant([property: JsonPropertyName("access_token")] string? Token);
    private sealed record Upload(long Id, string? Error, [property: JsonPropertyName("activity_id")] long? Activity);

    public async Task<long?> UploadAsync(Guid rideId, string code, byte[] fit, CancellationToken cancellationToken)
    {
        using var fields = new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["client_id"] = options.ClientId, ["client_secret"] = options.ClientSecret,
            ["code"] = code, ["grant_type"] = "authorization_code"
        });
        using var auth = await client.PostAsync("oauth/token", fields, cancellationToken);
        auth.EnsureSuccessStatusCode();
        var grant = await auth.Content.ReadFromJsonAsync<Grant>(cancellationToken);
        if (grant?.Token is not { Length: > 0 } token) throw new HttpRequestException();

        using var body = new MultipartFormDataContent();
        body.Add(new StringContent("fit"), "data_type");
        body.Add(new StringContent("1"), "trainer");
        body.Add(new StringContent(rideId.ToString()), "external_id");
        body.Add(new ByteArrayContent(fit), "file", $"{rideId}.fit");
        async Task<Upload> Send(HttpRequestMessage request)
        {
            using (request)
            {
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
                using var response = await client.SendAsync(request, cancellationToken);
                response.EnsureSuccessStatusCode();
                var upload = await response.Content.ReadFromJsonAsync<Upload>(cancellationToken);
                if (upload is not { Id: > 0 } || !string.IsNullOrEmpty(upload.Error)) throw new HttpRequestException();
                return upload;
            }
        }
        var current = await Send(new(HttpMethod.Post, "api/v3/uploads") { Content = body });
        for (var i = 0; i < 8 && current.Activity is not > 0; i++)
        {
            await Task.Delay(TimeSpan.FromSeconds(2), cancellationToken);
            current = await Send(new(HttpMethod.Get, $"api/v3/uploads/{current.Id}"));
        }
        return current.Activity is > 0 ? current.Activity : null;
    }
}
