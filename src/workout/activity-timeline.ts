import type { Activity } from './activity';
import { activityRows } from './export-normalizer.ts';

export function timeline(ride: Activity) {
  const rows = activityRows(ride);
  const timer = ride.events.at(-1)?.active ?? rows.length;
  const elapsed = (ride.events.at(-1)?.offset ?? timer * 1000) / 1000;
  let moving = 0, coasting = 0, pedalling = 0, missing = 0, hr = 0, meters = 0;
  let inconsistent = false, speedGaps = 0, peak = 0, speedSum = 0;
  for (const row of rows) {
    if (row.watts === undefined) missing++;
    if (row.hr !== undefined) hr++;
    if (row.speed === undefined) speedGaps++;
    else {
      speedSum += row.speed;
      peak = Math.max(peak, row.speed);
    }
    if ((row.cadence ?? 0) > 0) pedalling++;
    if ((row.speed ?? 0) > 0) {
      moving++;
      if (row.watts === 0 && row.cadence === 0) coasting++;
    }
    if (row.meters !== undefined && row.meters < meters) inconsistent = true;
    meters = row.meters ?? meters + (row.speed ?? 0);
  }
  if (ride.routeMeters !== undefined && Math.abs(meters - ride.routeMeters) > 1) inconsistent = true;
  return { elapsed, timer, paused: Math.max(0, elapsed - timer), moving, coasting, pedalling, missing,
    inconsistent, speedGaps, average: rows.length === speedGaps ? null : speedSum / (rows.length - speedGaps),
    peak: rows.length === speedGaps ? null : peak,
    hrCoverage: Math.round(100 * hr / Math.max(1, rows.length)) };
}
