import { computed, signal } from '@angular/core';
import { ascentBetween, gradeAt, positionAt, type Route } from '@workout/course';
import type { Range } from '@workout/control';
import { Distance } from '@workout/distance';
import { declineAutoSpeed } from '@workout/metrics';
import type { Second } from '@workout/activity';
import { GradientController } from '@workout/trainer/gradient-control';

export class OpenRide {
  constructor(private readonly gradeRange: () => Range | undefined = () => undefined) {}
  readonly style = signal<'Workout'|'Free'|'Route'>('Workout');
  readonly route = signal<Route | null>(null);
  readonly level = signal(10);
  readonly scale = signal(50);
  readonly meters = signal(0);
  readonly climbedM = signal(0);
  readonly lap = signal(1);
  readonly lapEnd = signal(false);
  readonly complete = signal(false);
  readonly gradientController = new GradientController({ difficultyPct: 50 });
  readonly open = computed(() => this.style() !== 'Workout');
  readonly routing = computed(() => this.style() === 'Route');
  readonly position = computed(() => Math.max(0,this.meters() - (this.lap()-1) * (this.route()?.length ?? 0)));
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
  stabilizedGrade(dtSeconds = 1) {
    this.gradientController.configure({ difficultyPct: this.scale() });
    return this.gradientController.update(this.grade() ?? 0, this.gradeRange(), dtSeconds);
  }
  positionAtMeters(totalMeters: number) {
    const route = this.route();
    return route && this.routing() ? positionAt(route, totalMeters) : {};
  }
  readonly simSpeed = computed(() => this.routing() ? declineAutoSpeed(this.appliedGrade(), Math.max(3, 7 - this.appliedGrade() * .45)) : 6 + this.level() / 50);
  readonly simWatts = computed(() => Math.round(this.routing() ? 140 + this.appliedGrade()*18 : 65 + this.level()*3));
  readonly distance = new Distance();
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
    this.distance.reset();
    this.gradientController.reset();
    this.rows.length = 0;
    this.boundaries.length = 0;
  }
}
