import { elevationAt, gradeAt, positionAt, type Route } from './course.ts';

export type Bend = { at: number; radians: number; radius: number };
export type Climb = { start: number; end: number; rise: number; grade: number };

/** Signed change of bearing. Positive is clockwise on a north-up map. */
function changeOfBearing(route: Route, from: number, middle: number, to: number) {
  const at = (d: number) => positionAt(route, Math.max(0, Math.min(route.length, d)));
  const a = at(from), b = at(middle), c = at(to);
  if (a.lat === undefined || a.lon === undefined || b.lat === undefined ||
      b.lon === undefined || c.lat === undefined || c.lon === undefined) return 0;
  const scale = Math.cos(b.lat * Math.PI / 180);
  const x = (b.lon - a.lon) * scale, y = b.lat - a.lat;
  const u = (c.lon - b.lon) * scale, v = c.lat - b.lat;
  if (Math.hypot(x,y) < 1e-5 || Math.hypot(u,v) < 1e-5) return 0;
  return Math.atan2(y*u - x*v, x*u + y*v);
}

export function bendAhead(route: Route, distance: number) {
  return changeOfBearing(route, distance-10, distance+10, distance+55);
}

export function routeFeatures(route: Route) {
  const turns: Bend[] = [], climbs: Climb[] = [];
  let start: number | null = null, lastRise = 0;
  const finishClimb = () => {
    if (start === null) return;
    const rise = elevationAt(route.points,lastRise) - elevationAt(route.points,start);
    const span = lastRise - start;
    if (span >= 80 && rise >= 4 && rise / span >= .025)
      climbs.push({start,end:lastRise,rise,grade:100*rise/span});
    start = null;
  };

  // Index on distance, not packet count. Group adjoining samples of a single bend.
  const gps = route.points.some(p => p.lat !== undefined && p.lon !== undefined);
  for (let at=0; at<route.length; at+=5) {
    if (gps && at>=15 && at<=route.length-15) {
      const radians=changeOfBearing(route, at-20, at, at+20);
      if (Math.abs(radians) >= Math.PI/6) {
        const bend = {at,radians,radius:Math.max(6,20/Math.abs(radians))};
        const prev = turns.at(-1);
        if (prev && at-prev.at < 35 && radians*prev.radians>0) {
          if (Math.abs(radians)>Math.abs(prev.radians)) turns[turns.length-1]=bend;
        } else turns.push(bend);
      }
    }
    const grade = gradeAt(route,at);
    if (grade === null) continue;
    if (grade >= 2.5) {
      start ??= at;
      lastRise = Math.min(route.length, at+5);
    } else if (at-lastRise>=40 || grade < -2) finishClimb();
  }
  finishClimb();
  return {turns,climbs};
}

export function firstAhead<T>(items: readonly T[], distance: number, position: (item:T) => number) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo+hi) >>> 1;
    if (position(items[mid]) < distance) lo = mid+1;
    else hi = mid;
  }
  return items[lo] as T | undefined;
}

/** A virtual cornering envelope only. It never controls the physical trainer. */
export function cornerSpeed(turn: Bend, distance: number) {
  const lateral = 2.7; // m/s²
  const braking = 1.8; // m/s²
  return Math.sqrt(lateral*turn.radius + 2*braking*Math.max(0,turn.at-distance-4));
}

export function riderLean(turn: Bend | undefined, distance: number, speed: number) {
  if (!turn) return 0;
  const blend = Math.max(0,1-Math.abs(distance-turn.at)/20);
  return Math.sign(turn.radians)*blend*Math.min(.38,Math.atan2(speed*speed,9.80665*turn.radius));
}
