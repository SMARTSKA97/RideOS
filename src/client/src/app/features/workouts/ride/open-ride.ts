import { computed, signal } from '@angular/core';
import { descentTarget, ascentBetween, gradeAt, positionAt, type Route } from '@workout/course';
import type { Range } from '@workout/control';
import { firstAhead, routeFeatures } from '@workout/road-view';
import { MotionEngine } from '@workout/motion-engine';
import { RouteDistance } from '@workout/distance';
import { declineAutoSpeed } from '@workout/metrics';
import type { Second } from '@workout/activity';
import { GradientController } from '@workout/trainer/gradient-control';

export class OpenRide {
  constructor(private readonly gradeRange: () => Range | undefined = () => undefined) {}
  readonly style = signal<'Workout'|'Free'|'Route'>('Workout');
  originalProfile?: Route;
  elevationSource: 'original' | 'corrected' | 'trusted' | 'terrain' = 'corrected';
  readonly route = signal<Route | null>(null);
  readonly level = signal(10);
  readonly scale = signal(50);

  configureSlope(percent: number) {
    this.scale.set(percent);
    this.gradientController.configure({ difficultyPct: percent });
  }
  readonly meters = signal(0);
  readonly descendedM = signal(0);
  readonly climbedM = signal(0);
  readonly gapMs = signal(0);
  readonly loopMode = signal<'manual' | 'continuous' | 'target'>('manual');
  readonly targetLoops = signal(2);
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
    const magnitude = Math.abs(grade);
    const ahead = route && route.ascent !== null ? gradeAt(route, Math.min(route.length, this.position() + (this.routeSpeed() ?? 0) * 3)) : null;
    // Anticipate same-direction changes only. Never add climbing load to a flat or descent.
    const preview = ahead !== null && grade * ahead > 0 && target === grade
      ? target + Math.max(-.5, Math.min(.5, (ahead - grade) * .2)) : target;
    const noisy = this.originalProfile && this.originalProfile.ascent !== null && route?.ascent != null &&
      Math.abs(this.originalProfile.ascent - route.ascent) > Math.max(1, this.originalProfile.ascent * .2);
    this.gradientController.configure({
      deadbandPct: noisy ? .3 : magnitude < 1 ? .08 : magnitude < 4 ? .15 : .25,
      smoothingAlpha: noisy ? .2 : magnitude < 4 ? .35 : .55
    });
    return this.gradientController.update(preview, this.gradeRange(), dtSeconds);
  }
  positionAtMeters(totalMeters: number) {
    const route = this.route();
    return route && this.routing() ? positionAt(route, totalMeters) : {};
  }
  readonly simSpeed = computed(() => this.routing() ? declineAutoSpeed((this.grade() ?? 0), Math.max(3, 7 - (this.grade() ?? 0) * .45)) : 6 + this.level() / 50);
  readonly simWatts = computed(() => Math.round(this.routing() ? 140 + (this.grade() ?? 0)*18 : 65 + this.level()*3));
  readonly distance = new RouteDistance();
  motion?: MotionEngine;

  advancePower(at: number, input?: { source: string; watts: number }, ending = false) {
    const engine = this.motion;
    if (!engine) return;
    const length = this.route()!.length;
    engine.limit = this.loopMode() === 'continuous' ? Infinity :
      length * (this.loopMode() === 'target' ? Math.max(this.lap(), this.targetLoops()) : this.lap());
    engine.advance(at, row => {
      this.advance(row.meters! - this.meters());
      this.rows.push({ ...row, ascentM: this.climbedM(), descentM: this.descendedM() });
    }, input, ending);
    this.advance(engine.meters - this.meters());
    this.routeSpeed.set(engine.speed);
    this.gapMs.set(engine.gap(at) ?? 0);
  }
  readonly powerBased = signal(false);

  resetMotion() {
    this.gapMs.set(0);
    this.motion?.reset();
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
    const length = this.route()?.length;
    if (length && this.routing() && this.loopMode() !== 'manual') {
      const target = this.loopMode() === 'target' ? this.targetLoops() : Infinity;
      while (this.lap() < target && this.meters() + meters >= length * this.lap()) {
        this.boundaries.push(this.rows.length);
        this.lap.update(n => n + 1);
      }
    }
    const limit = this.routing() ? (this.route()?.length ?? Infinity) * this.lap() : Infinity;
    const prev = this.meters();
    const next = Math.min(limit, prev + meters);
    this.meters.set(next);
    const route = this.route();
    if (this.routing() && route && route.ascent !== null && next > prev) {
      const gain = ascentBetween(route, prev, next);
      if (gain !== null) {
        this.climbedM.update(v => v + gain);
        const height = (m: number) => positionAt(route, m).elevation!;
        const wraps = Math.max(0, Math.ceil(next / route.length) - Math.max(1, Math.ceil(prev / route.length)));
        const rise = height(next) - height(prev) + wraps * (height(route.length) - height(0));
        this.descendedM.update(v => v + Math.max(0, gain - rise));
      }
    }
    if (next >= limit) this.lapEnd.set(true);
  }

  reset() {
    this.meters.set(0);
    this.climbedM.set(0);
    this.descendedM.set(0);
    this.lap.set(1);
    this.complete.set(false);
    this.lapEnd.set(false);
    this.resetMotion();
    this.motion = undefined;
    this.originalProfile = undefined;
    this.powerBased.set(false);
    this.gradientController.reset();
    this.rows.length = 0;
    this.boundaries.length = 0;
  }
}
