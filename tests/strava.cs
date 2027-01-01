#:project ../src/Modules/Workouts/RideOS.Modules.Workouts.Infrastructure/RideOS.Modules.Workouts.Infrastructure.csproj
#:property PublishAot=false
using System.Net;
using System.Net.Http.Json;
using RideOS.Modules.Workouts.Infrastructure.Activities;

using var client = new HttpClient(new StravaStub()) { BaseAddress = new Uri("https://example.invalid/") };
var provider = new StravaUpload(client, new("test", "fixture", "https://example.invalid/callback", "http://localhost"));
var result = await provider.UploadAsync(Guid.NewGuid(), "sample", new byte[20], CancellationToken.None);
if (result is not { Activity: 456, Indoor: false }) throw new InvalidOperationException("Missing activity confirmation");
Console.WriteLine("Mock Strava token, multipart FIT and delayed confirmation passed.");

sealed class StravaStub : HttpMessageHandler
{
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        if (request.RequestUri?.AbsolutePath == "/oauth/token" && request.Method == HttpMethod.Post)
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { access_token = "fixture" }) };
        if (request.Headers.Authorization?.ToString() != "Bearer fixture") throw new InvalidOperationException();
        if (request.RequestUri?.AbsolutePath == "/api/v3/uploads" && request.Method == HttpMethod.Post &&
            request.Content is MultipartFormDataContent content)
        {
            var fields = content.ToDictionary(part => part.Headers.ContentDisposition!.Name!.Trim('"'));
            if (await fields["trainer"].ReadAsStringAsync(ct) != "1" || await fields["data_type"].ReadAsStringAsync(ct) != "fit" ||
                (await fields["file"].ReadAsByteArrayAsync(ct)).Length != 20) throw new InvalidOperationException();
            return new(HttpStatusCode.Created) { Content = JsonContent.Create(new { id = 123 }) };
        }
        if (request.RequestUri?.AbsolutePath == "/api/v3/uploads/123" && request.Method == HttpMethod.Get)
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { id = 123, activity_id = 456 }) };
        if (request.RequestUri?.AbsolutePath == "/api/v3/activities/456" && request.Method == HttpMethod.Get)
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { id = 456, trainer = false, sport_type = "Ride" }) };
        throw new InvalidOperationException("Unexpected Strava request");
    }
}

