FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /source
COPY global.json Directory.Build.props ./
COPY src/Host/RideOS.Api/*.csproj src/Host/RideOS.Api/
COPY src/Modules/Workouts/RideOS.Modules.Workouts.Application/*.csproj src/Modules/Workouts/RideOS.Modules.Workouts.Application/
COPY src/Modules/Workouts/RideOS.Modules.Workouts.Domain/*.csproj src/Modules/Workouts/RideOS.Modules.Workouts.Domain/
COPY src/Modules/Workouts/RideOS.Modules.Workouts.Infrastructure/*.csproj src/Modules/Workouts/RideOS.Modules.Workouts.Infrastructure/
RUN dotnet restore src/Host/RideOS.Api/RideOS.Api.csproj
COPY src/ src/
RUN dotnet publish src/Host/RideOS.Api/RideOS.Api.csproj -c Release --no-restore -o /out --no-self-contained

FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=build /out .
ENV ASPNETCORE_ENVIRONMENT=Production
USER $APP_UID
EXPOSE 8080
ENTRYPOINT ["dotnet", "RideOS.Api.dll"]
