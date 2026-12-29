import type { Activity, Second } from './activity';

function laps(ride: Activity) {
  const groups: Second[][] = [];
  for (const row of ride.rows) (groups[row.block] ??= []).push(row);
  return groups;
}

function timer(ride: Activity) {
  const duration = ride.rows.length * 1000;
  if (ride.mode === 'Simulator') return [{offset: 0, running: true}, {offset: duration, running: false}];
  const end = ride.events.at(-1)!;
  return ride.events.map(e => ({offset: Math.min(e.offset, end.offset), running: e.running}));
}

export function tcx(ride: Activity) {
  if (ride.mode === 'Simulator') throw new Error('Simulated rides cannot be exported to TCX.');
  const iso = (ms: number) => new Date(ride.start + ms).toISOString();
  let distance = 0;
  const xml = laps(ride).map(group => {
    const initial = distance;
    const points = group.map(r => {
      distance = r.meters ?? distance + (r.speed ?? 0);
      const speed = r.speed === undefined ? '' : '<Speed>' + r.speed.toFixed(3) + '</Speed>';
      const watts = r.watts === undefined ? '' : '<Watts>' + r.watts + '</Watts>';
      const pos = r.lat !== undefined && r.lon !== undefined
        ? '<Position><LatitudeDegrees>' + r.lat.toFixed(6) + '</LatitudeDegrees><LongitudeDegrees>' + r.lon.toFixed(6) + '</LongitudeDegrees></Position>'
        : '';
      const alt = r.elevation !== undefined ? '<AltitudeMeters>' + r.elevation.toFixed(1) + '</AltitudeMeters>' : '';
      return '<Trackpoint><Time>' + iso(r.offset) + '</Time>' + pos + alt +
        (speed || r.meters !== undefined ? '<DistanceMeters>' + distance.toFixed(2) + '</DistanceMeters>' : '') +
        (r.hr === undefined ? '' : '<HeartRateBpm><Value>' + r.hr + '</Value></HeartRateBpm>') +
        (r.cadence === undefined || r.cadence > 254 ? '' : '<Cadence>' + Math.round(r.cadence) + '</Cadence>') +
        (speed || watts ? '<Extensions><TPX xmlns="http://www.garmin.com/xmlschemas/ActivityExtension/v2">' +
          speed + watts + '</TPX></Extensions>' : '') + '</Trackpoint>';
    }).join('');
    return '<Lap StartTime="' + iso(group[0].offset) + '"><TotalTimeSeconds>' + group.length +
      '</TotalTimeSeconds><DistanceMeters>' + (distance - initial).toFixed(2) +
      '</DistanceMeters><Calories>0</Calories><Intensity>Active</Intensity><TriggerMethod>Manual</TriggerMethod><Track>' +
      points + '</Track></Lap>';
  }).join('');
  return '<?xml version="1.0" encoding="UTF-8"?><TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"><Activities><Activity Sport="Biking"><Id>' +
    iso(0) + '</Id>' + xml + '<Notes>RideOS ' + ride.mode + '</Notes></Activity></Activities></TrainingCenterDatabase>';
}

// FIT protocol 1.0, little-endian definitions. Invalid unsigned fields are all ones.
export function fit(ride: Activity) {
  if (ride.mode === 'Simulator') throw new Error('Simulated rides cannot be exported to FIT.');
  const bytes: number[] = [];
  function put(value: number | undefined, width: number, signed = false) {
    const n = value === undefined ? (signed ? (width === 4 ? 0x7fffffff : 0x7fff) : -1) : Math.round(value);
    for (let i = 0; i < width; i++) bytes.push((n >>> (8 * i)) & 255);
  }
  const sizes: Record<number,number> = {0:1, 2:1, 132:2, 133:4, 134:4, 140:4};
  function define(local: number, global: number, fields: number[][]) {
    bytes.push(64 + local, 0, 0, global, 0, fields.length);
    for (const [id,type] of fields) bytes.push(id, sizes[type], type);
    return (...values: (number | undefined)[]) => {
      bytes.push(local);
      fields.forEach(([,type], i) => put(values[i], sizes[type], type === 133));
    };
  }
  const timestamp = (offset: number) => Math.floor((ride.start + offset) / 1000) - 631065600;
  const start = timestamp(0);
  put(12,1); put(16,1); put(2100,2); put(0,4);
  bytes.push(46,70,73,84);
  const u16 = 132, s32 = 133, u32 = 134, ts = [253,u32];
  const hasGeo = ride.rows.some(r => r.lat !== undefined || r.lon !== undefined || r.elevation !== undefined);
  const file = define(0, 0, [[0,0],[1,u16],[2,u16],[3,140],[4,u32]]);
  file(4, 255, 1, 1, start);
  const event = define(1, 21, [ts,[0,0],[1,0]]);
  const record = define(2, 20, hasGeo
    ? [ts,[0,s32],[1,s32],[2,u16],[3,2],[4,2],[5,u32],[6,u16],[7,u16]]
    : [ts,[3,2],[4,2],[5,u32],[6,u16],[7,u16]]);
  const common = [ts,[254,u16],[2,u32],[7,u32],[8,u32],[9,u32]];
  const lap = define(3, 19, [...common,[0,0],[1,0],[25,0]]);
  const session = define(4, 18, [...common,[0,0],[1,0],[5,0],[6,0],[25,u16],[26,u16]]);
  const activity = define(5, 34, [ts,[0,u32],[1,u16],[2,0],[3,0],[4,0]]);
  const events = timer(ride);
  const end = events.at(-1)!.offset;
  let cursor = 0, distance = 0, hasSpeed = false;
  function emitEvents(offset: number) {
    while (cursor < events.length && events[cursor].offset <= offset) {
      const e = events[cursor++];
      event(timestamp(e.offset), 0, e.running ? 0 : 4);
    }
  }
  const groups = laps(ride);
  groups.forEach((group,i) => {
    const base = distance;
    let measured = false;
    for (const r of group) {
      emitEvents(r.offset);
      if (r.speed !== undefined || r.meters !== undefined) { distance = r.meters ?? distance + (r.speed ?? 0); measured = hasSpeed = true; }
      const semiLat = r.lat !== undefined ? (r.lat * 2147483648) / 180 : undefined;
      const semiLon = r.lon !== undefined ? (r.lon * 2147483648) / 180 : undefined;
      const fitAlt = r.elevation !== undefined ? (r.elevation + 500) * 5 : undefined;
      const distVal = r.speed === undefined && r.meters === undefined ? undefined : distance * 100;
      const spdVal = r.speed === undefined ? undefined : r.speed * 1000;
      const cadVal = (r.cadence ?? 0) > 254 ? undefined : r.cadence;
      if (hasGeo) record(timestamp(r.offset), semiLat, semiLon, fitAlt, r.hr, cadVal, distVal, spdVal, r.watts);
      else record(timestamp(r.offset), r.hr, cadVal, distVal, spdVal, r.watts);
    }
    const finish = groups[i+1]?.[0].offset ?? end;
    emitEvents(finish);
    lap(timestamp(finish), i, timestamp(group[0].offset), finish - group[0].offset, group.length * 1000,
      measured ? (distance - base) * 100 : undefined, 9, 1, 2);
  });
  session(timestamp(end), 0, start, end, ride.rows.length * 1000, hasSpeed ? distance * 100 : undefined, 8,1,2,6,0,groups.length);
  activity(timestamp(end), ride.rows.length * 1000, 1, 0, 26, 1);
  const length = bytes.length - 12;
  for (let i = 0; i < 4; i++) bytes[i+4] = (length >>> (8*i)) & 255;
  let crc = 0;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  put(crc, 2);
  return Uint8Array.from(bytes);
}
