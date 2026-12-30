# RideOS

**RideOS v1.3.0** is an offline-first indoor cycling training app for **Android** and **Web**, built with **Angular 21**, **Tailwind CSS 4**, **Capacitor 9**, **.NET 10**, and **PostgreSQL 18 (Flyway)**.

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
  - Automatic trainer slope matching up to your smart trainer's hardware limit, scaled by your hill-difficulty setting
  - Integrated distance (`km`) and exact positive elevation gain (`m`), including repeated loops and partial finishes
  - Export **FIT** and **TCX** files with full GPS map coordinates and altitude for **Strava** and **Intervals.icu**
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

### 2. Build the Android APK via Docker (Any PC / Server)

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

A persistent Docker volume (`rideos_android_keys`) keeps the signing key consistent across rebuilds so new test APKs upgrade cleanly in place.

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

- Automated unit tests (`ride.mjs` + `ble-compatibility.mjs`), protocol decoding/encoding, adapter selection, safety invariants, Angular production build, Capacitor Android sync, `.NET 10` build, and live TCX GPS/elevation upload to Strava are tracked in CI/handoff checks.
- **Physical Van Rysel D900 (`VANRYSEL-HT-5009`) compatibility**: nRF Connect confirmed GATT services (`0x1818`, `0x1816`, `0x180A`, `0xFE59`, `6e40fec1-...` with `fec2` NOTIFY and `fec3` WRITE/WRITE_WITHOUT_RESPONSE, Nordic UART `6e400001-...`, proprietary `8ce5cc01-...`) with FTMS `0x1826` absent. The rider reports a short physical ride with D900 telemetry, Amazfit T-Rex 3 HR and a successful Strava import. Trainer command effects and long-duration reliability still require validation.
- DFU (`0xFE59`), Nordic UART (`6e400001-...`), and proprietary characteristics (`8ce5cc01-...`) are never accessed automatically.

## Handoff Log

- **v1.3.0 guided spindown** — Open Devices → Trainer settings or a due Home reminder before starting a ride. With a trainer advertising FTMS spindown and working control and status subscriptions, choose Calibrate trainer. Warm up per the manufacturer, follow the trainer’s speed range and coast when prompted. Only a stop-pedalling cue followed by trainer success saves a date automatically. Cancellation or timeout requests a stop. Wait for the wheel to stop before retrying. Simulated Bluetooth tests cover this flow. Physical verification is pending.
- **Other connections** — FE-C over BLE still uses manual logging. The [D500/D900 guide](https://support.decathlon.co.uk/van-rysel-d500-d900) recommends OneLap Fit before first use and roughly every two weeks. Record successful external calibration in Trainer settings. Other trainers default to reminders off. Power-meter zero offset is tracked separately.

- **v1.3.0 Android data retention** — RideOS requests the system option to keep local app data during uninstall. Availability depends on the Android uninstaller. Before uninstalling, use Profile → Backup → Export and save the file outside RideOS. To verify on a test device, create a sample workout, select Keep app data during uninstall, reinstall the same signed build and check the workout library. Physical verification pending.

- **v1.3.0** — Smart trainer control & reliability: fixed control failure pause bug (`TrainerControl` / `RideSession`), added FE-C Page 71 & FTMS command acknowledgement tracking with stale/duplicate rejection and bounded timeouts, fixed mode-switching stale target reuse (`ERG → Resistance → ERG`), added pure trainer control modules (`src/workout/trainer/`), ERG low-cadence protection, stabilized route gradient controller, trainer settings & capability confidence matrix, live **Release trainer** control, recovery cards (**Trainer control lost**, **Cadence dropping**, **Trainer reconnected**), local trainer diagnostics export, and post-ride trainer performance report. Physical D900 command tests remain required before marking D900 control modes as confirmed.

- **v1.2.0 candidate** — [Release plan and physical acceptance checks](ROADMAP.md). Metric cards follow selected sources. External HR takes precedence over automatic relay assignment. FE-C source flags, stale readings, measured zeros and manual overrides have regression coverage. Clean install, 62 tests and Angular build passed. Repeat the two-device check on the release candidate before publishing.

- **v1.1.0** — Smart trainer compatibility & BLE discovery fix: unfiltered native scanning with app-level classification, 20 s scan with cancel/show-all toggle, `TrainerAdapter` abstraction (`FTMS`, `FE-C BLE`, `ReadOnly`), pure TS FE-C codec (`src/workout/fec-ble.ts`), BLE diagnostics panel with local JSON export, `BLUETOOTH_CONNECT` manifest permission, and 28 new deterministic BLE compatibility scenarios. Physical Van Rysel D900 validation remains pending.

---

## License

MIT
