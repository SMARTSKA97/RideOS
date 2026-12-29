using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;
using RideOS.Modules.Workouts.Application.Activities;
using RideOS.Modules.Workouts.Infrastructure.Activities;

namespace RideOS.Api.Activities;

internal static class IntervalsEndpoints
{
    internal static void AddIntervals(this WebApplicationBuilder builder)
    {
        var config = builder.Configuration.GetSection("Intervals");
        if (config["ClientId"] is not { Length: > 0 } id || config["ClientSecret"] is not { Length: > 0 } secret ||
            config["Callback"] is not { Length: > 0 } callback) return;
        if (!Uri.TryCreate(callback, UriKind.Absolute, out var uri) || uri.Scheme != "https" && !uri.IsLoopback)
            throw new InvalidOperationException("Intervals callback must use HTTPS or loopback.");
        builder.Services.AddSingleton(new IntervalsOptions(id, secret, callback));
        builder.Services.AddHttpClient<IActivityUpload, IntervalsUpload>(client =>
        {
            client.BaseAddress = new Uri("https://intervals.icu/");
            client.Timeout = TimeSpan.FromSeconds(30);
        }).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
        builder.Services.AddCors(options => options.AddPolicy("Intervals", policy =>
            policy.WithOrigins("https://localhost", config["WebOrigin"] ?? "http://localhost:4200")
                .WithMethods("POST").WithHeaders("content-type")));
    }

    internal static void MapIntervals(this WebApplication app)
    {
        if (app.Services.GetService<IntervalsOptions>() is not { } options) return;
        app.UseCors();
        var group = app.MapGroup("/api/v1/intervals");
        group.MapGet("/authorize", (string challenge, string state) =>
        {
            if (challenge.Length != 43 || !Guid.TryParse(state, out _)) return Results.BadRequest();
            return Results.Redirect(QueryHelpers.AddQueryString("https://intervals.icu/oauth/authorize",
                new Dictionary<string, string?>
                {
                    ["client_id"] = options.ClientId, ["redirect_uri"] = options.Callback,
                    ["scope"] = "ACTIVITY:WRITE", ["state"] = state,
                    ["code_challenge"] = challenge, ["code_challenge_method"] = "S256"
                }));
        });
        group.MapGet("/callback", (HttpContext context, string? state, string? code) =>
        {
            context.Response.Headers.CacheControl = "no-store";
            context.Response.Headers["Referrer-Policy"] = "no-referrer";
            context.Response.Headers["X-Content-Type-Options"] = "nosniff";
            if (!Guid.TryParse(state, out _) || string.IsNullOrWhiteSpace(code))
                return Results.Text("Authorization cancelled. Return to RideOS.");
            return Results.Text($"Return to RideOS and paste this one-time value within two minutes. Never share it.\n\n{state}.{code}");
        });
        group.MapPost("/upload", Upload).RequireCors("Intervals").WithMetadata(new RequestSizeLimitAttribute(4000000));
    }

    internal sealed record Request(Guid RideId, string Code, string Verifier, byte[] Fit);

    private static async Task<IResult> Upload(Request request, IActivityUpload provider, CancellationToken ct)
    {
        if (request.RideId == Guid.Empty || request.Code is not { Length: > 0 and <= 2048 } ||
            request.Verifier is not { Length: 43 } || request.Fit is not { Length: >= 14 and <= 2500000 } ||
            !request.Fit.AsSpan(8, 4).SequenceEqual(".FIT"u8))
            return Results.Problem(statusCode: 400, title: "Invalid ride or authorization.");
        try
        {
            var result = await provider.UploadAsync(request.RideId, request.Code, request.Verifier, request.Fit, ct);
            if (result == UploadOutcome.Uploaded) return Results.Ok();
            if (result == UploadOutcome.Denied) return Results.Problem(statusCode: 403, title: "Authorize the upload again.");
        }
        catch (Exception ex) when (!ct.IsCancellationRequested && ex is HttpRequestException or TaskCanceledException or System.Text.Json.JsonException)
        {
            // The remote service may have committed the activity before the response was lost.
        }
        return Results.Problem(statusCode: 502, title: "Upload unconfirmed. Check Intervals.icu before retrying.");
    }
}
