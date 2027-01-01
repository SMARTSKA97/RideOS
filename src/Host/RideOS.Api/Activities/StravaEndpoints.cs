using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Caching.Memory;
using RideOS.Modules.Workouts.Application.Activities;
using RideOS.Modules.Workouts.Infrastructure.Activities;

namespace RideOS.Api.Activities;

internal static class StravaEndpoints
{
    internal static void AddStrava(this WebApplicationBuilder builder)
    {
        var config = builder.Configuration.GetSection("Strava");
        if (config["ClientId"] is not { Length: > 0 } id || config["ClientSecret"] is not { Length: > 0 } secret ||
            config["Callback"] is not { Length: > 0 } callback) return;
        var origin = config["WebOrigin"] ?? "http://localhost:4200";
        foreach (var address in new[] { callback, origin })
            if (!Uri.TryCreate(address, UriKind.Absolute, out var uri) || uri.Scheme != "https" && !uri.IsLoopback)
                throw new InvalidOperationException("Strava URLs must use HTTPS or loopback.");
        builder.Services.AddSingleton(new StravaOptions(id, secret, callback, origin));
        builder.Services.AddMemoryCache();
        builder.Services.AddHttpClient<IStravaUpload, StravaUpload>(c =>
        {
            c.BaseAddress = new Uri("https://www.strava.com/");
            c.Timeout = TimeSpan.FromSeconds(20);
        }).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false });
        builder.Services.AddCors(o => o.AddPolicy("Strava", p => p.WithOrigins("https://localhost", origin)
            .WithMethods("POST").WithHeaders("content-type")));
    }

    private sealed record Ticket(Guid State, string Code);
    internal sealed record Request(Guid RideId, Guid State, Guid Receipt, byte[] Fit);

    internal static void MapStrava(this WebApplication app)
    {
        if (app.Services.GetService<StravaOptions>() is not { } options) return;
        var group = app.MapGroup("/api/v1/strava");
        group.MapGet("/authorize", (HttpContext ctx, Guid state) =>
        {
            if (state == Guid.Empty) return Results.BadRequest();
            ctx.Response.Headers.CacheControl = "no-store";
            ctx.Response.Cookies.Append("rideos-strava", state.ToString(), new CookieOptions
            {
                HttpOnly = true, SameSite = SameSiteMode.Lax, Secure = options.Callback.StartsWith("https:"),
                MaxAge = TimeSpan.FromMinutes(5), Path = "/api/v1/strava"
            });
            return Results.Redirect(QueryHelpers.AddQueryString("https://www.strava.com/oauth/authorize",
                new Dictionary<string,string?> { ["client_id"] = options.ClientId, ["redirect_uri"] = options.Callback,
                    ["response_type"] = "code", ["scope"] = "activity:write,activity:read", ["state"] = state.ToString() }));
        });
        group.MapGet("/callback", (HttpContext ctx, IMemoryCache cache, Guid state, string? scope, string? code) =>
        {
            ctx.Response.Headers.CacheControl = "no-store";
            ctx.Response.Headers["Referrer-Policy"] = "no-referrer";
            if (state == Guid.Empty || ctx.Request.Cookies["rideos-strava"] != state.ToString() ||
                code is not { Length: > 0 and <= 2048 } || scope?.Split(',').Contains("activity:write") != true)
                return Results.Text("Authorization failed. Return to RideOS and try again.");
            ctx.Response.Cookies.Delete("rideos-strava", new CookieOptions { Path = "/api/v1/strava" });
            var receipt = Guid.NewGuid();
            cache.Set(receipt, new Ticket(state, code), TimeSpan.FromMinutes(2));
            var target = System.Text.Json.JsonSerializer.Serialize(options.WebOrigin);
            var nonce = Guid.NewGuid().ToString("N");
            ctx.Response.Headers.ContentSecurityPolicy = $"default-src 'none'; script-src 'nonce-{nonce}'; frame-ancestors 'none'";
            return Results.Content($"""
                <!doctype html><meta name="viewport" content="width=device-width"><title>RideOS</title>
                <h2>Return to RideOS</h2><p>If prompted, paste this one-time receipt within two minutes. Keep it private.</p>
                <code>{receipt}</code>
                <script nonce="{nonce}">window.opener?.postMessage(["{state}","{receipt}"], {target})</script>
                """, "text/html");
        });
        group.MapPost("/upload", Upload).RequireCors("Strava").WithMetadata(new RequestSizeLimitAttribute(4000000));
    }

    private static async Task<IResult> Upload(Request request, IMemoryCache cache, IStravaUpload provider, CancellationToken ct)
    {
        if (request.RideId == Guid.Empty || request.Fit is not { Length: >= 14 and <= 2500000 } ||
            !request.Fit.AsSpan(8, 4).SequenceEqual(".FIT"u8))
            return Results.Problem(statusCode: 400, title: "Invalid ride file.");
        if (!cache.TryGetValue<Ticket>(request.Receipt, out var ticket) || ticket?.State != request.State)
            return Results.Problem(statusCode: 403, title: "Authorize again.");
        lock (ticket)
        {
            if (!cache.TryGetValue(request.Receipt, out _)) return Results.Problem(statusCode: 403, title: "Already used.");
            cache.Remove(request.Receipt);
        }
        try
        {
            var activity = await provider.UploadAsync(request.RideId, ticket.Code, request.Fit, ct);
            return activity is not null ? Results.Ok(activity) : Results.Accepted();
        }
        catch (Exception ex) when (!ct.IsCancellationRequested && ex is HttpRequestException or TaskCanceledException or System.Text.Json.JsonException)
        {
            return Results.Problem(statusCode: 502, title: "Upload unconfirmed. Check Strava before retrying.");
        }
    }
}

