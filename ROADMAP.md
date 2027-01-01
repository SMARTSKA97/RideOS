# RideOS release and verification plan

Reviewed 30 December 2026 against d51ae84, the v1.0.0 audit and the reported D900 ride. Versions below are proposed release boundaries. A checked-in feature, a passing synthetic test and a physical test answer different questions.

## 1.6.0 - Physics, accuracy and data integrity

Power routes share a 50 ms simulation grid with offline replay. Review includes timing, trainer feedback, sensor gaps, energy estimates, saved FTP and a Garmin SDK check. Indoor exports omit coordinates by default. Terrain and trusted profile files require an explicit choice. Capture D900 and Android evidence and check live Strava classification before distribution. Original private recordings stay outside source control.

## D900 route test

Check weight readback and slope status in Controls. Compare target, transmitted grade and reported grade on a valley transition and a sustained low-cadence climb. Confirm the neutral restart ramp, coasting and release on hardware. Keep silent readback separate from rejection.

## Baseline and evidence

- **v1.0.0** introduced the hardware-only app. Five FTP protocols, workouts, cues, route loops, ride analytics, fitness trends, FIT/TCX and share cards are existing features. Keep regression coverage across releases. The legacy browser recovery script still looks for Simulator. Replace that fixture before counting it as coverage.
- **v1.1.0** added the BLE scanner, protocol classification, FE-C over BLE, FTMS and read-only adapters, diagnostics and command handling. This covers the D900 BLE transport. Direct ANT+ radio support and trainer-specific spindown are separate future work.
- **Rider report** confirms a short physical D900 ride, an Amazfit T-Rex 3 connected for HR, visible readings, route export and Strava import. The TCX alone cannot attribute each HR sample or identify a trainer acknowledgement. The rider noticed lighter resistance. ERG, grade following, load release and sustained background operation remain unverified. Keep private rides and BLE identifiers out of Git.
- **Application boundaries** keep protocol parsing, assignment, clocks, plans, route maths and exports in src/workout. Devices owns BLE and source lifecycle. The connection page renders state. Extract recording, control decisions and checkpoints from RideSession behind tests. Keep one .NET host with application ports, infrastructure adapters and immutable Flyway migrations. No database or control migration in 1.2.0.

## 1.2.0 · Sensor pairing and live readings

The old card fell back to the trainer even when the selected metric was empty. This is distinct from a recording fault. FE-C general page 16 uses byte 6 for HR and byte 7 bits 0–1 for the source. Reject source 0 and values 0 or 255. See [ANT+ Fitness Equipment profile, table 8-9](https://pdfcoffee.com/d000001231-antdeviceprofile-fitnessequipment-rev506pdf-pdf-free.html). FTMS needs the HR-present flag. Keep standard Bluetooth HR contact checks. Do not infer HR from a protocol badge.

**Assignment rule** Explicit selection wins. Otherwise prefer an external HR sensor over a trainer relay. An unassigned trainer metric needs valid telemetry. Keep measured zero for watts, speed and cadence. After four seconds of silence, show signal loss and wait for the selected source. An intentional removal releases the selection. Do not derive old missing values from nearby samples.

### Physical acceptance before publishing the release

| Scenario | Expected result |
| --- | --- |
| D900 alone with no HR broadcast | Trainer connected. Power, speed and cadence appear independently. HR says Tap to connect. No HR field in exported samples. |
| Watch first and trainer first | HR shows the watch in both orders. Trainer stays paired and continues supplying its other measurements. |
| Watch paired before first notification | Awaiting data, then Receiving data. Compare live BPM against the watch. |
| Stop HR broadcast for more than four seconds | Signal lost. No stale BPM and no silent trainer takeover. Resume the same source and verify recovery. |
| Trainer with a known valid relay | Relay works alone. Select the relay explicitly while the watch is connected and verify the choice survives the next packets. |
| External meter or cadence override | The trainer card keeps its own readings. Recorded data uses the override. Coast and verify zeros remain zeros. |
| Pause, resume, save, inspect | Compare source-labelled raw packets, per-second rows, FIT and TCX. Count missing seconds separately from measured zeros. Repeat with FTMS. |

## Reliability releases in priority order

### 1.3.0 · Trainer control stabilization

- Address the control failure race first. TrainerControl.fail clears active while RideSession checks active before failure. Latch interruption independently, pause on failure, cancel stale requests, require explicit reacquisition and never restore load on reconnect.
- Store per-trainer preferences only with consent. Remember preferred settings separately from live permission to write. Keep control disarmed on launch, resume after a disconnect and device changes. Verify conservative starting loads against reported device limits. Handle stalls, zero cadence, unknown limits, timeout, rejection and emergency stop. A successful BLE write does not prove resistance changed.
- Show actual and target watts, requested load, acknowledged load when known and measured feedback separately. Log protocol, mode changes, monotonic time, request, response, timeout and disconnect locally with redacted export. Check FE-C page 71 and FTMS indications. Treat calibration as pending until acknowledged.
- Validate a low-load free ride, short ERG steps, grade changes, pause and stop, then disconnect and reconnect. Compare commands against device telemetry in each test. Do not claim physical release without evidence.

### 1.5.0 · Route simulation and ride dashboard

Power-based route motion, climb and turn guidance, FE-C feedback and optional Strava uploads. Physical D900 and live upload verification remain open.

### 1.5.1 · Recording and recovery

- Replace duplicate full snapshots with an incremental packet journal, compact session header and atomic finalization that also clears checkpoint_packets for that ride. Restore wall-clock origin, active time, sequence, pause events, blocks, intensity, distance, elevation, lap boundaries and route position. Resume paused with control off.
- Diagnose gaps at notification, decoder, assignment, projection and export stages. Test stale data, measured zero, out-of-order packets, delayed timers, storage exhaustion and process death. Use deterministic synthetic streams in tests only. Confirm one recovered activity and no duplicate packets.
- Require a screen-off interval ride, forced termination and recovery, an hour-long ride and then multi-hour memory and battery measurements. Defer extending the six-hour structured limit until those checks pass.

### 1.5.2 · Sync fidelity and device linking

- Page all telemetry using fromSequence. Test 1,999, 2,000 and 2,001 packets and a 90-minute multi-source recording. Remove the fixed newest-100 history ceiling through resumable paging. Store speed in m/s and timestamps in milliseconds, preserving active and elapsed clocks. Version old units explicitly before converting any existing data.
- Restore blocks, sensor mode, events, route positions, laps and FTP context. Stage data locally until counts and ordering match. Retry interrupted downloads and advance the cursor only after durable storage. Scope cursors to server and rider. Handle deletes and conflicting edits explicitly.
- Link installations to a rider with revocable credentials. Restrict current shared-key deployments to private use. Require per-rider authorization and isolation tests before public hosting. Validate forward migrations on disposable PostgreSQL 18. Consider TimescaleDB only after measuring query performance and host support.
- Gate on Android to PostgreSQL to fresh browser round-trip with matching totals and decoded FIT/TCX timestamps, pauses and sensor gaps. Recovery on a second device must not require overwriting the original.

### Future · Intervals.icu delivery

- Trigger the same queue worker after finalization, on startup, reconnection, scheduled retry and manual send. Persist next attempt, use bounded backoff, recover abandoned uploads and pause on authentication failure. Unify API-key and OAuth duplicate records. Configure OAuth only when its server is available.
- Test offline finish, online finish, authorization refresh, restart, ambiguous upload acknowledgement and repeated manual send. Confirm one remote activity per ride. Retain FIT fallback. Verify 14-day plan import, repeated import, changes, cancellations and unsupported workout steps.

## Feature releases after reliability gates

| Version | Scope | Exit evidence |
| --- | --- | --- |
| 1.7.0 | Native Android recording and notification actions, Keystore-backed credentials, quick reconnect profiles, PWA shell and offline startup | Screen locked through transitions, recover after process death, private data excluded from cache, defer updates during a ride. |
| 1.8.0 | FTP-relative and absolute blocks, mixed ERG/free intervals, manual ERG and slope, quick rides by available time, ZWO/ERG/MRC export, FTP history, zones, plans and recovery weeks | Change FTP without altering historical watts, round-trip example workouts and gracefully reject unsupported targets. Include estimated energy only with a documented model and sufficient coverage. |
| 1.9.0 | Optional power-based virtual speed, automatic hill repeats, personal virtual elevation and brevet challenges, pacing, breaks, nutrition, VAM, checkpoints and reports | Test climbs, descents, partial loops and restarts against known profiles. Keep simulated distance separate from measured data. No organizer certification claims. |
| 2.0.0 | Optional LifeOS sign-in, HealthOS and Health Connect, readiness-aware suggestions, weekly reports and consistency goals | Consent, revocation, deletion and account isolation tests. Local riding still works without an account. |

## Release procedure

1. Keep release.json, package.json and both root lockfile versions equal. Android uses the release version for versionName. Gradle reserves versionCode from UTC seconds since 2025 plus 10,000,000 or the previous local code plus one, whichever is greater. Keep a shared Gradle home for concurrent builds. Independent machines need synchronized clocks and a check against the latest distributed code. Never reuse a published tag or installed release code. Recheck remote tags immediately before publication.
2. Run npm ci, npm test, npm run build and Capacitor sync under src/client. Verify .NET Release using the pinned SDK or the repository Docker build. Test clean Android assembly and upgrade from the preceding signed build using the same signing key. Confirm the announced changes and fixes appear.
3. Use scripts/android-release.mjs with BEFORE_SHA pointing to the prior release commit for a local version check. Keep publishing, production Flyway and signed APK upload in the existing main-branch workflow. Check workflow success and the actual APK before announcing availability. A debug APK is for testing only.
4. Keep a private backup before upgrades. If a release fails, disable affected control or sync, preserve original recordings and ship a higher version number. Never rewrite published tags or applied migrations.

### Signed Android updates

Verify the Test signing lineage on a phone upgrading from the archive APK. Check the installed data, folder access and version code. Keep production signing credentials separate.

### Android archive verification

Test access after restart, interrupted writes, revoked folder grants and restoring the previous backup on a separate installation.
