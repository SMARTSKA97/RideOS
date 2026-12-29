# Render quick start

1. Push the repository including Dockerfile and render.yaml. In Render select New → Blueprint, connect the repository, review the free web service and apply. Alternatively create a Docker Web Service with repository root context, ./Dockerfile and health path /api/v1/health. If repository access is unavailable use the registry instructions below.
2. The API binds Render PORT on all interfaces and defaults to 8080 in Docker. Open https://YOUR-SERVICE.onrender.com/api/v1/health and expect Healthy. This checks the HTTP process only. No database is required for the simulator.
3. Configure the production environment below before pushing to main. Keep Render set to wait for checks. Use backward-compatible SQL because the previous API may still be running during migration.

## Automatic Flyway migrations

In GitHub Settings → Environments create **production**, restrict deployments to the main branch and add these environment secrets. Leave required reviewers disabled for unattended deployment.

| Secret | Value |
|---|---|
| FLYWAY_URL | Direct Neon JDBC URL, for example `jdbc:postgresql://DIRECT_HOST:5432/rideos?sslmode=verify-full&sslfactory=org.postgresql.ssl.DefaultJavaSSLFactory` using the JVM trust store |
| FLYWAY_USER | Dedicated migration role with schema creation and Flyway history permissions |
| FLYWAY_PASSWORD | Password for that role |

Only pushes to main and manual runs targeting main execute production jobs. Local builds, local commits, pull requests and other branches run no pipeline jobs. The workflow checks all versioned SQL on a fresh PostgreSQL 18 service and runs tests/telemetry.sql. Only a push or manual run on main can migrate production, after both database and application checks pass. The first run applies all pending migrations, including V1 and V2 on an empty database. Missing secrets fail the production check even on an app-only push. No migration credentials belong in Render.

Production jobs run one at a time. Flyway validates checksums before applying pending SQL and validates again afterward. On failure inspect the job and database history before retrying. Use Actions → RideOS checks → Run workflow on main to retry. Never edit applied migrations or automatically clean, repair or baseline production.

## Local Flyway checks

Install the stable Flyway CLI with PostgreSQL support. Supply FLYWAY_URL, FLYWAY_USER and FLYWAY_PASSWORD through your shell or a secret manager. Use a direct Neon endpoint, for example jdbc:postgresql://DIRECT_HOST:5432/rideos?sslmode=verify-full with a trusted root certificate configured for the JDBC driver. Use a dedicated migration role with schema creation and history table privileges. Never add these credentials to the Docker build or API service.

~~~sh
flyway info
flyway migrate
flyway validate
~~~

Run from the repository root so flyway.toml resolves db/migrations. On an isolated test database run psql -X -v ON_ERROR_STOP=1 -f tests/telemetry.sql with PGHOST, PGDATABASE, PGUSER and authentication set for that same database. Use new versioned files for changes. Never edit applied migrations. Restore from backup or roll forward with corrective SQL if necessary. No EF migrations or startup DDL.

## One-second data contract

Store the UTC start instant and elapsed milliseconds from a monotonic clock. Persist active milliseconds separately so pauses do not shift wall time. Save each selected sensor notification once with its source and a ride-wide sequence number. On finalization set elapsed_ms to the exclusive ride end. Query activity.ride_seconds filtered by ride_id and ordered by elapsed_second. Each [n, n+1) window uses the last observed value per metric, breaking ties by sequence. The final partial second is included. Empty windows have zero packets and null metrics. Compute time-weighted analysis from raw readings, not this display projection. The projection cannot improve device accuracy or recover missing samples.

# Deployment checklist

The simulator is standalone. The API provides health checks and optional Intervals.icu uploads. Provision PostgreSQL before enabling production deployments. No deployment depends on granting a hosting provider GitHub access.

1. Run npm ci, npm test and npm run build in src/client. In Cloudflare Workers & Pages create a Pages Direct Upload project. Upload dist/rideos/browser with index.html at its root. Test the pages.dev URL. Direct Upload projects use direct uploads for subsequent releases too.
2. In Neon create a project near the Render service. Create a rideos database and a dedicated runtime role. Keep the owner connection separate for migrations. Use Connect to select database, role and pooled hostname for the API. Never copy secrets to Angular or commit connection details.
3. From the repository root with Docker running, replace YOUR_NAMESPACE below. Use a private Docker Hub repository and a read-only registry token on Render. Use a unique tag per build.

~~~sh
docker login
docker build --platform linux/amd64 -t YOUR_NAMESPACE/rideos-api:0.1.0 .
docker run --rm -p 8080:8080 YOUR_NAMESPACE/rideos-api:0.1.0
~~~

Visit http://localhost:8080/api/v1/health and stop the container. Run docker push YOUR_NAMESPACE/rideos-api:0.1.0. In Render create a Web Service from that existing image, leave PORT at the Render default, set ASPNETCORE_ENVIRONMENT=Production and health check path /api/v1/health. Check the public health URL. Select the previous image tag to roll back.

4. When enabling persistence, set ConnectionStrings__RideOS on Render using Npgsql format with Host, Database, Username, Password and SSL Mode=VerifyFull. Use a direct connection for the migration job. Grant runtime access only to required application tables and sequences. Configure an exact frontend CORS origin and real authentication before exposing rider data.
5. When GitHub access is restored, push main, check CI and create a production environment with protected deployment rules where available. Only add deployment secrets when a reviewed deploy workflow exists. Use CLOUDFLARE_API_TOKEN scoped to Pages edit, DOCKERHUB_TOKEN scoped to image publishing and RENDER_DEPLOY_HOOK_URL for deploys. Use variables for CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_PROJECT_NAME and DOCKERHUB_USERNAME. Keep deploy jobs off pull requests. Point Render to the new immutable image tag for each release. The workflow handles Flyway and signed Android releases. Render handles API deployment.
## Signed Android releases

Distribution uses [GitHub Releases](https://github.com/SMARTSKA97/RideOS/releases) for sideloading. Installation requires rider confirmation. No Play Store account is involved.

1. Configure the production database environment above. Create a separate GitHub environment named **android-release** restricted to main. Protect main and review workflow changes. For unattended releases leave required reviewers disabled.
2. Use the same private signing key for every update. Back it up offline. For a new app, generate a key outside the repository with JDK keytool. Skip generation if a signing identity already exists.

~~~powershell
$key = Join-Path $HOME 'rideos-release.jks'
keytool -genkeypair -keystore $key -storetype JKS -alias rideos -keyalg RSA -keysize 4096 -validity 10000
[Convert]::ToBase64String([IO.File]::ReadAllBytes($key)) | gh secret set ANDROID_KEYSTORE_BASE64 --env android-release
gh secret set ANDROID_KEYSTORE_PASSWORD --env android-release
gh secret set ANDROID_KEY_ALIAS --env android-release
gh secret set ANDROID_KEY_PASSWORD --env android-release
~~~

Enter the alias used above and both passwords when prompted. The key password may match the keystore password. Never commit the keystore or its base64 representation.

3. After the README device checklist, update the version and notes in src/client/src/app/release.json. In src/client run `npm version 0.1.1 --no-git-tag-version` with the same new version and commit both package files. Use increasing major.minor.patch values with each component below 1000. Android versionCode is 1 + major × 1000000 + minor × 1000 + patch.
4. Merge to main. The workflow tests and builds the release APK, waits for Flyway, signs and verifies the APK, and creates the version tag and GitHub Release with notes and a SHA-256 file. Ordinary pushes without a version change only run checks and migrations. Existing version tags are skipped.
5. To publish the initial untagged version or retry after a failed deployment, run **RideOS checks** manually on main and tick **Publish the current untagged Android version after checks**. Leave it unchecked for database-only retries. This also runs production Flyway. If a tag or draft already exists after a partial upload, inspect it before recovery. Never move a published tag.

## Intervals.icu uploads

Manual one-ride upload uses [Intervals.icu OAuth](https://forum.intervals.icu/t/intervals-icu-oauth-support/2759) with PKCE and the [activity upload API](https://forum.intervals.icu/t/intervals-icu-api-integration-cookbook/80090). It is disabled until configured.

1. Register an application with Intervals.icu and require PKCE. Register the exact HTTPS callback URL ending in /api/v1/intervals/callback.
2. Set Intervals__ClientId, Intervals__ClientSecret and Intervals__Callback in the API host environment. Set Intervals__WebOrigin to the exact published Angular origin. Android uses https://localhost. Protect server logs from request body, query string or token capture. Use a single trusted HTTPS origin for the API.
3. Set apiOrigin in src/client/src/app/core/integrations.json to that public API origin without a trailing slash, rebuild and sync Android. No secrets belong in this file. Absent credentials leave the API routes disabled.
4. Complete a real ride and export a local copy. Choose Upload to Intervals.icu, authorize ACTIVITY:WRITE, and paste the one-time callback value into the same RideOS screen within two minutes. Send FIT once. The server exchanges the code and sends the file to the authorized athlete. No token is saved. Revoke provider authorization in Intervals.icu settings.
5. A successful upload is marked locally and sends the ride UUID as external_id. If a request times out, check the provider before retrying. Cross-device deduplication, persistent retries and automatic upload remain pending. No production account has been tested.

## Release verification

Version 0.2.0 changes the Android version code. A push with the version bump to main requests a signed release through the production workflow. Test the APK on hardware before publishing. Public release metadata must be readable without authentication for update notices. The update dialog links to GitHub and leaves installation to the Android system.

## Local Docker stack (Web UI + API + PostgreSQL + Flyway)

Start Docker Desktop. From the repository root in PowerShell, run the following commands. Set POSTGRES_PORT to a free port if another project owns 5432. Use a private local password in the ignored .env file. Keep Neon credentials separate.

~~~powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
docker compose up -d --build
docker compose logs migrate
Invoke-RestMethod http://localhost:4200/api/v1/health
Invoke-RestMethod http://localhost:4200/api/v1/sync/status
docker compose exec db psql -U rideos -d rideos -c "SELECT version, success FROM flyway_schema_history ORDER BY installed_rank"
~~~

With default settings expect three successful migrations and persistent=false. The API has no PostgreSQL storage adapter. Its optional demo routes require Development and EnableDemoSync=true and lose their contents at restart. Keep them disabled for real data. The browser and APK each store their own records. Use Profile backup and restore for manual transfer and back up the receiving device first.

PostgreSQL 18 uses a new rideos_pg18 volume mounted at /var/lib/postgresql. Before recreating an existing stack, export the old database while its original container is available. The old mount may have put data in an anonymous volume. Keep the original volumes until a restore has been verified.

For live Angular editing, stop the Compose web container before using the same port. Run npm ci and npm start under src/client. Open http://localhost:4200. For Android Chrome with USB debugging authorized, run adb reverse tcp:4200 tcp:4200 and open that URL on the phone. This forwards the web server only.

For a LAN UI preview, set $env:WEB_BIND to your PC's private IPv4 address before starting Compose and use http://YOUR-PC-IP:4200. Use synthetic data on plain HTTP. Bluetooth and Intervals authorization need a supported secure context. Keep the database and API ports bound to loopback. The web container proxies /api/ including health and sync status.

## Local Android testing

### Option A: Via Docker (no Android Studio / SDK needed)

~~~powershell
docker compose --profile android run --rm --build android-build
~~~

The installable debug APK is written to `out/RideOS-debug.apk` (Gradle downloads are cached in the `rideos_gradle` volume).

### Option B: Natively with Android SDK

The repo targets **JDK 21** and **Android SDK 37** (`platforms;android-37`, `build-tools;37.0.0`).

1. Install **Android Studio** (or Android command-line tools) and install **Android SDK Platform 37** and **Build-Tools 37.0.0**.
2. Set `ANDROID_HOME` (typically `$env:LOCALAPPDATA\Android\Sdk`) and ensure `java -version` shows JDK 21 (Temurin 21).
3. Build the web app, sync Capacitor and compile the debug APK:

~~~powershell
cd src/client
npm ci
npm run android
cd android
.\gradlew.bat assembleDebug
~~~

The installable test APK is written to:
`src/client/android/app/build/outputs/apk/debug/app-debug.apk`

For an unsigned release APK, run `.\gradlew.bat assembleRelease` instead. Install on a connected phone with `adb install -r app\build\outputs\apk\debug\app-debug.apk` (or copy the APK to the phone and allow sideloading).

