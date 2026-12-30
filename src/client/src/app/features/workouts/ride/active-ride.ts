import { ChangeDetectionStrategy, Component, computed, effect, inject } from '@angular/core';
import { RideSession } from './ride-session';
import { Navigation } from '../../../core/navigation';
import { Settings } from '../../../core/settings';
import { getFtpTestSpec } from '@workout/ftp';
import { coachingCue, powerZoneColor } from '@workout/metrics';
import { TrainerControls } from './trainer-controls/trainer-controls';

@Component({
  selector: 'ride-active-page',
  imports: [TrainerControls],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './active-ride.html'
})
export class ActiveRidePage {
  readonly Math = Math;
  readonly session = inject(RideSession);
  readonly nav = inject(Navigation);
  readonly settings = inject(Settings);
  readonly devices = this.session.devices;
  readonly course = this.session.course;
  readonly control = this.session.control;

  readonly ride = this.session.current;
  readonly plan = this.session.plan;
  readonly isRamp = computed(() => {
    const p = this.course.open() ? undefined : this.session.workout().ftpTest;
    return p === 'ramp' || p === 'ramp-lite';
  });
  readonly ftpLabel = computed(() => {
    const p = this.course.open() ? undefined : this.session.workout().ftpTest;
    return p ? getFtpTestSpec(p).shortName : '';
  });
  readonly topPower = computed(() => Math.max(1, ...this.plan().blocks.map(b => Math.max(b.target, b.endTarget ?? 0))));

  /** Displayed watts using selected smoothing (1s / 3s / 10s), falling back to live watts. */
  readonly shownWatts = computed(() => {
    const smooth = this.settings.value().powerSmoothing;
    if (smooth === 1) return this.ride().watts;
    return this.session.displayWatts() ?? this.ride().watts;
  });

  /** Zwift-style zone color for the big power readout. */
  readonly powerColor = computed(() => powerZoneColor(this.shownWatts(), this.settings.value().ftp));

  /** Live ±5% / ±5W power & ±5 rpm cadence coaching alert. */
  readonly cueAlert = computed(() => {
    if (!this.session.running() || this.session.autoPaused()) return null;
    const r = this.ride();
    const c = coachingCue({
      targetWatts: r.target,
      actualWatts: r.watts,
      targetCadence: r.rpmTarget,
      actualCadence: r.cadence
    });
    return c.kind === 'none' ? null : c;
  });

  readonly playheadPct = computed(() => {
    const dur = this.plan().duration;
    return dur > 0 ? Math.min(100, Math.max(0, (100 * this.ride().t) / dur)) : 0;
  });

  readonly routePlayheadPct = computed(() => {
    const route = this.course.route();
    if (!route || route.length <= 0) return 0;
    return Math.min(100, Math.max(0, (100 * this.course.position()) / route.length));
  });

  readonly routeGradeText = computed(() => {
    const g = this.course.grade();
    if (g === null) return '';
    return (g > 0 ? '+' : '') + g.toFixed(1) + '%';
  });

  /** SVG polyline paths for the rolling 60-second live target-vs-actual power graph. */
  readonly liveGraph = computed(() => {
    const trace = this.session.liveTrace();
    if (trace.length < 2) return null;
    const peak = Math.max(100, ...trace.map(p => Math.max(p.target, p.actual ?? 0)));
    const x = (i: number) => ((i * 300) / Math.max(1, trace.length - 1)).toFixed(1);
    const y = (w: number) => (54 - (w / peak) * 48).toFixed(1);
    const targetPath = trace.map((p, i) => `${x(i)},${y(p.target)}`).join(' ');
    const actualPath = trace
      .map((p, i) => (p.actual === null ? '' : `${x(i)},${y(p.actual)}`))
      .filter(Boolean)
      .join(' ');
    return { targetPath, actualPath };
  });

  blockClass(index: number, effort: boolean): string {
    const status = this.session.blockStatuses()[index];
    if (index < this.ride().i) {
      if (status === 'hit') return 'bg-emerald-400';
      if (status === 'miss') return 'bg-amber-400';
    }
    return effort ? 'bg-accent' : 'bg-sky-500';
  }

  constructor() {
    effect(() => {
      const done = this.session.completedActivity();
      if (done && this.nav.page() === 'ride') {
        this.session.completedActivity.set(null);
        this.nav.openRideDetail(done);
      }
    });
  }

  async finishAndExit() {
    const saved = await this.session.finishEarly();
    if (saved) this.nav.openRideDetail(saved);
    else this.nav.go('home');
  }

  exitWithoutSaving() {
    if (!this.session.started() || window.confirm('Exit without saving?')) {
      this.session.reset();
      this.nav.go('home');
    }
  }

  time(t: number) {
    const sec = Math.max(0, Math.floor(t));
    return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  }
}
