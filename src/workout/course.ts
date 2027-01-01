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

/**
 * FE-C slope writes move at most one percentage point per second. Leave
 * enough steps to get back to neutral before the next uphill. Never add
 * climbing load on a descent or alter the grade used for motion or export.
 */
export function descentTarget(route: Route, distance: number, speed: number, grade: number) {
  if (grade >= 0 || !Number.isFinite(speed) || speed <= 0 || route.ascent === null) return grade;
  for (let seconds = 1; seconds <= Math.min(12, Math.ceil(-grade) + 1); seconds++) {
    const ahead = distance + seconds * speed;
    if (ahead >= route.length) break;
    if ((gradeAt(route, ahead) ?? 0) >= 0) return Math.max(grade, 1 - seconds);
  }
  return grade;
}

export function course(input: Point[]): Route {
  const points: Point[] = [];
  let ascent = 0, missing = false;
  for (const p of input) {
    if ((p.lat !== undefined && (!Number.isFinite(p.lat) || Math.abs(p.lat) > 90)) ||
        (p.lon !== undefined && (!Number.isFinite(p.lon) || Math.abs(p.lon) > 180))) throw Error('Invalid route coordinates.');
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
  const min = Math.min(...heights), span = Math.max(30,Math.max(...heights)-min);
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
// Cache point-to-point gain so a long course is not rescanned at each packet.
const cumulative = new WeakMap<Route, Float64Array>();
export function ascentBetween(route: Route, fromTotal: number, toTotal: number): number | null {
  if (route.ascent === null || route.length <= 0) return null;
  if (!Number.isFinite(fromTotal) || !Number.isFinite(toTotal) || toTotal <= fromTotal) return 0;
  const points = route.points;
  let gain = cumulative.get(route);
  if (!gain) {
    gain = new Float64Array(points.length);
    for (let i = 1; i < points.length; i++)
      gain[i] = gain[i-1] + Math.max(0, points[i].elevation! - points[i-1].elevation!);
    cumulative.set(route, gain);
  }
  function at(meters: number) {
    if (meters <= 0) return 0;
    const laps = Math.floor(meters / route.length);
    const local = meters - laps * route.length;
    let lo = 0, hi = points.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (points[mid].distance <= local) lo = mid;
      else hi = mid;
    }
    return laps * gain![points.length - 1] + gain![lo] + Math.max(0, elevationAt(points, local) - points[lo].elevation!);
  }
  return Math.max(0, at(toTotal) - at(fromTotal));
}

/** Attach a separately selected, aligned profile while preserving the base geometry. */
export function withElevation(base: Route, source: Route) {
  if (source.ascent === null || Math.abs(base.length - source.length) > Math.max(2, base.length * .01))
    throw Error('Use an elevation track with complete heights and a distance within 1% of this route.');
  const points: Point[] = [];
  for (let m = 0; m < base.length - .5; m += 5) {
    points.push({ distance: m, ...positionAt(base, m), elevation: elevationAt(source.points, source.length * m / base.length) });
  }
  points.push({ ...base.points.at(-1)!, elevation: source.points.at(-1)!.elevation });
  return course(points);
}

export interface RouteMapProjection {
  width: number;
  height: number;
  path: string;
  start: { x: number; y: number };
  end: { x: number; y: number };
  project: (lat: number, lon: number) => { x: number; y: number };
}

/**
 * Pure offline SVG map projection for routes containing GPS lat/lon coordinates.
 * Applies cosine-latitude scaling so shapes match real map proportions.
 * Returns null if the route has fewer than 2 valid GPS points.
 */
export function routeMapProjection(
  route: Route,
  width = 320,
  height = 170,
  padding = 18
): RouteMapProjection | null {
  const gps = route.points.filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lon));
  if (gps.length < 2) return null;

  let minLat = Infinity, maxLat = -Infinity;
  let minLon = Infinity, maxLon = -Infinity;
  for (const p of gps) {
    if (p.lat! < minLat) minLat = p.lat!;
    if (p.lat! > maxLat) maxLat = p.lat!;
    if (p.lon! < minLon) minLon = p.lon!;
    if (p.lon! > maxLon) maxLon = p.lon!;
  }

  const midLat = ((minLat + maxLat) / 2) * (Math.PI / 180);
  const cosLat = Math.max(0.2, Math.cos(midLat));
  const rawW = Math.max(1e-6, (maxLon - minLon) * cosLat);
  const rawH = Math.max(1e-6, maxLat - minLat);
  const innerW = Math.max(1, width - padding * 2);
  const innerH = Math.max(1, height - padding * 2);
  const scale = Math.min(innerW / rawW, innerH / rawH);
  const offsetX = (width - rawW * scale) / 2;
  const offsetY = (height - rawH * scale) / 2;

  const project = (lat: number, lon: number) => ({
    x: Math.round((offsetX + (lon - minLon) * cosLat * scale) * 10) / 10,
    y: Math.round((offsetY + (maxLat - lat) * scale) * 10) / 10
  });

  // Downsample long tracks to keep SVG crisp and fast on mobile
  const step = Math.max(1, Math.floor(gps.length / 240));
  const sampled = gps.filter((_, i) => i === 0 || i === gps.length - 1 || i % step === 0);
  const path = sampled.map(p => {
    const pt = project(p.lat!, p.lon!);
    return `${pt.x},${pt.y}`;
  }).join(' ');

  return {
    width,
    height,
    path,
    start: project(gps[0].lat!, gps[0].lon!),
    end: project(gps.at(-1)!.lat!, gps.at(-1)!.lon!),
    project
  };
}

export function routeMapPoint(
  projection: RouteMapProjection,
  route: Route,
  totalMeters: number
): { x: number; y: number } | null {
  const pos = positionAt(route, totalMeters);
  if (pos.lat === undefined || pos.lon === undefined) return null;
  return projection.project(pos.lat, pos.lon);
}

export interface ElevationBand {
  points: string;
  color: string;
  gradePct: number;
}

export function gradeBandColor(gradePct: number): string {
  if (gradePct >= 9) return '#b91c1c';   // steep climb (>9%)
  if (gradePct >= 6) return '#ea580c';   // hard climb (6–9%)
  if (gradePct >= 3) return '#eab308';   // steady climb (3–6%)
  if (gradePct >= 0) return '#10b981';   // flat / false flat (0–3%)
  if (gradePct >= -3) return '#0284c7';  // gentle descent (-3–0%)
  return '#1e3a8a';                      // steep descent (<-3%)
}

/**
 * Generates RideWithGPS-style color-coded elevation profile polygon segments.
 * Preserves actual elevation values; returns [] if route lacks elevation.
 */
export function elevationColorBands(
  route: Route,
  segments = 60,
  width = 300,
  height = 100
): ElevationBand[] {
  if (route.ascent === null || route.length <= 0 || route.points.length < 2) return [];
  const count = Math.max(12, Math.min(120, Math.round(segments)));
  const heights = Array.from({ length: count + 1 }, (_, i) =>
    elevationAt(route.points, (route.length * i) / count)
  );
  const min = Math.min(...heights);
  const span = Math.max(30, Math.max(...heights) - min);
  const yAt = (h: number) => (height - 8 - ((h - min) / span) * (height - 18)).toFixed(1);
  const bands: ElevationBand[] = [];

  for (let i = 0; i < count; i++) {
    const x1 = ((width * i) / count).toFixed(1);
    const x2 = ((width * (i + 1)) / count + 0.4).toFixed(1); // slight overlap prevents hairline gaps
    const d1 = (route.length * i) / count;
    const d2 = (route.length * (i + 1)) / count;
    const dist = Math.max(1, d2 - d1);
    const gradePct = ((heights[i + 1] - heights[i]) * 100) / dist;
    bands.push({
      points: `${x1},${height} ${x1},${yAt(heights[i])} ${x2},${yAt(heights[i + 1])} ${x2},${height}`,
      color: gradeBandColor(gradePct),
      gradePct: Math.round(gradePct * 10) / 10
    });
  }
  return bands;
}

/** Filter repeated steep reversals in noisy altitude tracks, including saved imports. */
export function ridingProfile(route: Route): Route {
  if (route.ascent === null || route.length < 400) return route;
  let steep = 0, previous = 0, reversals = 0;
  for (let d = 0; d < route.length; d += 30) {
    const grade = gradeAt(route, d)!;
    if (Math.abs(grade) > 20) steep++;
    if (Math.abs(grade) > 2) {
      if (previous * grade < 0) reversals++;
      previous = grade;
    }
  }
  if (reversals < 4 || steep < 3 || steep * 30 < route.length * .05) return route;

  // Sample by distance so dense GPS sections have no extra weight.
  // Reflect around endpoint heights to preserve both ends and linear slopes.
  return course(route.points.map(p => {
    let sum = 0;
    for (let i = -19; i <= 19; i++) {
      const x = p.distance + i * 10;
      const height = x < 0 ? 2 * route.points[0].elevation! - elevationAt(route.points, -x)
        : x > route.length ? 2 * route.points.at(-1)!.elevation! - elevationAt(route.points, 2 * route.length - x)
        : elevationAt(route.points, x);
      sum += height * (20 - Math.abs(i));
    }
    return { ...p, elevation: sum / 400 };
  }));
}

export function routeQuality(route: Route) {
  if (route.ascent === null) return null;
  let low = Infinity, high = -Infinity, min = Infinity, max = -Infinity;
  for (const p of route.points) {
    low = Math.min(low, p.elevation!);
    high = Math.max(high, p.elevation!);
  }
  for (let d = 0; d <= route.length; d += 5) {
    const g = gradeAt(route, d)!;
    min = Math.min(min, g);
    max = Math.max(max, g);
  }
  const terrain = Math.max(max, -min) < 2 ? 'Flat' : Math.max(max, -min) < 6 ? 'Rolling' : 'Hilly';
  return { terrain, range: high - low, min, max, steep: min < -20 || max > 20 };
}
