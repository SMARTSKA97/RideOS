import type { Activity, Second } from './activity';

export function resolveActivitySpeed(ride: Activity, row: Second) {
  if (ride.routeMotion || row.virtualSpeedMs !== undefined) return row.virtualSpeedMs;
  return row.speed;
}

export function activityRows(ride: Activity, coordinates = false) {
  return ride.rows.map(row => ({
    ...row, speed: resolveActivitySpeed(ride, row),
    lat: coordinates ? row.lat : undefined, lon: coordinates ? row.lon : undefined
  }));
}

type FitRecord = {
  speed?: number; distance?: number; altitude?: number; power?: number;
  cadence?: number; heartRate?: number; positionLat?: number; positionLong?: number;
};

export function verifyIndoor(ride: Activity, records: FitRecord[],
  session?: { subSport?: string | number; totalDistance?: number; totalAscent?: number }) {
  const problems = new Set<string>();
  function compare(field: string, expected?: number, actual?: number, tolerance = 0) {
    if (expected === actual) return;
    if (expected === undefined || actual === undefined || !Number.isFinite(actual) ||
        Math.abs(expected - actual) > tolerance) problems.add(field);
  }
  if (session?.subSport !== 'indoorCycling' && session?.subSport !== 6) problems.add('sport');
  if (records.length !== ride.rows.length) problems.add('sample count');
  let distance: number | undefined;
  for (const [i, row] of ride.rows.entries()) {
    const record = records[i];
    if (!record) break;
    if (record.positionLat !== undefined || record.positionLong !== undefined) problems.add('GPS');
    const speed = resolveActivitySpeed(ride, row);
    if (row.meters !== undefined || speed !== undefined) {
      distance = row.meters ?? (distance ?? 0) + (speed ?? 0);
      compare('distance', distance, record.distance, .01);
    }
    compare('speed', speed, record.speed, .001);
    compare('power', row.watts, record.power, .51);
    compare('heart rate', row.hr, record.heartRate, .51);
    compare('cadence', row.cadence, record.cadence, .51);
    compare('altitude', row.elevation, record.altitude, .101);
  }
  compare('total distance', ride.routeMeters ?? distance, session?.totalDistance, 1);
  if (ride.elevationGainM !== undefined) compare('ascent', ride.elevationGainM, session?.totalAscent, .51);
  return [...problems];
}
