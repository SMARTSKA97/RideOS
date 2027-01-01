import { project, type Activity, type Second } from './activity.ts';
import { positionAt } from './course.ts';
import { MotionEngine } from './motion-engine.ts';

/** Reprocess selected sensor packets in stored order without issuing trainer writes. */
export function replayPower(ride: Activity, route = ride.routeProfile, config = ride.physics) {
  if (!route || !config) throw Error('Select a route and physics settings for legacy rides.');
  if (ride.events.some(e => !Number.isFinite(e.active) || e.active < 0 || e.active > ride.rows.length + 1))
    throw Error('Invalid pause timeline.');
  const activeEnd = ride.events.at(-1)?.active ?? ride.rows.length;
  if (!Number.isFinite(activeEnd) || activeEnd < 0 || activeEnd > ride.rows.length + 1)
    throw Error('Inconsistent timer and sample count.');
  const engine = new MotionEngine(route, config);
  if (ride.loopMode === 'manual') engine.limit = route.length;
  if (ride.loopMode === 'target') engine.limit = route.length * (ride.targetLoops ?? 1);
  const rows: Second[] = [];
  const emit = (row: Second) => {
    const original = ride.rows[rows.length];
    if (original) rows.push({ ...row, offset: original.offset, target: original.target });
  };
  const end = Math.max(ride.rows.length * 1000, Math.round(activeEnd * 1000));
  const stops = ride.events.filter(e => !e.running);
  let index = 0;
  function pause() {
    const stop = stops[index++];
    engine.advance(Math.round(stop.active * 1000), emit, undefined, true);
    engine.reset();
    if (stop.reason === 'lap-boundary') engine.limit += route!.length;
  }
  for (const packet of ride.packets) {
    while (index < stops.length && stops[index].offset <= packet.elapsedMs && stops[index].active * 1000 <= end) pause();
    if (packet.values.watts !== undefined && packet.activeMs <= end) {
      engine.advance(packet.activeMs, emit, { source: packet.source, watts: packet.values.watts });
    }
  }
  while (index < stops.length && stops[index].active * 1000 <= end) pause();
  engine.advance(end, emit, undefined, true);
  const last = rows.at(-1);
  if (last && end > rows.length * 1000) {
    last.meters = engine.meters;
    Object.assign(last, positionAt(route, engine.meters));
  }
  project(ride.packets, rows);
  return rows;
}
