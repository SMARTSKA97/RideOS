using Npgsql;
using RideOS.Api.Activities;
using RideOS.Api.Sync;
using RideOS.Modules.Workouts.Application.Sync;
using RideOS.Modules.Workouts.Infrastructure.Sync;

var builder = WebApplication.CreateBuilder(args);
if (Environment.GetEnvironmentVariable("PORT") is { Length: > 0 } port)
{
    if (!int.TryParse(port, out var number) || number is < 1 or > 65535)
        throw new InvalidOperationException("PORT must be a valid TCP port.");

    builder.WebHost.UseUrls($"http://0.0.0.0:{number}");
}

var connectionString = builder.Configuration.GetConnectionString("RideOs");
if (!string.IsNullOrWhiteSpace(connectionString))
{
    builder.Services.AddSingleton(_ => NpgsqlDataSource.Create(connectionString));
    builder.Services.AddSingleton<ISyncStore, PostgresSyncStore>();
}
else
{
    builder.Services.AddSingleton<ISyncStore, InMemorySyncStore>();
}

builder.AddIntervals();
builder.AddStrava();
builder.Services.AddProblemDetails();
builder.Services.AddHealthChecks();

var app = builder.Build();
app.UseExceptionHandler();
if (app.Services.GetService<Microsoft.AspNetCore.Cors.Infrastructure.ICorsService>() != null) app.UseCors();
app.MapIntervals();
app.MapStrava();
app.MapSync();
app.MapHealthChecks("/api/v1/health");
app.Run();
