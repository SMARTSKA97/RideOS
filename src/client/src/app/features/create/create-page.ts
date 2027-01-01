import { localId } from '../../core/local-id';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Builder } from '../workouts/builder/builder';
import { Settings } from '../../core/settings';
import { addDays, localDateKey, RideStore } from '../../core/store';
import { Navigation } from '../../core/navigation';
import { RideSession } from '../workouts/ride/ride-session';
import { importWorkout } from '../workouts/import';
import { parseRoute } from '../workouts/route';
import { course, withElevation, routeQuality, ridingProfile, reverseRoute, separation, trimRoute, type Point, type Route } from '@workout/course';
import { blocksFromFitSteps, type FitWorkoutStep } from '@workout/fit-workout';
import { workoutDifficulty, workoutMetrics } from '@workout/metrics';
import { defaults, schedule, type Block, type Workout } from '@workout/ride';
import type { Activity } from '@workout/activity';

@Component({
  selector: 'ride-create-page',
  imports: [Builder],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './create-page.html'
})
export class CreatePage {
  readonly Math = Math;
  readonly settings = inject(Settings);
  readonly store = inject(RideStore);
  readonly nav = inject(Navigation);
  readonly session = inject(RideSession);

  readonly mode = signal<'build' | 'import-workout' | 'import-route' | 'import-ride'>(this.nav.routeImport() ? 'import-route' : 'build');
  readonly name = signal('My workout');
  readonly blocks = signal<Block[]>([
    { name: 'Warm up', seconds: 300, effort: false, target: 100, endTarget: 150, rpm: 85 },
    { name: 'Effort 1', seconds: 180, effort: true, target: 220, rpm: 92 },
    { name: 'Recovery', seconds: 120, effort: false, target: 110, rpm: 85 },
    { name: 'Cool down', seconds: 240, effort: false, target: 130, endTarget: 80, rpm: 80 }
  ]);
  readonly importedWorkout = signal<Workout | null>(null);
  readonly importedName = signal('');
  readonly routeDraft = signal<Route | null>(null);
  readonly original = signal(false);
  readonly alternate = signal<{ route: Route; kind: 'terrain' | 'trusted'; base: Route } | null>(null);
  readonly selected = computed(() => {
    const data = this.alternate();
    return data && data.base === this.routeDraft() ? data : null;
  });
  async useProfile(file: File | undefined, kind: 'terrain' | 'trusted') {
    const base = this.routeDraft();
    if (!base || !file) return;
    this.error.set('');
    try {
      if (file.size > 10000000) throw Error('Select a profile under 10 MB.');
      const route = withElevation(base, parseRoute(await file.text()));
      this.alternate.set({ base, route, kind });
    } catch (e) { this.error.set(e instanceof Error ? e.message : 'Invalid profile.'); }
  }
  previewSaved(route: Route, name: string) {
    this.routeDraft.set(route);
    this.routeOriginal.set(route);
    this.routeName.set(name);
    this.trimStartPct.set(0);
    this.trimEndPct.set(100);
    this.alternate.set(null);
  }
  readonly quality = computed(() => {
    const draft = this.routeDraft();
    if (!draft) return null;
    const corrected = ridingProfile(draft);
    return { raw: draft.ascent, corrected: corrected.ascent, rawStats: routeQuality(draft), stats: routeQuality(this.routePreview()!),
      warning: draft.ascent !== null && Math.abs(this.routePreview()!.ascent! - draft.ascent) > Math.max(1, draft.ascent * .2) };
  });
  readonly routePreview = computed(() => {
    const draft = this.routeDraft();
    if (this.selected()) return this.selected()!.route;
    return draft && !this.original() ? ridingProfile(draft) : draft;
  });
  readonly routeOriginal = signal<Route | null>(null);
  readonly trimStartPct = signal(0);
  readonly trimEndPct = signal(100);
  readonly routeName = signal('');
  readonly scheduleDate = signal(addDays(localDateKey(), 1));
  readonly status = signal('');
  readonly error = signal('');

  readonly currentDraft = computed<Workout>(() => ({
    ...defaults,
    imported: this.mode() === 'import-workout' && this.importedWorkout()?.imported
      ? this.importedWorkout()!.imported
      : this.blocks(),
    ftpTest: this.mode() === 'import-workout' ? this.importedWorkout()?.ftpTest : undefined
  }));

  readonly validPlan = computed(() => {
    try { return schedule(this.currentDraft()); }
    catch { return null; }
  });

  readonly metrics = computed(() => {
    const plan = this.validPlan();
    return plan ? workoutMetrics(plan.blocks, this.settings.value().ftp) : null;
  });

  readonly difficulty = computed(() => {
    const m = this.metrics();
    return m ? workoutDifficulty(m.intensityFactor, m.tss) : '';
  });

  async onWorkoutFile(file?: File) {
    if (!file) return;
    this.error.set('');
    this.status.set('');
    try {
      if (file.size > 512000) throw Error('Max 500 KB.');
      const ftp = this.settings.value().ftp;
      let parsed: Workout;
      if (/\.fit$/i.test(file.name)) {
        const { Decoder: FitDecoder, Stream } = await import('@garmin/fitsdk');
        const bytes = new Uint8Array(await file.arrayBuffer());
        const decoder = new FitDecoder(Stream.fromByteArray(bytes));
        const { messages, errors } = decoder.read();
        if (errors?.length) throw Error('Invalid FIT workout file.');
        const steps = (messages as { workoutStepMesgs?: FitWorkoutStep[] }).workoutStepMesgs ?? [];
        parsed = { ...defaults, imported: blocksFromFitSteps(steps, ftp) };
        schedule(parsed);
      } else {
        const text = await file.text();
        parsed = importWorkout(text, ftp, file.name);
      }
      this.importedWorkout.set(parsed);
      const base = file.name.replace(/\.(zwo|xml|erg|mrc|fit)$/i, '');
      this.importedName.set(base);
      this.name.set(base);
      this.status.set(`Scaled to ${ftp} W FTP`);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'Invalid workout.');
    }
  }

  async onRouteFile(file?: File) {
    if (!file) return;
    this.error.set('');
    this.status.set('');
    try {
      if (file.size > 10000000) throw Error('Max 10 MB.');
      let parsed: Route;
      if (/\.fit$/i.test(file.name)) {
        const { Decoder: FitDecoder, Stream } = await import('@garmin/fitsdk');
        const bytes = new Uint8Array(await file.arrayBuffer());
        const decoder = new FitDecoder(Stream.fromByteArray(bytes));
        const { messages, errors } = decoder.read();
        if (errors?.length) throw Error('Invalid FIT route file.');
        const records = (messages as {
          recordMesgs?: { distance?: number; enhancedAltitude?: number; altitude?: number; positionLat?: number; positionLong?: number }[];
        }).recordMesgs ?? [];
        const points: Point[] = [];
        let lastCoord: number[] | null = null;
        let runningDist = 0;
        let startOffset: number | null = null;
        for (const r of records) {
          const elev = typeof r.enhancedAltitude === 'number' ? r.enhancedAltitude : typeof r.altitude === 'number' ? r.altitude : undefined;
          const hasGps = typeof r.positionLat === 'number' && typeof r.positionLong === 'number';
          const lat = hasGps ? (r.positionLat! * 180) / 2147483648 : undefined;
          const lon = hasGps ? (r.positionLong! * 180) / 2147483648 : undefined;
          let dist: number | null = null;
          if (typeof r.distance === 'number' && Number.isFinite(r.distance)) {
            if (startOffset === null) startOffset = r.distance;
            dist = Math.max(0, r.distance - startOffset);
          } else if (hasGps) {
            const coord = [lat!, lon!];
            if (lastCoord) runningDist += separation(lastCoord, coord);
            lastCoord = coord;
            dist = runningDist;
          }
          if (dist === null) continue;
          points.push({
            distance: dist,
            ...(elev !== undefined ? { elevation: elev } : {}),
            ...(hasGps ? { lat, lon } : {})
          });
        }
        if (points.length < 2) throw Error('No route points found in FIT file.');
        if (points[0].distance !== 0) {
          const base = points[0].distance;
          for (const p of points) p.distance = Math.max(0, p.distance - base);
        }
        parsed = course(points);
      } else {
        parsed = parseRoute(await file.text());
      }
      this.routeOriginal.set(parsed);
      this.routeDraft.set(parsed);
      this.trimStartPct.set(0);
      this.trimEndPct.set(100);
      this.routeName.set(file.name.replace(/\.(gpx|tcx|fit|xml)$/i, ''));
      this.status.set(`${(parsed.length / 1000).toFixed(2)} km loaded`);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'Invalid GPX/TCX/FIT route.');
    }
  }

  reverseDraftRoute() {
    const r = this.routeDraft();
    if (!r) return;
    this.routeDraft.set(reverseRoute(r));
    this.status.set('Reversed');
  }

  applyRouteTrim(startPct: number, endPct: number) {
    const orig = this.routeOriginal();
    if (!orig) return;
    const s = Math.max(0, Math.min(95, startPct));
    const e = Math.max(s + 5, Math.min(100, endPct));
    this.trimStartPct.set(s);
    this.trimEndPct.set(e);
    try {
      this.routeDraft.set(trimRoute(orig, Math.round(orig.length * s / 100), Math.round(orig.length * e / 100)));
      this.error.set('');
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'Could not trim.');
    }
  }

  resetRouteTrim() {
    const orig = this.routeOriginal();
    if (!orig) return;
    this.trimStartPct.set(0);
    this.trimEndPct.set(100);
    this.routeDraft.set(orig);
    this.status.set('Reset');
  }

  async saveDraftRoute() {
    const r = this.routeDraft();
    if (!r) return;
    await this.store.saveRoute(this.routeName() || 'Route', r);
    this.status.set('Route saved');
  }

  readonly guidanceOnly = signal(false);

  simulateRoute(route: Route) {
    return !this.guidanceOnly() && this.session.canStartSimulation(route.ascent);
  }

  startRouteRide(route?: Route, title?: string) {
    const r = route ?? this.routeDraft();
    if (!r) return;
    this.session.reset();
    this.session.course.style.set('Route');
    const chosen = r === this.routeDraft() ? this.selected() : null;
    const profile = chosen?.route ?? (this.original() ? r : ridingProfile(r));
    this.session.course.elevationSource = chosen?.kind ?? (this.original() ? 'original' : 'corrected');
    this.session.course.originalProfile = profile !== r ? r : undefined;
    this.session.course.route.set(profile);
    this.session.control.enabled.set(this.simulateRoute(profile));
    this.session.workoutTitle.set(title || this.routeName() || 'Route ride');
    this.nav.go('ride');
    void this.session.toggle();
  }

  async onRideFile(file?: File) {
    if (!file) return;
    this.error.set('');
    this.status.set('');
    try {
      if (file.size > 10000000) throw Error('Max 10 MB.');
      const raw = JSON.parse(await file.text()) as Activity;
      if (!raw || !Array.isArray(raw.rows) || !Array.isArray(raw.blocks)) {
        throw Error('Invalid RideOS JSON.');
      }
      const imported: Activity = {
        ...raw,
        id: raw.id || localId(),
        title: raw.title || file.name.replace(/\.json$/i, ''),
        start: typeof raw.start === 'number' ? raw.start : Date.now(),
        packets: Array.isArray(raw.packets) ? raw.packets : [],
        events: Array.isArray(raw.events) ? raw.events : []
      };
      await this.store.saveRide(imported);
      this.nav.openRideDetail(imported);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'Could not import ride.');
    }
  }

  async saveTemplate() {
    this.error.set('');
    this.status.set('');
    if (!this.validPlan()) return;
    const clean = (this.mode() === 'import-workout' ? this.importedName() : this.name()).trim() || 'Custom workout';
    await this.store.saveTemplate(clean, this.currentDraft());
    this.status.set(`Saved "${clean}"`);
  }

  async scheduleDraft() {
    this.error.set('');
    this.status.set('');
    if (!this.validPlan() || !this.scheduleDate()) return;
    const clean = (this.mode() === 'import-workout' ? this.importedName() : this.name()).trim() || 'Custom workout';
    await this.store.scheduleWorkout({
      date: this.scheduleDate(),
      title: clean,
      workout: this.currentDraft(),
      category: 'Custom'
    });
    this.status.set(`Scheduled · ${this.scheduleDate()}`);
  }

  startDraft() {
    if (!this.validPlan()) return;
    const clean = (this.mode() === 'import-workout' ? this.importedName() : this.name()).trim() || 'Custom workout';
    this.session.course.style.set('Workout');
    this.session.configure(this.currentDraft(), clean);
    this.nav.go('ride');
    void this.session.toggle();
  }

  formatDuration(sec: number) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }
}
