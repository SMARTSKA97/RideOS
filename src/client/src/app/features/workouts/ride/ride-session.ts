import { localId } from '../../../core/local-id';
import { computed, inject, Injectable, OnDestroy, signal } from '@angular/core';
import { Settings } from '../../../core/settings';
import { RideStore } from '../../../core/store';
import { defaults, sample, schedule, skipRemaining, type Workout } from '@workout/ride';
import { RideClock } from '@workout/clock';
import { project, type Activity } from '@workout/activity';
import { blockAccuracyStatus, isPedallingStopped, RampStopMonitor, rollingAverage } from '@workout/metrics';
import { playCueBeep } from '../../../core/beep';
import { listenRideCommands, setScreenAwake, showRideAlert, startRideNotification, stopRideNotification, updateRideNotification } from '../../../core/ride-mode';
import { OpenRide } from './open-ride';
import { Devices } from '../../devices/devices';

@Injectable()
export class RideSession implements OnDestroy {
  private readonly elapsed = signal(0);
  private readonly active = signal(false);
  private readonly clock = new RideClock();
  private readonly settings = inject(Settings);
  private readonly store = inject(RideStore);
  private readonly config = signal<Workout>({ ...defaults });
  private readonly rampMonitor = new RampStopMonitor(10, 0.8);
  private idleSeconds = 0;
  private resumeSeconds = 0;
  private lastTickMs = 0;
  private lastBeepKey = '';
  private intensityChanges: { second: number; percent: number }[] = [];
  private lastCheckpoint = 0;
  private lastScoreSecond = -1;
  private powerWindow: (number | null)[] = [];
  private blockStats: { hits: number; valid: number }[] = [];
  private nativeCmdHandle?: { remove(): Promise<void> };
  private lastCheckpointedSeq = 0;
  private timer?: ReturnType<typeof setInterval>;
  private origin = 0;
  private recording?: Activity;
  private wake?: WakeLockSentinel;
  readonly workoutTitle = signal('Interval workout');
  readonly intensityPct = signal(100);
  readonly ergMode = signal(true);
  readonly freeTargetWatts = signal(150);
  readonly freeTargetCadence = signal(85);
  readonly autoPaused = signal(false);
  readonly rampCountdown = signal<number | null>(null);
  readonly completedActivity = signal<Activity | null>(null);
  readonly displayWatts = signal<number | null>(null);
  readonly blockStatuses = signal<('hit' | 'miss' | 'pending')[]>([]);
  readonly liveTrace = signal<{ target: number; actual: number | null }[]>([]);
  readonly hydrationAlert = signal(false);
  readonly nutritionAlert = signal(false);
  readonly devices = inject(Devices);
  readonly control = this.devices.control;
  readonly course = new OpenRide(() => this.control.capabilities().grade);
  readonly canControl = computed(() => {
    if (this.devices.mode() !== 'Smart') return false;
    const caps = this.control.capabilities();
    if (this.course.routing()) return !!caps.grade && this.course.grade() !== null;
    if (this.course.open()) return !!caps.resistance;
    const test = this.workout().ftpTest;
    if (test && test !== 'ramp' && test !== 'ramp-lite') return false;
    const blocks = this.plan().blocks;
    return !!caps.power && blocks.every(b => b.target > 0 && (b.endTarget ?? 1) > 0);
  });
  readonly ready = computed(() => this.devices.canRide() &&
    (!this.course.routing() || (!!this.course.route() && (this.simulated() || this.devices.live().speed !== undefined))));
  readonly simulated = computed(() => false);
  readonly workout = this.config.asReadonly();
  readonly plan = computed(() => schedule({ ...this.workout(), diagnostics: false }));
  readonly running = this.active.asReadonly();
  readonly speed = computed<1>(() => 1);
  readonly locked = computed(() => this.started() && !this.done());
  readonly current = computed(() => {
    const scale = this.intensityPct() / 100;
    const s = this.course.open() ? {
      t: Math.floor(this.elapsed()), i: 0,
      target: this.course.routing() ? 0 : this.freeTargetWatts(),
      left: 0,
      name: this.course.routing() ? 'Loop ' + this.course.lap() : 'Free ride',
      watts: this.course.simWatts(), cadence: this.freeTargetCadence(),
      rpmTarget: this.course.routing() ? undefined : this.freeTargetCadence(),
      next: '', cue: '', status: ''
    } : (() => {
      const base = sample(this.plan(), this.elapsed());
      return scale === 1 ? base : { ...base, target: Math.round(base.target * scale) };
    })();
    if (this.simulated()) return s;
    const live = this.devices.live();
    return { ...s, watts: live.watts ?? null, cadence: live.cadence === undefined ? null : Math.round(live.cadence) };
  });
  readonly done = computed(() => this.result()?.complete === true || (this.course.open() ? this.course.complete() : this.elapsed() >= this.plan().duration));
  readonly started = computed(() => this.running() || this.elapsed() > 0);
  readonly pausedReason = signal('');
  readonly result = signal<Activity | null>(null);

  private readonly subscription = this.devices.packets.subscribe(({at, source, values}) => {
    const rec = this.recording;
    if (!this.active() || this.autoPaused() || !rec || rec.mode === 'Simulator') return;
    const last = rec.events.at(-1)!;
    const elapsedMs = Math.floor(at - this.origin);
    const activeMs = Math.round(last.active * 1000) + elapsedMs - last.offset;
    if (this.course.open() && values.speed !== undefined) {
      this.course.advance(this.course.distance.add(activeMs,values.speed,source));
    }
    if (this.course.open() || activeMs < this.plan().duration * 1000) {
      rec.packets.push({sequence: rec.packets.length, elapsedMs, activeMs, source, values});
    }
  });

  configure(workout: Workout, title = 'Custom workout', forceReset = true) {
    if (this.locked() && !forceReset) return;
    schedule(workout);
    this.reset();
    this.config.set({ ...workout });
    this.workoutTitle.set(title);
    this.control.enabled.set(false);
  }

  adjustIntensity(deltaPct: number) {
    if (this.workout().ftpTest) return;
    this.intensityPct.update(v => Math.max(50, Math.min(150, v + deltaPct)));
    this.intensityChanges.push({second: Math.floor(this.elapsed()), percent: this.intensityPct()});
  }

  adjustFreeTarget(deltaWatts: number) {
    this.freeTargetWatts.update(v => Math.max(30, Math.min(1000, v + deltaWatts)));
  }

  adjustFreeCadence(deltaRpm: number) {
    this.freeTargetCadence.update(v => Math.max(40, Math.min(140, v + deltaRpm)));
  }

  /** TrainerDay-style quick control: cycle displayed power smoothing between 1s, 3s and 10s. */
  cycleSmoothing() {
    const cur = this.settings.value().powerSmoothing;
    const next: 1 | 3 | 10 = cur === 1 ? 3 : cur === 3 ? 10 : 1;
    this.settings.update({ powerSmoothing: next });
    this.displayWatts.set(rollingAverage(this.powerWindow, next));
  }

  /** TrainerDay-style quick control: extend the active block by 30 seconds. */
  extendBlock(extraSeconds = 30) {
    if (this.course.open() || this.workout().ftpTest || this.autoPaused()) return;
    const curIndex = this.current().i;
    if (curIndex < 0) return;
    const blocks = this.plan().blocks.map((b, i) =>
      i === curIndex ? { ...b, seconds: Math.min(21600, b.seconds + extraSeconds) } : b
    );
    const total = blocks.reduce((sum, b) => sum + b.seconds, 0);
    if (total > 21600) return;
    this.config.update(old => ({ ...old, imported: blocks }));
    if (this.recording) this.recording.blocks = blocks;
    this.clock.setLimit(total);
  }

  /** TrainerDay-style quick control: skip the current block (or warmup) immediately. */
  skipBlock() {
    if (this.course.open() || this.workout().ftpTest || this.autoPaused()) return;
    const plan = this.plan();
    const blocks = skipRemaining(plan, this.elapsed());
    if (!blocks) {
      void this.finishEarly();
      return;
    }
    if (blocks.length < plan.blocks.length) this.blockStats.splice(this.current().i, 1);
    this.config.update(old => ({ ...old, imported: blocks }));
    if (this.recording) this.recording.blocks = blocks;
    this.clock.setLimit(blocks.reduce((sum, b) => sum + b.seconds, 0));
  }

  async toggle() {
    if (this.running()) return this.tick(true);
    if (!this.ready() || this.control.busy() || this.course.lapEnd()) return;
    if (this.done()) this.reset();
    if (this.canControl() && this.control.enabled()) {
      if (!await this.control.acquire()) return;
      if (!this.ready() || document.hidden) { this.control.stop(); return; }
    }
    this.course.distance.reset();
    const now = performance.now();
    this.lastTickMs = now;
    this.idleSeconds = 0;
    this.resumeSeconds = 0;
    this.autoPaused.set(false);
    if (!this.recording) {
      this.origin = now;
      this.recording = {
        id: localId(),
        title: this.course.open() ? (this.course.routing() ? 'Route ride' : 'Free ride') : this.workoutTitle(),
        start: Date.now(), mode: this.devices.mode(),
        style: this.course.style(), ftpTest: this.course.open() ? undefined : this.workout().ftpTest, blocks: this.plan().blocks, events: [], packets: [], rows: []
      };
    }
    this.recording.events.push({offset: Math.floor(now - this.origin), active: this.elapsed(), running: true});
    this.result.set(null);
    this.pausedReason.set('');
    this.clock.start(now, this.course.open() ? Infinity : this.plan().duration, this.speed());
    this.active.set(true);
    this.timer = setInterval(() => this.tick(), 200);
    // Keep screen permanently awake during ride mode (native Android flag + Web Wake Lock fallback).
    void setScreenAwake(true);
    const cur = this.current();
    const noteBody = `${cur.watts ?? '—'} W · ${cur.target ? 'Target ' + cur.target + ' W' : cur.name}`;
    void startRideNotification(this.workoutTitle(), noteBody, false);
    if (document.hidden) {
      void showRideAlert('Ride started', this.workoutTitle());
    }
    navigator.wakeLock?.request('screen').then(lock => {
      if (this.running()) this.wake = lock;
      else void lock.release();
    }).catch(() => {});
  }

  reset() {
    this.stop();
    this.clock.reset();
    this.course.reset();
    this.control.enabled.set(false);
    this.rampMonitor.reset();
    if (this.recording && !this.result()?.complete && this.store.checkpoint()?.activity.id === this.recording.id) {
      void this.store.clearCheckpoint();
    }
    this.recording = undefined;
    this.result.set(null);
    this.completedActivity.set(null);
    this.pausedReason.set('');
    this.autoPaused.set(false);
    this.rampCountdown.set(null);
    this.intensityChanges = [];
    this.intensityPct.set(100);
    this.idleSeconds = 0;
    this.resumeSeconds = 0;
    this.lastBeepKey = '';
    this.lastCheckpoint = 0;
    this.lastCheckpointedSeq = 0;
    this.lastScoreSecond = -1;
    this.powerWindow = [];
    this.blockStats = [];
    this.displayWatts.set(null);
    this.blockStatuses.set([]);
    this.liveTrace.set([]);
    this.hydrationAlert.set(false);
    this.nutritionAlert.set(false);
    this.elapsed.set(0);
    void setScreenAwake(false);
    void stopRideNotification();
  }

  /**
   * Phase 1 (v0.16.0): Resume an interrupted workout from its exact checkpoint position.
   * Starts paused for safety so trainer load never engages automatically.
   */
  resumeFromCheckpoint(activity: Activity, elapsedSeconds: number) {
    this.reset();
    this.course.style.set(activity.style ?? 'Workout');
    if (activity.style === 'Workout' || !activity.style) {
      this.config.set({ ...defaults, imported: [...activity.blocks], ftpTest: activity.ftpTest });
    }
    this.workoutTitle.set(activity.title || 'Recovered ride');
    this.recording = {
      ...activity,
      complete: undefined,
      rows: activity.rows.slice(),
      packets: activity.packets.slice(),
      events: activity.events.slice()
    };
    this.lastCheckpointedSeq = activity.packets.length;
    const total = this.course.open() ? Infinity : this.plan().duration;
    const resumeAt = Math.max(0, Math.min(elapsedSeconds, total));
    this.elapsed.set(resumeAt);
    this.clock.seek(resumeAt, performance.now(), total, this.speed());
    this.result.set({ ...this.recording });
    this.pausedReason.set('Restored · Tap Resume when ready');
  }

  /** Finishes an active or paused structured workout early (e.g. Ramp FTP test exhaustion) and saves it. */
  async finishEarly(): Promise<Activity | null> {
    if (this.course.open()) {
      this.finish();
      const res = this.result();
      if (res?.rows.length) {
        await this.persistFinished(res);
        this.completedActivity.set(res);
      }
      return res;
    }
    if (this.running()) this.tick(true);
    const res = this.result();
    if (res?.complete) return res;
    if (!res?.rows.length) {
      this.reset();
      return null;
    }
    void setScreenAwake(false);
    void stopRideNotification();
    const finalized: Activity = { ...res, complete: true };
    this.result.set(finalized);
    this.completedActivity.set(finalized);
    await this.persistFinished(finalized);
    return finalized;
  }

  finish() {
    if (!this.course.open()) return;
    if (this.running()) this.tick(true);
    const result = this.result();
    if (!result?.rows.length) { this.reset(); return; }
    void setScreenAwake(false);
    void stopRideNotification();
    this.course.complete.set(true);
    this.course.lapEnd.set(false);
    this.result.set({...result,complete:true});
  }

  nextLoop() {
    if (!this.course.lapEnd() || this.running()) return;
    this.course.boundaries.push(this.course.rows.length);
    this.course.lap.update(n => n + 1);
    this.course.lapEnd.set(false);
    void this.toggle();
  }

  private readonly onVisibility = () => {
    if (document.hidden && this.control.busy() && !this.running()) this.control.stop();
    // Background riding stays active (no auto-pause just for leaving foreground).
    // When returning to foreground during a ride, re-affirm screen wake lock.
    if (!document.hidden && this.running()) {
      void setScreenAwake(true);
      navigator.wakeLock?.request('screen').then(lock => {
        if (this.running()) this.wake = lock;
        else void lock.release();
      }).catch(() => {});
    }
  };

  constructor() {
    document.addEventListener('visibilitychange', this.onVisibility);
    void listenRideCommands(cmd => {
      if (cmd === 'toggle_pause') void this.toggle();
      else if (cmd === 'stop') void this.finishEarly();
    }).then(handle => {
      if (handle) this.nativeCmdHandle = handle;
    });
  }

  ngOnDestroy() {
    document.removeEventListener('visibilitychange', this.onVisibility);
    void this.nativeCmdHandle?.remove();
    void setScreenAwake(false);
    void stopRideNotification();
    this.stop();
    this.subscription.unsubscribe();
  }

  private tick(pause = false) {
    const now = performance.now();
    const dt = Math.max(0, (now - this.lastTickMs) / 1000);
    this.lastTickMs = now;
    if (this.control.active() && (this.control.failure() || !this.canControl())) {
      pause = true;
      this.pausedReason.set('Control lost. Check your trainer before resuming.');
    }
    if (!this.ready()) {
      this.pausedReason.set('Required signal lost. Wake or reconnect the sensor, then resume.');
      pause = true;
    }

    // Real-ride auto-pause (3 s stop) and smart auto-resume grace (2 s pedalling).
    const isReal = !this.simulated();
    const progress = this.clock.tick(now, pause);
    if (!pause && isReal && (this.autoPaused() || this.settings.value().autoPause) && (this.course.open() || !this.workout().ftpTest)) {
      const live = this.devices.live();
      if (isPedallingStopped(live.cadence, live.speed, live.watts)) {
        this.idleSeconds += dt;
        this.resumeSeconds = 0;
        if (!this.autoPaused() && this.idleSeconds >= 3 && !progress.finished) {
          const frozen = this.clock.tick(now, true);
          this.recording!.events.push({offset: Math.floor(now - this.origin), active: frozen.elapsed, running: false});
          this.elapsed.set(frozen.elapsed);
          this.autoPaused.set(true);
          this.pausedReason.set('Auto-paused · Pedal to resume.');
          void updateRideNotification(this.workoutTitle(), 'Auto-paused · Pedal to resume', true);
          if (document.hidden) {
            void showRideAlert('Ride auto-paused', 'Start pedalling to resume ' + this.workoutTitle());
          }
        }
      } else {
        this.idleSeconds = 0;
        if (this.autoPaused()) {
          this.resumeSeconds += dt;
          if (this.resumeSeconds >= 2) {
            this.recording!.events.push({offset: Math.floor(now - this.origin), active: this.elapsed(), running: true});
            this.course.distance.reset();
            this.clock.start(now, this.course.open() ? Infinity : this.plan().duration, 1);
            this.autoPaused.set(false);
            this.resumeSeconds = 0;
            this.pausedReason.set('');
            void updateRideNotification(this.workoutTitle(), 'Resumed', false);
          }
        }
      }
      if (this.autoPaused()) return;
    }

    // Ramp FTP test auto-cancellation (Zwift / TrainerRoad / MyWhoosh style).
    const proto = this.course.open() ? undefined : this.workout().ftpTest;
    let rampTriggered = false;
    if (!pause && (proto === 'ramp' || proto === 'ramp-lite') && this.settings.value().rampAutoStop) {
      const cur = this.current();
      const status = this.rampMonitor.update({
        blockIndex: cur.i,
        targetWatts: cur.target,
        actualWatts: cur.watts,
        cadence: cur.cadence,
        dtSeconds: dt * this.speed()
      });
      this.rampCountdown.set(status.failing ? status.remaining : null);
      if (status.triggered) {
        pause = true;
        rampTriggered = true;
        this.pausedReason.set('Ramp test ended automatically · Calculating FTP.');
      }
    } else if (pause) {
      this.rampCountdown.set(null);
    }

    const c = this.course;
    const before = this.elapsed();
    let tick = rampTriggered && !progress.finished ? this.clock.tick(now, true) : progress;
    if (c.open()) {
      const previous = c.meters();
      if (this.simulated()) c.advance((tick.elapsed - before) * c.simSpeed());
      if (c.lapEnd() && !pause) { tick = this.clock.tick(now,true); pause = true; }
      while (c.rows.length < Math.floor(tick.elapsed)) {
        const meters = this.simulated() ? Math.min(c.meters(),previous + (c.rows.length + 1 - before)*c.simSpeed()) : c.meters();
        const hasSpeed = this.simulated() || this.devices.live().speed !== undefined;
        const pos = c.routing() && hasSpeed ? c.positionAtMeters(meters) : {};
        c.rows.push({offset:0, block:c.lap()-1, target:c.routing() ? 0 : this.freeTargetWatts(),
          meters:hasSpeed ? meters : undefined,
          grade:c.grade() ?? undefined, level:c.routing() ? undefined : c.level(),
          ...pos,
          ...(this.simulated() ? {watts:c.simWatts(),cadence:this.freeTargetCadence(),speed:c.simSpeed()} : {})});
      }
    }
    this.elapsed.set(tick.elapsed);

    // Track 1s/3s/10s smoothed display watts (raw FIT/TCX data remains unsmoothed!).
    const liveCur = this.current();
    const sec = Math.floor(tick.elapsed);
    if (sec !== this.lastScoreSecond && !pause) {
      this.lastScoreSecond = sec;
      this.powerWindow.push(liveCur.watts);
      if (this.powerWindow.length > 10) this.powerWindow.shift();
      this.displayWatts.set(rollingAverage(this.powerWindow, this.settings.value().powerSmoothing));
      this.liveTrace.update(list => [...list.slice(-59), { target: liveCur.target, actual: liveCur.watts }]);

      // Configurable hydration & nutrition reminders (each displays for 15 active seconds).
      const prefs = this.settings.value();
      const hydSec = Math.max(300, (prefs.hydrationIntervalMin || 15) * 60);
      if (prefs.hydrationReminders && sec >= hydSec && sec % hydSec < 15) {
        this.hydrationAlert.set(true);
      } else {
        this.hydrationAlert.set(false);
      }
      const nutSec = Math.max(600, (prefs.nutritionIntervalMin || 30) * 60);
      if (prefs.nutritionReminders && sec >= nutSec && sec % nutSec < 15) {
        this.nutritionAlert.set(true);
      } else {
        this.nutritionAlert.set(false);
      }

      // Zwift-style per-block accuracy tracking for profile bar coloring.
      if (!c.open() && liveCur.i >= 0 && liveCur.target > 0 && liveCur.watts !== null) {
        const entry = this.blockStats[liveCur.i] ?? { hits: 0, valid: 0 };
        const tol = Math.max(5, Math.round(liveCur.target * 0.05));
        entry.valid++;
        if (Math.abs(liveCur.watts - liveCur.target) <= tol) entry.hits++;
        this.blockStats[liveCur.i] = entry;
        const statuses = this.plan().blocks.map((_, i) => {
          const st = this.blockStats[i];
          return st ? blockAccuracyStatus(st.hits, st.valid) : 'pending';
        });
        this.blockStatuses.set(statuses);
      }

      // 3-2-1 audio/haptic countdown cue before interval change.
      if (!c.open() && this.settings.value().audioCues && liveCur.left >= 1 && liveCur.left <= 3 && liveCur.next) {
        const key = `${liveCur.i}-${liveCur.left}`;
        if (key !== this.lastBeepKey) {
          this.lastBeepKey = key;
          playCueBeep(liveCur.left === 1);
        }
      }

      // Keep ongoing top media-style notification updated every second.
      const mins = Math.floor(sec / 60);
      const rem = String(sec % 60).padStart(2, '0');
      const wText = (this.displayWatts() ?? liveCur.watts) === null ? '—' : `${this.displayWatts() ?? liveCur.watts} W`;
      const tText = liveCur.target ? ` / ${liveCur.target} W` : '';
      void updateRideNotification(this.workoutTitle(), `${wText}${tText} · ${mins}:${rem}`, false);

      // Phase 1 (v0.16.0): incremental checkpoint every 5 active seconds (appends only new raw packets).
      if (this.recording && !tick.finished && Math.floor(sec / 5) > this.lastCheckpoint) {
        this.lastCheckpoint = Math.floor(sec / 5);
        const snap = this.snapshot(tick.elapsed);
        const newPackets = this.recording.packets.slice(this.lastCheckpointedSeq);
        this.lastCheckpointedSeq = this.recording.packets.length;
        void this.store.appendCheckpoint(snap, sec, newPackets);
      }
    }

    if (!pause && !tick.finished) {
      if (this.control.active()) {
        if (c.routing()) this.control.set('grade',Math.round(c.appliedGrade()*100));
        else if (c.open() || (!this.ergMode() && this.control.capabilities().resistance)) {
          const limits = this.control.capabilities().resistance!;
          this.control.set('resistance',limits.min + c.level()/100 * (limits.max-limits.min));
        } else this.control.set('power',this.current().target, this.settings.value().ergPowerCapW);
      }
      return;
    }
    this.stop();
    const snapshot = this.snapshot(tick.elapsed, tick.finished || rampTriggered);
    this.recording!.events = snapshot.events.slice();
    this.result.set(snapshot);
    if (tick.finished || rampTriggered) {
      this.completedActivity.set(snapshot);
      void this.persistFinished(snapshot);
      void setScreenAwake(false);
      void stopRideNotification();
      if (document.hidden) {
        void showRideAlert('Ride complete', this.workoutTitle());
      }
    } else if (pause) {
      void this.store.saveCheckpoint(snapshot, Math.floor(tick.elapsed));
      void updateRideNotification(this.workoutTitle(), 'Paused', true);
      if (document.hidden) {
        void showRideAlert('Ride paused', this.workoutTitle() + ' is paused');
      }
    }
  }

  private snapshot(elapsed: number, complete = false): Activity {
    const c = this.course;
    const source = this.recording!;
    const rec = { ...source, events: source.events.slice(), packets: source.packets.slice() };
    const start = rec.events.at(-1)!;
    if (start.running) rec.events.push({offset: Math.round(start.offset + (elapsed - start.active) * 1000),
      active: elapsed, running: false});
    const plan = this.plan();
    let event = 0;
    let intensity = -1;
    rec.rows = Array.from({length: Math.floor(elapsed)}, (_, t) => {
      while (rec.events[event + 2]?.active <= t) event += 2;
      const anchor = rec.events[event];

      const offset = rec.mode === 'Simulator' ? t * 1000 : anchor.offset + Math.round((t - anchor.active) * 1000);
      if (c.open()) return {...c.rows[t],offset};
      const s = sample(plan,t);
      while (this.intensityChanges[intensity + 1]?.second <= t) intensity++;
      return {offset, block: s.i, target: Math.round(s.target * (this.intensityChanges[intensity]?.percent ?? 100) / 100),
        watts: rec.mode === 'Simulator' ? s.watts ?? undefined : undefined,
        cadence: rec.mode === 'Simulator' ? s.cadence ?? undefined : undefined};
    });
    if (c.open()) {
      const last = rec.rows.at(-1);
      if (last && (this.simulated() || rec.packets.some(p => p.values.speed !== undefined))) {
        last.meters = c.meters();
      }
      rec.complete = false;
      const hasSpeed = this.simulated() || rec.packets.some(p => p.values.speed !== undefined);
      rec.routeMeters = hasSpeed ? c.meters() : undefined;
      rec.elevationGainM = c.routing() && c.route()?.ascent !== null && hasSpeed
        ? Math.round(c.climbedM() * 10) / 10
        : undefined;
      rec.laps = c.routing() ? c.lap() - (c.lapEnd() ? 0 : 1) : undefined;
      const boundaries = [0,...c.boundaries,rec.rows.length];
      rec.blocks = boundaries.slice(1).map((end,i) => ({
        name:c.routing() ? 'Loop ' + (i+1) : 'Free ride', seconds:end-boundaries[i],target:0,effort:false
      })).filter(b => b.seconds > 0);
    }
    project(rec.packets, rec.rows);
    return { ...rec, complete: complete ? true : rec.complete };
  }

  private async persistFinished(activity: Activity) {
    if (await this.store.finalizeRide(activity) && activity.mode !== 'Simulator' && this.settings.value().autoUploadIntervals) {
      await this.store.enqueueUpload(activity.id);
    }
  }

  private stop() {
    this.control.stop();
    clearInterval(this.timer);
    void this.wake?.release();
    this.wake = undefined;
    this.active.set(false);
  }
}
