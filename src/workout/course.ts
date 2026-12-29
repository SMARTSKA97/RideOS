export type Point = { distance: number; elevation?: number; lat?: number; lon?: number };
export type Route = { points: Point[]; length: number; ascent: number | null; profile: string };

export function separation(a: number[], b: number[]) {
  const rad = Math.PI / 180;
  const h = Math.sin((b[0]-a[0])*rad/2)**2 + Math.cos(a[0]*rad)*Math.cos(b[0]*rad)*Math.sin((b[1]-a[1])*rad/2)**2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1,h)));
}

export function elevationAt(points: Point[], distance: number) {
  let lo = 0, hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (hi + lo) >> 1;
    if (points[mid].distance <= distance) lo = mid;
    else hi = mid;
  }
  const a = points[lo], b = points[hi];
  return a.elevation! + (b.elevation! - a.elevation!) * (distance - a.distance) / (b.distance - a.distance);
}

export function gradeAt(route: Route, distance: number) {
  if (route.ascent === null) return null;
  const start = Math.max(0, Math.min(route.length - 30, distance - 15));
  const end = Math.min(route.length, start + 30);
  return (elevationAt(route.points, end) - elevationAt(route.points, start)) * 100 / (end - start);
}

export function course(input: Point[]): Route {
  const points: Point[] = [];
  let ascent = 0, missing = false;
  for (const p of input) {
    if (!Number.isFinite(p.distance) || p.distance < 0 ||
        (p.elevation !== undefined && (!Number.isFinite(p.elevation) || p.elevation < -500 || p.elevation > 9000)))
      throw Error('Invalid route distance or elevation.');
    const last = points.at(-1);
    if (last) {
      const delta = p.distance - last.distance;
      if (delta < 0 || delta > 5000) throw Error('Route contains a distance jump or reset. Use one continuous track.');
      if (delta < .5) continue;
      if (p.elevation !== undefined && last.elevation !== undefined) {
        const rise = p.elevation - last.elevation;
        if (Math.abs(rise) > 12 + delta * .5) throw Error('Unexpected elevation jump. Check your track.');
        ascent += Math.max(0, rise);
      }
    }
    if (p.elevation === undefined) missing = true;
    points.push(p);
  }
  const length = points.at(-1)?.distance ?? 0;
  if (points.length < 2 || points[0].distance !== 0 || length < 30 || length > 1000000)
    throw Error('Use a continuous course between 30 m and 1,000 km.');
  const heights = Array.from({length:301}, (_,i) => missing ? 0 : elevationAt(points, length * i / 300));
  const min = Math.min(...heights), span = Math.max(1,Math.max(...heights)-min);
  const profile = heights.map((h,i) => i + ',' + (85 - (h - min) / span * 75).toFixed(1)).join(' ');
  return { points, length, ascent: missing ? null : ascent, profile };
}

/** M6: Reverse route direction while keeping continuous cumulative distance starting at 0 m. */
export function reverseRoute(route: Route): Route {
  const reversed = route.points
    .slice()
    .reverse()
    .map(p => ({
      distance: Math.round((route.length - p.distance) * 1000) / 1000,
      elevation: p.elevation,
      lat: p.lat,
      lon: p.lon
    }));
  return course(reversed);
}

/**
 * Interpolate exact route position (lat, lon, elevation) at a cumulative distance (including loops).
 * Never fabricates coordinates when the source route lacks GPS or elevation.
 */
export function positionAt(route: Route, totalMeters: number): { lat?: number; lon?: number; elevation?: number } {
  if (!route.points.length || route.length <= 0) return {};
  const wrapped = ((totalMeters % route.length) + route.length) % route.length;
  const dist = totalMeters > 0 && wrapped === 0 ? route.length : wrapped;
  let lo = 0, hi = route.points.length - 1;
  while (hi - lo > 1) {
    const mid = (hi + lo) >> 1;
    if (route.points[mid].distance <= dist) lo = mid;
    else hi = mid;
  }
  const a = route.points[lo], b = route.points[hi];
  const span = b.distance - a.distance;
  const t = span > 0 ? Math.max(0, Math.min(1, (dist - a.distance) / span)) : 0;
  const out: { lat?: number; lon?: number; elevation?: number } = {};
  if (a.elevation !== undefined && b.elevation !== undefined) {
    out.elevation = a.elevation + (b.elevation - a.elevation) * t;
  }
  if (a.lat !== undefined && b.lat !== undefined && a.lon !== undefined && b.lon !== undefined) {
    out.lat = a.lat + (b.lat - a.lat) * t;
    out.lon = a.lon + (b.lon - a.lon) * t;
  }
  return out;
}

/** M6: Trim route to a [startMeters, endMeters] distance window. */
export function trimRoute(route: Route, startMeters: number, endMeters: number): Route {
  const start = Math.max(0, startMeters);
  const end = Math.min(route.length, endMeters);
  if (end - start < 30) throw Error('Trimmed route must be at least 30 m.');
  const pts: Point[] = [];
  const startPos = positionAt(route, start);
  const endPos = positionAt(route, end);
  pts.push({ distance: 0, ...startPos });
  for (const p of route.points) {
    if (p.distance > start && p.distance < end) {
      pts.push({ distance: p.distance - start, elevation: p.elevation, lat: p.lat, lon: p.lon });
    }
  }
  pts.push({ distance: end - start, ...endPos });
  return course(pts);
}

/**
 * Positive elevation gain (m) climbed across a route segment [fromTotal, toTotal].
 * Handles partial routes and repeated loops; returns null if route has no elevation.
 */
export function ascentBetween(route: Route, fromTotal: number, toTotal: number): number | null {
  if (route.ascent === null || route.length <= 0) return null;
  if (!Number.isFinite(fromTotal) || !Number.isFinite(toTotal) || toTotal <= fromTotal) return 0;
  const len = route.length;
  let total = 0;
  let cursor = Math.max(0, fromTotal);
  const end = Math.max(cursor, toTotal);

  while (cursor < end) {
    const lapIdx = Math.floor(cursor / len);
    const lapStart = lapIdx * len;
    const segStart = cursor - lapStart;
    const segEnd = Math.min(len, end - lapStart);

    let prev = elevationAt(route.points, segStart);
    for (const p of route.points) {
      if (p.distance <= segStart || p.distance >= segEnd) continue;
      if (p.elevation !== undefined) {
        if (p.elevation > prev) total += p.elevation - prev;
        prev = p.elevation;
      }
    }
    const endElev = elevationAt(route.points, segEnd);
    if (endElev > prev) total += endElev - prev;

    cursor = lapStart + segEnd;
    if (segEnd === len && cursor < end) {
      // Exact loop boundary: continue into the next lap.
      cursor = (lapIdx + 1) * len;
    }
  }
  return total;
}
