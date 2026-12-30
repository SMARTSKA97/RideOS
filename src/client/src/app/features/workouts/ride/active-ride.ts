import { ChangeDetectionStrategy, Component, computed, effect, inject } from '@angular/core';
import { RideSession } from './ride-session';
import { Navigation } from '../../../core/navigation';
import { Settings } from '../../../core/settings';
import { getFtpTestSpec } from '@workout/ftp';
import { coachingCue, powerZoneColor } from '@workout/metrics';
import { elevationColorBands, gradeBandColor, positionAt, routeMapPoint, routeMapProjection } from '@workout/course';
import { TrainerControls } from './trainer-controls/trainer-controls';

interface SparklineData {
  segments: string[];
  lastPoint: { x: number; y: number } | null;
}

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

  /** Optimal cadence color indicator. */
  readonly cadenceColor = computed(() => {
    const rpm = this.ride().cadence;
    if (rpm === null) return '#98a8b0';
    if (rpm >= 75 && rpm <= 95) return '#10b981';
    if (rpm >= 65 && rpm <= 105) return '#eab308';
    return '#fb7185';
  });

  readonly cadenceStatus = computed(() => {
    const rpm = this.ride().cadence;
    if (rpm === null) return 'No data';
    if (rpm >= 75 && rpm <= 95) return 'Optimal';
    if (rpm < 65) return 'Low';
    if (rpm > 105) return 'High';
    return 'Steady';
  });

  /** Heart rate zone color indicator. */
  readonly hrColor = computed(() => {
    const hr = this.devices.live().hr;
    if (hr === undefined) return '#98a8b0';
    if (hr < 125) return '#38bdf8';
    if (hr <= 150) return '#10b981';
    if (hr <= 170) return '#f59e0b';
    return '#fb7185';
  });

  readonly hrStatus = computed(() => {
    const hr = this.devices.live().hr;
    if (hr === undefined) return 'No data';
    if (hr < 125) return 'Easy';
    if (hr <= 150) return 'Aerobic';
    if (hr <= 170) return 'Tempo';
    return 'Hard';
  });

  /** Session average power from measured samples only. */
  readonly avgPowerW = computed(() => {
    const vals = this.session.telemetryTrace()
      .map(t => t.watts)
      .filter((v): v is number => v !== null);
    if (!vals.length) return null;
    return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
  });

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

  /** RideWithGPS-style grade-colored elevation bands. */
  readonly routeElevationBands = computed(() => {
    const route = this.course.route();
    if (!route || !this.course.routing()) return [];
    return elevationColorBands(route, 64, 300, 100);
  });

  readonly currentElevationM = computed(() => {
    const route = this.course.route();
    if (!route || !this.course.routing()) return null;
    const pos = positionAt(route, this.course.meters());
    return pos.elevation !== undefined ? Math.round(pos.elevation) : null;
  });

  readonly remainingKm = computed(() => {
    const route = this.course.route();
    if (!route) return '0.0';
    return (Math.max(0, route.length - this.course.position()) / 1000).toFixed(1);
  });

  /** Offline SVG map projection for GPS routes (null if route lacks lat/lon). */
  readonly routeMap = computed(() => {
    const route = this.course.route();
    if (!route || !this.course.routing()) return null;
    return routeMapProjection(route, 320, 160, 18);
  });

  /** Rider's live projected position dot on the route map. */
  readonly riderMapPoint = computed(() => {
    const map = this.routeMap();
    const route = this.course.route();
    if (!map || !route) return null;
    return routeMapPoint(map, route, this.course.meters());
  });

  readonly gradeColor = computed(() => gradeBandColor(this.course.grade() ?? 0));

  readonly modeBadge = computed(() => {
    if (this.course.routing()) return 'SIM';
    if (this.course.open() || !this.session.ergMode()) return 'RES';
    return 'ERG';
  });

  /**
   * Builds real-only line chart segments drawn up to the current position X
   * (route progress % on routes, rolling window otherwise). Gaps stay empty.
   */
  private buildSparkline(
    values: (number | null)[],
    progressPct: number | null,
    minFallback: number,
    maxFallback: number,
    width = 160,
    height = 36
  ): SparklineData {
    const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
    if (valid.length < 2) return { segments: [], lastPoint: null };
    const lo = Math.min(minFallback, ...valid);
    const hi = Math.max(maxFallback, ...valid);
    const span = Math.max(1, hi - lo);
    const maxX = progressPct === null ? width : Math.max(6, (width * Math.min(100, Math.max(0, progressPct))) / 100);

    const segments: string[] = [];
    let current: string[] = [];
    let lastPoint: { x: number; y: number } | null = null;
    const denom = Math.max(1, values.length - 1);

    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v === null || !Number.isFinite(v)) {
        if (current.length >= 2) segments.push(current.join(' '));
        current = [];
        continue;
      }
      const x = Math.round(((maxX * i) / denom) * 10) / 10;
      const y = Math.round((height - 4 - ((v - lo) / span) * (height - 8)) * 10) / 10;
      current.push(`${x},${y}`);
      lastPoint = { x, y };
    }
    if (current.length >= 2) segments.push(current.join(' '));
    return { segments, lastPoint };
  }

  readonly powerSparkline = computed(() => {
    const trace = this.session.telemetryTrace().map(t => t.watts);
    const pct = this.course.routing() ? this.routePlayheadPct() : null;
    return this.buildSparkline(trace, pct, 0, Math.max(150, this.settings.value().ftp), 260, 44);
  });

  readonly cadenceSparkline = computed(() => {
    const trace = this.session.telemetryTrace().map(t => t.cadence);
    const pct = this.course.routing() ? this.routePlayheadPct() : null;
    return this.buildSparkline(trace, pct, 40, 110);
  });

  readonly hrSparkline = computed(() => {
    const trace = this.session.telemetryTrace().map(t => t.hr);
    const pct = this.course.routing() ? this.routePlayheadPct() : null;
    return this.buildSparkline(trace, pct, 90, 180);
  });

  readonly speedSparkline = computed(() => {
    const trace = this.session.telemetryTrace().map(t => t.speedKmh);
    const pct = this.course.routing() ? this.routePlayheadPct() : null;
    return this.buildSparkline(trace, pct, 0, 40);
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
