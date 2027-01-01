import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { RideSession } from './ride-session';
import { Navigation } from '../../../core/navigation';
import { Settings } from '../../../core/settings';
import { cogganZones, getFtpTestSpec } from '@workout/ftp';
import { coachingCue, powerZoneColor } from '@workout/metrics';
import { elevationAt, elevationColorBands, gradeBandColor, positionAt, routeMapPoint, routeMapProjection } from '@workout/course';
import { RoadScene } from './road-scene';
import { TrainerControls } from './trainer-controls/trainer-controls';

interface SparklineData {
  segments: string[];
  lastPoint: { x: number; y: number } | null;
}

@Component({
  selector: 'ride-active-page',
  imports: [TrainerControls, RoadScene],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './dashboard.css',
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
  readonly ftp = computed(() => this.session.ftpSnapshot() ?? this.settings.value().ftp);
  readonly ftpLabel = computed(() => {
    const p = this.course.open() ? undefined : this.session.workout().ftpTest;
    return p ? getFtpTestSpec(p).shortName : '';
  });
  readonly topPower = computed(() => Math.max(1, ...this.plan().blocks.map(b => Math.max(b.target, b.endTarget ?? 0))));

  /** Displayed watts using selected smoothing (1s / 3s / 10s), falling back to live watts. */
  readonly shownWatts = computed(() => {
    const smooth = this.settings.value().powerSmoothing;
    if (this.ride().watts === null) return null;
    if (smooth === 1) return this.ride().watts;
    return this.session.displayWatts() ?? this.ride().watts;
  });

  /** Zwift-style zone color for the big power readout. */
  readonly powerColor = computed(() => powerZoneColor(this.shownWatts(), this.ftp()));

  readonly zone = computed(() => {
    const w = this.shownWatts();
    if (w === null) return null;
    return cogganZones(this.ftp()).find(z => z.maxWatts === null || w <= z.maxWatts);
  });

  readonly avgPowerW = this.session.averagePower;
  readonly showMap = signal(this.settings.value().calm || matchMedia('(prefers-reduced-motion: reduce)').matches);
  readonly slopeStatus = computed(() => {
    const entry = this.control.diagnostics.latestGrade();
    if (!entry) return 'No grade response';
    const scale = entry.protocol === 'ftms' ? 100 : 1;
    const confirmed = entry.status === 'accepted' && entry.acknowledged !== undefined;
    return 'Command ' + (entry.sent / scale).toFixed(2) + '% / ' +
      (confirmed ? 'accepted ' + (entry.acknowledged! / scale).toFixed(2) + '%' : entry.status + ', effect unknown');
  });
  readonly roadSpeed = computed(() => {
    const data = this.devices.live();
    if (this.session.usePowerMotion() && !this.session.running()) return undefined;
    return this.course.displaySpeed(data.speed);
  });
  readonly wattsPerKg = computed(() => {
    const kg = this.settings.value().riderKg;
    const watts = this.shownWatts();
    return kg && watts !== null ? (watts / kg).toFixed(2) : null;
  });
  readonly zones = computed(() => cogganZones(this.ftp())
    .map(z => ({...z, color: powerZoneColor((z.minWatts + (z.maxWatts ?? z.minWatts + 10)) / 2, this.ftp())})));
  readonly profileMarker = computed(() => {
    const points = this.course.route()?.profile;
    if (!points) return 0;
    const i = Math.round(this.routePlayheadPct() * 3);
    return Number(points.split(' ')[i].split(',')[1]);
  });

  readonly ahead = computed(() => {
    const r = this.course.route(), start = this.course.position();
    if (!r || r.ascent === null || start >= r.length) return null;
    const span = Math.min(250, r.length - start);
    return { meters: Math.round(span), grade: (100 * (elevationAt(r.points,start + span) - elevationAt(r.points,start)) / span).toFixed(1) };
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

  readonly mapDetails = computed(() => {
    const map = this.routeMap(), route = this.course.route(), here = this.riderMapPoint();
    if (!map || !route || !here) return null;
    const at = this.course.position(), bend = this.course.turn(), hill = this.course.climb();
    const point = (d: number) => routeMapPoint(map, route, Math.min(route.length,d));
    const path = (start: number, end: number) => {
      const points: string[] = [];
      const step = Math.max(4,(end-start)/400);
      for (let d=start; d<end; d+=step) {
        const p = point(d);
        if (p) points.push(p.x+','+p.y);
      }
      const last = point(end);
      if (last) points.push(last.x+','+last.y);
      return points.join(' ');
    };
    const next = point(at+8);
    return {
      done: path(0,at), hill: hill ? path(hill.start,hill.end) : '',
      turn: bend ? point(bend.at) : null,
      heading: next ? Math.atan2(next.x-here.x,here.y-next.y)*180/Math.PI : 0
    };
  });

  readonly gradeColor = computed(() => gradeBandColor(this.course.grade() ?? 0));

  readonly modeBadge = computed(() => {
    if (!this.control.active()) return 'GUIDE';
    if (this.course.routing()) return 'SIM';
    if (this.course.open() || !this.session.ergMode()) return 'RES';
    return 'ERG';
  });

  /** Rolling power history leaves silent seconds empty. */
  private buildSparkline(
    values: (number | null)[],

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
    const maxX = width;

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
    const trace = this.session.powerTrace();
    return this.buildSparkline(trace, 0, Math.max(150, this.ftp()), 260, 44);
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
