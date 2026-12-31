import { computed, signal } from '@angular/core';
import { descentTarget, ascentBetween, gradeAt, positionAt, type Route } from '@workout/course';
import type { Range } from '@workout/control';
import { firstAhead, routeFeatures } from '@workout/road-view';
import { PowerMotion, RouteDistance } from '@workout/distance';
import { declineAutoSpeed } from '@workout/metrics';
import type { Second } from '@workout/activity';
import { GradientController } from '@workout/trainer/gradient-control';

export class OpenRide {
  constructor(private readonly gradeRange: () => Range | undefined = () => undefined) {}
  readonly style = signal<'Workout'|'Free'|'Route'>('Workout');
  readonly route = signal<Route | null>(null);
  readonly level = signal(10);
  private readonly scale = signal(50);

  configureSlope(percent: number) {
    this.scale.set(percent);
    this.gradientController.configure({ difficultyPct: percent });
  }
  readonly meters = signal(0);
  readonly climbedM = signal(0);
  readonly lap = signal(1);
  readonly lapEnd = signal(false);
  readonly complete = signal(false);
  readonly gradientController = new GradientController({ difficultyPct: 50 });
  readonly open = computed(() => this.style() !== 'Workout');
  readonly routing = computed(() => this.style() === 'Route');
  readonly position = computed(() => Math.max(0,this.meters() - (this.lap()-1) * (this.route()?.length ?? 0)));
  readonly features = computed(() => {
    const route = this.route();
    return route && this.routing() ? routeFeatures(route) : {turns: [], climbs: []};
  });
  readonly turn = computed(() => firstAhead(this.features().turns, this.position()-5, b => b.at));
  readonly climb = computed(() => firstAhead(this.features().climbs, this.position()+.5, c => c.end));
  readonly grade = computed(() => {
    const route = this.route();
    return route && this.routing() ? gradeAt(route,this.position()) : null;
  });
  readonly appliedGrade = computed(() => {
    const raw = (this.grade() ?? 0) * this.scale() / 100;
    const limits = this.gradeRange();
    if (!limits) return raw;
    return Math.min(limits.max / 100, Math.max(limits.min / 100, raw));
  });
  stabilizedGrade(dtSeconds = 1, fec = false) {
    const route = this.route();
    const grade = this.grade() ?? 0;
    const target = fec && route
      ? descentTarget(route, this.position(), this.routeSpeed() ?? 0, grade)
      : grade;
    return this.gradientController.update(target, this.gradeRange(), dtSeconds);
  }
  positionAtMeters(totalMeters: number) {
    const route = this.route();
    return route && this.routing() ? positionAt(route, totalMeters) : {};
  }
  readonly simSpeed = computed(() => this.routing() ? declineAutoSpeed(this.appliedGrade(), Math.max(3, 7 - this.appliedGrade() * .45)) : 6 + this.level() / 50);
  readonly simWatts = computed(() => Math.round(this.routing() ? 140 + this.appliedGrade()*18 : 65 + this.level()*3));
  readonly distance = new RouteDistance();
  readonly motion = new PowerMotion();
  readonly powerBased = signal(false);

  resetMotion() {
    this.motion.reset();
    this.distance.reset();
    this.routeSpeed.set(undefined);
  }
  readonly routeSpeed = signal<number | undefined>(undefined);
  displaySpeed(wheel?: number) {
    if (this.routing() && this.powerBased()) return this.routeSpeed();
    return this.routing() && wheel !== undefined ? this.routeSpeed() ?? wheel : wheel;
  }
  readonly rows: Second[] = [];
  readonly boundaries: number[] = [];

  advance(meters: number) {
    const limit = this.routing() ? (this.route()?.length ?? Infinity) * this.lap() : Infinity;
    const prev = this.meters();
    const next = Math.min(limit, prev + meters);
    this.meters.set(next);
    const route = this.route();
    if (this.routing() && route && route.ascent !== null && next > prev) {
      const gain = ascentBetween(route, prev, next);
      if (gain !== null && gain > 0) this.climbedM.update(v => v + gain);
    }
    if (next >= limit) this.lapEnd.set(true);
  }

  reset() {
    this.meters.set(0);
    this.climbedM.set(0);
    this.lap.set(1);
    this.complete.set(false);
    this.lapEnd.set(false);
    this.resetMotion();
    this.powerBased.set(false);
    this.gradientController.reset();
    this.rows.length = 0;
    this.boundaries.length = 0;
  }
}
