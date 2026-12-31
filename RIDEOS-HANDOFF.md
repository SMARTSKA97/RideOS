# RideOS handoff for another PC
Read AGENTS.md, README.md and ROADMAP.md. Inspect git status including untracked files before editing. The current changes are local. Preserve them.

The rider wants realistic grade-controlled simulation, no cadence-based easing on climbs, and downhill coasting without false pauses. Trainer is a Van Rysel D900 using FE-C over BLE. The original ride showed 341 unconfirmed commands out of 342 and downhill commands on climbs. The current build smooths noisy elevation, models power-based motion, previews valleys, ramps from neutral, requests status (71), weight configuration (55) and slope readback (51). Readback is not torque verification. Settings control gradient toughness. Other work includes the ride dashboard, map and Strava upload path.

109 tests passed, .NET Release and web builds, Android sync and Docker debug APK succeeded. APK is out/d900-test/RideOS-debug.apk, ignored by Git. Software replay at 100% with simulated silence and restarts gave 264 positive and 3 neutral seconds at grades >=5%. No physical confirmation yet.

Next task is to evaluate the new ride JSON, trainer diagnostics JSON and TCX if supplied. Check actual grade vs requested vs sent vs replies during low cadence, coasting and restarts. Keep personal ride files out of Git. Live Strava upload is unverified. Existing Docker Android signing volume stays on the original PC.
