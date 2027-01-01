# RideOS

**RideOS v1.6.0** is an offline-first indoor cycling training app for **Android** and **Web**, built with **Angular 21**, **Tailwind CSS 4**, **Capacitor 9**, **.NET 10**, and **PostgreSQL 18 (Flyway)**.

It connects directly to real Bluetooth cycling hardware — **Smart trainers (FTMS and FE-C over BLE candidate support)** and **Classic speed, cadence, power, and heart rate sensors** — with structured workouts, FTP tests, GPX/TCX/FIT routes, Strava/Intervals.icu compatible exports, and optional self-hosted cloud sync.

---

## Features

- **Hardware-Only Bluetooth Riding**
  - Smart FTMS trainers (ERG power, resistance, and real trainer slope simulation read from Bluetooth `0x2AD5`)
  - Classic speed & cadence sensors with optional external power meter and heart rate monitor
  - Battery `%` indicators, low-battery warnings (`<= 20%`), bounded auto-reconnect, and power meter zero-offset calibration
  - Screen-wake lock, background foreground service, and media-style pause/resume/stop notification on Android
- **Structured Workouts & FTP Testing**
  - 7 preset workout categories including **5 global FTP test protocols**: Ramp, Ramp Lite, 20-min, 2×8-min, and 60-min
  - Automatic FTP estimation and 7-zone Coggan targets scaled to your saved FTP
  - Custom drag-and-reorder workout builder with ramps, repeat groups, cues, undo/redo, and difficulty preview
  - Import **ZWO**, **ERG**, **MRC**, and **FIT** workouts
  - Mid-ride **ERG / Resistance** toggle, `+30 s` / `Skip block` (disabled during Ramp FTP tests), `1 s / 3 s / 10 s` power smoothing, countdown beeps, and auto-pause
- **Routes, Climbs & Strava-Ready Maps**
  - Import **GPX**, **TCX**, and binary **FIT** route files
  - Set gradient toughness in Settings and follow the route map, turn cues, elevation profile and distance to the summit.
  - Use rider weight and live power to model speed, cornering and downhill coasting. Track distance and estimated elevation gain across laps and partial finishes.
  - Compare the target slope with the last grade sent to an FE-C trainer. Open Controls to check for trainer feedback.
  - Export indoor **FIT** and **TCX** without GPS, or select TCX with route, virtual FIT or route-only GPX to share coordinates.
- **Analytics, Motivation & Reminders**
  - Normalized Power (NP), Intensity Factor (IF), TSS, power duration curve, time in zones, aerobic drift (Pw:HR), and 60 s HR recovery
  - 42-day **Fitness (CTL)**, **Fatigue (ATL)**, and **Form (TSB)** dashboard, personal records, 7d/30d **RIDES / TIME / kJ / KM / ELEV** totals, 28-day heatmap, weekly goals, streaks, and badges
  - Smart next-workout suggestions with one-tap scheduling and instant Undo
  - Customizable **Hydration** (default 15 min) and **Nutrition** (default 30 min) ride reminders
  - Shareable **16:10** and **Portrait Story** PNG ride cards
- **Integrations, Privacy & Sync**
  - On-device **AES-GCM-256** encrypted storage for personal **Intervals.icu** API keys and server **Sync Keys** (excluded from backups)
  - Offline upload queue with retry and 14-day planned workout download from Intervals.icu
  - Optional two-way **PostgreSQL** sync for profiles, custom workouts, scheduled rides, ride summaries, and raw millisecond telemetry with server-side validation
  - Atomic validated offline JSON backup & restore
  - Modern Android **Material 3** dark UI with accent colors, pure-black OLED mode, and reduced motion

---

## Build & Run Anywhere with Docker (No GitHub Actions Required)

You do **not** need GitHub Actions or a locally installed Android SDK to build or deploy RideOS.

### 1. Run the Full Stack (Web + .NET API + Flyway + PostgreSQL 18)

```powershell
# Copy sample environment file and set your own passwords/keys
Copy-Item .env.example .env

# Start PostgreSQL 18, run Flyway migrations V1-V4, start API and Web UI
docker compose up -d --build
```

| Service | Default URL |
|---|---|
| Web app | `http://localhost:4200` |
| API health | `http://localhost:8080/api/v1/health` |
| Sync status | `http://localhost:8080/api/v1/sync/status` |
| PostgreSQL 18 | `localhost:5432` |

To enable persistent PostgreSQL sync in the API container, set these in `.env`:
- `RIDEOS_DB_CONNECTION` — runtime connection string (use a least-privilege role; keep Flyway migration credentials separate)
- `RIDEOS_SYNC_API_KEY` — long random secret required in `X-RideOS-Sync-Key`

### 2. Build a signed RideOS Test update on Windows

Use PowerShell 7.2+, Docker Desktop and JDK 21. Run from the project root on a PC with the provisioned Test signing identity.

    pwsh -File scripts/build-test-release.ps1

Install the highest numbered RideOS-Test APK in out/test-release. Only distribute the signed APK and its SHA-256 checksum. The unsigned intermediate cannot be installed. The Test package is app.rideos.indoor.test. Android 9+ uses the dedicated release key and a signed rotation from the original Test certificate. Android 8 retains the legacy key. Back up ride data first. After rotation, an older debug APK may no longer install over this channel. GitHub production uses app.rideos.indoor and its existing environment secrets.

#### Back up the Test signing identity before changing PCs

Keep the signing directory outside Git. Its Windows-protected password works only under the original profile. Use an encrypted NTFS drive and a new destination directory. The backup rewraps the release password using a passphrase you enter twice. Treat the whole folder as secret because it also contains the legacy debug key. Store the passphrase separately in a password manager. Transfer the files privately and grant the destination account access if necessary.

    pwsh -File scripts/backup-test-signer.ps1 -Folder E:\RideOS-Signing

On the second Windows PC, restore once before building. The tool refuses to overwrite an existing identity.

    pwsh -File scripts/backup-test-signer.ps1 -Restore -Folder E:\RideOS-Signing

#### Development-only debug APK via Docker

```powershell
docker compose --profile android run --rm --build android-build
```

The APK is written to:

```text
out/RideOS-debug.apk
```

Install onto a connected Android device with USB debugging enabled:

```powershell
adb install -r .\out\RideOS-debug.apk
```

The debug build uses the Docker debug key and the main package ID. Use the signed Test build above for RideOS Test updates.

### 3. Local Web Development (Optional)

```powershell
Set-Location src/client
npm ci
npm test
npm run build
npm start
```

Open `http://localhost:4200`. On an Android phone connected via USB:

```powershell
adb reverse tcp:4200 tcp:4200
```

Then visit `http://localhost:4200` in Chrome on the phone.

---

## Production Deployment Without GitHub Actions

1. **Provision PostgreSQL 18** (self-hosted container or managed host such as Neon).
2. **Run Flyway migrations** from `db/migrations/` (`V1`–`V4`) with a dedicated migration credential. Never run schema changes from the API process.
3. **Run the Docker stack** (`api` + `web`) on any VPS/server with HTTPS in front (e.g., Caddy or Nginx reverse proxy).
4. **Sign a production Android APK / AAB** using a private release keystore kept outside Git, and distribute via GitHub Releases or Google Play.
5. **Anti-cheat note**: RideOS removes synthetic riding modes from official builds and validates telemetry server-side (`403` for synthetic sources, `400` for implausible sensor values). For competitive leaderboards, pair your server with Google Play Integrity API attestation and per-rider accounts.

---

## Project Structure

```text
db/migrations/        Immutable Flyway SQL migrations (V1–V4)
src/Host/RideOS.Api/  .NET 10 minimal API host (health, Intervals, sync)
src/Modules/Workouts/ .NET modular monolith (Domain, Application, Infrastructure)
src/workout/          Pure TypeScript workout, FTP, route, analytics & export logic
src/client/           Angular 21 + Tailwind CSS 4 + Capacitor 9 Android app
tests/                Deterministic Node test suite (35/35 passing)
```

---

## Hardware Validation Status

- Automated unit tests (`ride.mjs` + `ble-compatibility.mjs`), protocol decoding/encoding, adapter selection, safety invariants, Angular production build, Capacitor Android sync, `.NET 10` build, and live indoor FIT upload to Strava are tracked in CI/handoff checks.
- **Physical Van Rysel D900 (`VANRYSEL-HT-5009`) compatibility**: nRF Connect confirmed GATT services (`0x1818`, `0x1816`, `0x180A`, `0xFE59`, `6e40fec1-...` with `fec2` NOTIFY and `fec3` WRITE/WRITE_WITHOUT_RESPONSE, Nordic UART `6e400001-...`, proprietary `8ce5cc01-...`) with FTMS `0x1826` absent. The rider reports a short physical ride with D900 telemetry, Amazfit T-Rex 3 HR and a successful Strava import. Trainer command effects and long-duration reliability still require validation.
- DFU (`0xFE59`), Nordic UART (`6e400001-...`), and proprietary characteristics (`8ce5cc01-...`) are never accessed automatically.

## Direct Strava upload

Open a completed hardware workout or ride in History. Choose **Upload to Strava**, authorize activity writing, return to RideOS and select **Send this workout**. If the browser cannot return the receipt automatically, paste it within two minutes. The upload includes the recorded FIT data, including available heart rate and route coordinates. The HR switch on the share card affects the image only. The upload button links to the activity after Strava confirms processing. Check Strava before repeating a pending or unconfirmed upload.

For deployment, register a Strava application with the callback domain of the RideOS API. Set these environment variables on the server.

- `Strava__ClientId` and `Strava__ClientSecret` from the application registration. Keep the secret in the server secret store.
- `Strava__Callback` to the public HTTPS API origin followed by `/api/v1/strava/callback`.
- `Strava__WebOrigin` to the HTTPS web client origin without a trailing slash. Capacitor Android also uses https://localhost.
- Set `apiOrigin` in `src/client/src/app/core/integrations.json` to the same API origin without a trailing slash before building and syncing Android. This origin is shared with Intervals.icu.

Use a single API instance or sticky routing for the short-lived in-memory receipts. Exclude callback query strings and upload bodies from request logs. Authorization is per upload. No refresh token or ride file is persisted by this integration. Run `dotnet run --file tests/strava.cs` for a synthetic HTTP transport test. See [Strava authorization](https://developers.strava.com/docs/authentication/) and [upload processing](https://developers.strava.com/docs/uploads/).

## Handoff Log

- **1.6.0 CI** The lockfile includes the two missing emnapi dependencies. Android builds continue without automatic publication when the previous SHA or release file is missing. Run `node --test tests/android-release.mjs` to check release decisions. See the [20-item verification register](V1.6.0-VERIFICATION.md) for device and platform checks.

- **TCX with route** exports recorded route coordinates for manual upload as `-route.tcx`. Indoor TCX and automatic uploads still exclude coordinates. Check indoor classification after uploading a route.

- **1.6.0** adds indoor export defaults, explicit coordinate sharing, loop modes, power gap coasting, FTP snapshots and route elevation checks. Direct Strava upload requests activity read access to check classification. A failed read leaves the upload intact. Check indoor status manually if unknown.
- Run `npm test` from `src/client` for synthetic replay and Garmin SDK checks. Use `replayPower(activity, selectedRoute, physics)` for power replay with the selected profile and version 2 settings. Power, cadence and HR are time-weighted inside populated seconds. The first observation represents the start of that second and later readings apply from their own timestamps. Entirely silent seconds stay empty. Older modeled routes without virtual speed omit speed in exports. Packet timing is relative to ride start on the JavaScript clock. Android BLE notification delivery uses milliseconds since boot. FE-C page 16 elapsed ticks and page 25 event counters are stored when received. The client prebuild script instruments the locked Bluetooth LE plugin to pass Android timing through the bridge. Run npm run build before direct Gradle builds. The periodic dropout cause remains unknown.
- Before public distribution verify Android background timing, D900 grade and mass response, live upload classification and historical rides with private local fixtures. Do not commit those recordings.

- **Android signing** — Test builds verify the original and successor certificate fingerprints and write a checksum. The Gradle code counter advances independently of the marketing version. Verify an in-place upgrade and archive access on the phone before distributing.

- **Android folder archive** — The Test APK uses the existing Test ID and signing key. Check the folder picker, restore and persistence after restart on Android.

- **v1.5.0** — Initial Android version code 1005001. This update adds route physics, climb guidance, FE-C feedback and optional Strava uploads. D900 hardware testing and live Strava verification remain pending.

- **Route physics and navigation** — Enter rider mass in Profile and enable road physics. A graded route with live power at start uses rider and bike mass, posture, gravity, rolling resistance, wheel inertia and estimated bend radius. Motion mode stays fixed for the ride. Wheel speed remains a sensor channel. Measured zero watts permits coasting, and power gaps over two seconds switch to passive motion bounded at ten seconds. The illustrated road, arrow and climb previews use course geometry. They are estimates, with no street tiles or surveyed turn instructions. Tested using deterministic packets and synthetic mobile browser rides. Physical trainer response remains unverified.

- **FE-C acknowledgements** — After a load write, RideOS requests one Page 71 status using Page 70 if no terminal response has arrived. The request stays in the same serialized operation and does not resend resistance. A pass must match the command and encoded target and pass sequence checks. Synthetic tests cover polling, mismatches, silence, rejection and rollover. Verify response counts on hardware. An acknowledgement does not measure pedal torque.

- **FE-C route verification** — Profile weights are sent via Page 55 for controlled FE-C routes. A Page 55 query checks both values. In allow-unconfirmed mode the Page 71 wait for slopes is capped at 900 ms, including the first write. On silence, Page 51 is queried at most once per ten seconds of changing commands. A reported slope is a setting, never a torque measurement. The descent preview uses the current speed to reserve time for the return to neutral. Each new control acquisition starts neutral. Trainer diagnostics retain the full session, including selected raw control feedback and sensor context. Test on the D900 with nRF Connect disconnected. Check Controls and export the diagnostics after a climb, coast and restart. Physical verification remains pending.

- **Navigation and layout** — Home opens Routes directly and shows power profiles for quick starts. Workouts separates the searchable library and calendar. Select a workout for scheduling and block details. Create groups interval and repeat tools under the profile. History prioritizes ride totals and the ride list. Open Training trends and records for analytics. Profile → Settings keeps gradient toughness visible. Verify portrait, landscape and status bar spacing on physical Android devices.

- **Ride dashboard and Strava** — Profile → Settings → Indoor cycling → Gradient toughness applies to the next route. The rolling power graph shows up to 90 seconds. The average uses one value per measured second across the ride, preserving zero and skipping gaps. The offline map, elevation and next 250 m grade use the imported route. The training load panel uses current FTP and measured seconds. Browser checks, the local OAuth callback test and Strava transport checks used synthetic data. Live Strava authorization, Android insets and physical trainer response remain unverified.

- **Automatic route slope** — Route rides display road grade and omit manual load controls. Settings retain the saved gradient toughness for the next ride. Verify that manual resistance remains available in Free Ride and that Release trainer remains accessible on routes.

- **Route trainer control** — Use Start with slope control on an imported route or Ride with slope control in the library. Guidance only opts out. Check that a trainer reporting no simulation support loses the slope option. Enable slope control while riding to join without pausing. FE-C begins at neutral and limits each grade change to one percentage point. After an unconfirmed slope write, permissive mode waits at most 900 ms for the next slope response. Strict confirmation is unchanged. Physical response and late acknowledgements need hardware testing.

- **Route ride hotfix** — Saved and new routes with repeated extreme grade reversals use a distance-weighted elevation profile during riding. Library elevation can differ from ridden gain. Route speed includes downhill momentum during zero-cadence coasting with continuous wheel packets. Sensor exports retain measured speed. Route auto-pause waits ten stationary seconds. Verify resistance and coasting on FE-C hardware, including missing confirmations. Client clean install, 102 tests, production build, Android sync and Release build with temporary .NET SDK 10.0.405 passed.

- **v1.3.0 guided spindown** — Open Devices → Trainer settings or a due Home reminder before starting a ride. With a trainer advertising FTMS spindown and working control and status subscriptions, choose Calibrate trainer. Warm up per the manufacturer, follow the trainer’s speed range and coast when prompted. Only a stop-pedalling cue followed by trainer success saves a date automatically. Cancellation or timeout requests a stop. Wait for the wheel to stop before retrying. Simulated Bluetooth tests cover this flow. Physical verification is pending.
- **Other connections** — FE-C over BLE still uses manual logging. The [D500/D900 guide](https://support.decathlon.co.uk/van-rysel-d500-d900) recommends OneLap Fit before first use and roughly every two weeks. Record successful external calibration in Trainer settings. Other trainers default to reminders off. Power-meter zero offset is tracked separately.

- **v1.3.0 Android data retention** — RideOS requests the system option to keep local app data during uninstall. Availability depends on the Android uninstaller. Before uninstalling, use Profile → Backup → Export and save the file outside RideOS. To verify on a test device, create a sample workout, select Keep app data during uninstall, reinstall the same signed build and check the workout library. Physical verification pending.

- **v1.3.0** — Smart trainer control & reliability: fixed control failure pause bug (`TrainerControl` / `RideSession`), added FE-C Page 71 & FTMS command acknowledgement tracking with stale/duplicate rejection and bounded timeouts, fixed mode-switching stale target reuse (`ERG → Resistance → ERG`), added pure trainer control modules (`src/workout/trainer/`), ERG low-cadence protection, stabilized route gradient controller, trainer settings & capability confidence matrix, live **Release trainer** control, recovery cards (**Trainer control lost**, **Cadence dropping**, **Trainer reconnected**), local trainer diagnostics export, and post-ride trainer performance report. Physical D900 command tests remain required before marking D900 control modes as confirmed.

- **v1.2.0 candidate** — [Release plan and physical acceptance checks](ROADMAP.md). Metric cards follow selected sources. External HR takes precedence over automatic relay assignment. FE-C source flags, stale readings, measured zeros and manual overrides have regression coverage. Clean install, 62 tests and Angular build passed. Repeat the two-device check on the release candidate before publishing.

- **v1.1.0** — Smart trainer compatibility & BLE discovery fix: unfiltered native scanning with app-level classification, 20 s scan with cancel/show-all toggle, `TrainerAdapter` abstraction (`FTMS`, `FE-C BLE`, `ReadOnly`), pure TS FE-C codec (`src/workout/fec-ble.ts`), BLE diagnostics panel with local JSON export, `BLUETOOTH_CONNECT` manifest permission, and 28 new deterministic BLE compatibility scenarios. Physical Van Rysel D900 validation remains pending.

---

## Shared Android archive

In Profile → Backup, tap **Link RideOS folder**. Create or choose **RideOS** under Internal storage and grant access. Keep the app open until saving finishes. This is an optional local copy. RideOS keeps its private database for normal riding.

- `Historical rides/YYYY/YYYY-MM-DD-id/ride.json` contains the ride, including original packets. A sibling `trainer.json` contains recorded diagnostics when available.
- `Routes/id.json` contains the imported route record. The top-level `trainer.json` contains current trainer preferences when a trainer profile is present.
- `Backups/RideOS-installation-0.json` and `-1.json` alternate as your library changes. Each installation uses a unique prefix. Use **Restore** with the latest complete file to merge history, routes, templates and scheduled workouts. Reconfigure rider preferences and reconnect sensors separately.

Keep the folder private. Files contain location and fitness data in plain JSON. Deleting a ride in the app or disconnecting the folder leaves existing copies on disk. Save now rewrites copies. If storage access is lost, reselect the folder. Back up to another device for protection against phone loss.

## License

MIT
