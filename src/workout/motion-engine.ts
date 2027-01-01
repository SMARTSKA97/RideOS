import type { Activity, Second } from './activity';
import { gradeAt, positionAt, type Route } from './course.ts';
import { PowerMotion } from './distance.ts';
import { cornerSpeed, firstAhead, routeFeatures } from './road-view.ts';

type Physics = NonNullable<Activity['physics']>;
type Input = { source: string; watts: number };

/** One monotonic grid shared by live recording and offline replay.
 * Notifications split a step at their timestamp. UI refreshes never split steps. */
export class MotionEngine {
  private readonly motion = new PowerMotion();
  private next = 50;
  private readonly turns;
  private readonly route: Route;
  private readonly config: Physics;
  meters = 0;
  limit = Infinity;

  constructor(route: Route, config: Physics) {
    if (config.version !== 2 || !(route.length > 0) || route.ascent === null)
      throw Error('Power motion requires a graded route and version 2 settings.');
    if (![config.riderKg, config.bikeKg, config.dragArea, config.rolling ?? .004, config.airDensity ?? 1.225].every(Number.isFinite) ||
        config.riderKg <= 0 || config.bikeKg < 0 || config.dragArea <= 0 ||
        (config.rolling ?? .004) < 0 || (config.airDensity ?? 1.225) <= 0)
      throw Error('Invalid physics settings.');
    this.route = route;
    this.config = config;
    this.turns = routeFeatures(route).turns;
    this.motion.rolling = config.rolling ?? .004;
    this.motion.airDensity = config.airDensity ?? 1.225;
  }

  get speed() { return this.motion.speed; }
  gap(at: number) { return this.motion.gap(at); }
  reset() { this.motion.reset(); }

  restore(activeMs: number, meters: number) {
    this.reset();
    this.next = (Math.floor(activeMs / 50) + 1) * 50;
    this.meters = meters;
  }

  private integrate(at: number, input?: Input) {
    const position = this.meters % this.route.length;
    const turn = firstAhead(this.turns, position - 5, b => b.at);
    const args = [gradeAt(this.route, position)!, this.config.riderKg, this.config.bikeKg,
      turn ? cornerSpeed(turn, position) : Infinity, this.config.dragArea] as const;
    const delta = input ? this.motion.step(at, input.source, input.watts, ...args) : this.motion.advance(at, ...args);
    this.meters = Math.min(this.limit, this.meters + delta);
  }

  sample(at: number): Second {
    const gap = this.gap(at);
    const position = this.meters === this.limit ? this.route.length : this.meters % this.route.length;
    return { offset: at - 1000, block: Math.max(0, Math.ceil(this.meters / this.route.length) - 1),
      meters: this.meters, virtualSpeedMs: gap !== undefined && gap <= 10000 ? this.speed : undefined,
      target: 0, grade: gradeAt(this.route, position) ?? undefined,
      telemetryGapMs: gap, motionEstimated: gap !== undefined && gap >= 2000,
      ...positionAt(this.route, this.meters) };
  }

  advance(at: number, emit: (row: Second) => void, input?: Input, ending = false) {
    if (!Number.isFinite(at) || at < 0) return;
    if (at - this.next > 86400000) throw Error('Invalid simulation clock jump.');
    while (this.next <= at) {
      this.integrate(this.next);
      if (this.next % 1000 === 0) emit(this.sample(this.next));
      this.next += 50;
    }
    if (input || ending) this.integrate(at, input);
  }
}
