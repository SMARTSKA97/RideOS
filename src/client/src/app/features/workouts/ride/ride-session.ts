import { MotionEngine } from '@workout/motion-engine';
import { routeStopped } from '@workout/distance';
import { localId } from '../../../core/local-id';
import { computed, inject, Injectable, OnDestroy, signal } from '@angular/core';
import { Settings } from '../../../core/settings';
import { RideStore } from '../../../core/store';
import { defaults, sample, schedule, skipRemaining, type Workout } from '@workout/ride';
import { RideClock } from '@workout/clock';
import { project, type Activity } from '@workout/activity';
import { RidePower, blockAccuracyStatus, isPedallingStopped, RampStopMonitor, rollingAverage } from '@workout/metrics';
import { LowCadenceProtection, type CadenceProtectionState } from '@workout/trainer/power-protection';
import { buildTrainerReport, type TrainerReportMetrics } from '@workout/trainer/trainer-analysis';
import { playCueBeep } from '../../../core/beep';
import { TrainerPreferences } from '../../../core/trainer-preferences';
import { listenRideCommands, setScreenAwake, showRideAlert, startRideNotification, stopRideNotification, updateRideNotification } from '../../../core/ride-mode';
import { OpenRide } from './open-ride';
import { Devices } from '../../devices/devices';

@Injectable()
export class RideSession implements OnDestroy {
  private readonly elapsed = signal(0);
  private readonly active = signal(false);
  private readonly clock = new RideClock();
  private readonly settings = inject(Settings);
  private readonly trainerPrefs = inject(TrainerPreferences);
  private readonly store = inject(RideStore);
  private readonly config = signal<Workout>({ ...defaults });
  private readonly rampMonitor = new RampStopMonitor(10, 0.8);
  private readonly cadenceProtection = new LowCadenceProtection();
  private controlledSec = 0;
  private timeUnconfirmedSec = 0;
  private timeByModeSec = { erg: 0, resistance: 0, gradient: 0 };
  private lastControlReport = signal<TrainerReportMetrics | null>(null);
  private idleSeconds = 0;
  private resumeSeconds = 0;
  private lastTickMs = 0;
  private lastBeepKey = '';
  private intensityChanges: { second: number; percent: number }[] = [];
  private lastCheckpoint = 0;
  private lastScoreSecond = -1;
  readonly rideMeters = signal<number | null>(null);
  private readonly wheelSeconds = new Map<number, number>();
  readonly workKj = signal<number | null>(null);
  readonly averagePower = signal<number | null>(null);
  private power = new RidePower();
  private powerWindow: (number | null)[] = [];
  private blockStats: { hits: number; valid: number }[] = [];
  private nativeCmdHandle?: { remove(): Promise<void> };
  private lastCheckpointedSeq = 0;
  private timer?: ReturnType<typeof setInterval>;
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private recoveryLastMs = 0;
  private origin = 0;
  private recording?: Activity;
  private wake?: WakeLockSentinel;
  readonly workoutTitle = signal('Interval workout');
  readonly intensityPct = signal(100);
  readonly ergMode = signal(true);
  readonly freeTargetWatts = signal(150);
  readonly freeTargetCadence = signal(85);
  readonly autoPaused = signal(false);
  readonly ftpSnapshot = signal<number | undefined>(undefined);
  readonly rampCountdown = signal<number | null>(null);
  readonly completedActivity = signal<Activity | null>(null);
  readonly displayWatts = signal<number | null>(null);
  readonly blockStatuses = signal<('hit' | 'miss' | 'pending')[]>([]);
  readonly powerTrace = signal<(number | null)[]>([]);
  readonly hydrationAlert = signal(false);
  readonly nutritionAlert = signal(false);
  readonly cadenceProtectionState = signal<CadenceProtectionState>('normal');
  readonly cadenceProtectionMessage = signal('');
  readonly previousTargetBeforeInterrupt = signal<number | null>(null);
  readonly trainerReport = this.lastControlReport.asReadonly();
  readonly devices = inject(Devices);
  readonly control = this.devices.control;
  readonly course = new OpenRide(() => this.control.capabilities().grade);
  readonly effectiveErgCapW = computed(() => {
    const riderCap = this.settings.value().ergPowerCapW;
    const profileCap = this.trainerPrefs.value().maxErgPowerW;
    const trainerMax = this.control.capabilities().power?.max ?? Infinity;
    return Math.max(100, Math.min(riderCap, profileCap, trainerMax));
  });
  readonly ergRangeWarning = computed(() => {
    if (this.course.open()) return '';
    const maxBlock = Math.max(0, ...this.plan().blocks.map(b => Math.max(b.target, b.endTarget ?? 0)));
    const scaledMax = Math.round(maxBlock * (this.intensityPct() / 100));
    const cap = this.effectiveErgCapW();
    return scaledMax > cap ? `Workout peak (${scaledMax} W) exceeds current ERG limit (${cap} W).` : '';
  });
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
  private readonly motionLocked = signal(false);
  private riderKg = 0;
  private bikeKg = 0;
  private dragArea = .32;
  readonly usePowerMotion = computed(() => {
    if (!this.course.routing()) return false;
    if (this.motionLocked()) return this.course.powerBased();
    const prefs = this.settings.value();
    return prefs.roadPhysics && prefs.riderKg !== null && this.course.grade() !== null &&
      this.devices.live().watts !== undefined;
  });
  readonly ready = computed(() => {
    if (!this.devices.canRide()) return false;
    if (!this.course.routing()) return true;
    const live = this.devices.live();
    return !!this.course.route() && (this.simulated() ||
      (this.usePowerMotion() ? live.watts !== undefined : live.speed !== undefined));
  });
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

  private readonly subscription = this.devices.packets.subscribe(({at, parsedAt, source, values, ...metadata}) => {
    const rec = this.recording;
    if (!this.active() || this.autoPaused() || !rec || rec.mode === 'Simulator') return;
    const last = rec.events.at(-1)!;
    if (at - this.lastTickMs > 10000) {
      this.tick(true);
      return;
    }
    const elapsedMs = Math.floor(at - this.origin);
    let physicsProcessedAt: number | undefined;
    const activeMs = Math.round(last.active * 1000) + elapsedMs - last.offset;
    if (this.course.routing() && this.course.powerBased()) {
      if (values.watts !== undefined && activeMs >= 0) {
        this.course.advancePower(activeMs, { source, watts: values.watts });
        physicsProcessedAt = performance.now() - this.origin;
      }
    } else if (this.course.open() && values.speed !== undefined) {
      const c = this.course;
      const live = this.devices.live();
      if (c.routing()) {
        c.advance(c.distance.step(activeMs, values.speed, source, c.grade() ?? 0,
          values.cadence ?? live.cadence, values.watts ?? live.watts));
        c.routeSpeed.set(c.distance.speed);
      } else {
        c.advance(c.distance.add(activeMs, values.speed, source));
      }
    }
    if (this.course.open() || activeMs < this.plan().duration * 1000) {
      if (values.speed !== undefined && activeMs >= 0 && !this.course.routing()) {
        if (this.course.open()) this.rideMeters.set(this.course.meters());
        else this.wheelSeconds.set(Math.floor(activeMs / 1000), values.speed);
      }
      if (values.watts !== undefined && activeMs >= 0) {
        this.power.add(activeMs, values.watts);
        this.averagePower.set(this.power.average);
        this.workKj.set(this.power.workKj);
      }
      rec.packets.push({...metadata, sequence: rec.packets.length, elapsedMs, activeMs, source, values,
        timing: { javascriptReceivedAt: at - this.origin, parsedAt: parsedAt - this.origin,
          physicsProcessedAt, recordedAt: performance.now() - this.origin } });
    }
  });

  private applyTrainerPreferences() {
    const prefs = this.trainerPrefs.value();
    this.course.level.set(prefs.startingResistancePct);
    this.course.configureSlope(prefs.hillDifficultyPct);
    if (prefs.preferredMode === 'guidance') {
      this.control.enabled.set(false);
      this.ergMode.set(false);
    } else {
      this.ergMode.set(prefs.preferredMode !== 'resistance');
    }
  }

  private startRecoveryMonitor() {
    if (this.recoveryTimer) return;
    this.recoveryLastMs = performance.now();
    this.recoveryTimer = setInterval(() => {
      const now = performance.now();
      const dt = Math.max(0, (now - this.recoveryLastMs) / 1000);
      this.recoveryLastMs = now;
      const state = this.cadenceProtection.currentState;
      if (state !== 'sustained-low-cadence' && state !== 'pedalling-stopped' && state !== 'recovering') {
        this.stopRecoveryMonitor();
        return;
      }
      const status = this.cadenceProtection.update({
        cadenceRpm: this.devices.live().cadence,
        targetWatts: 0,
        dtSeconds: dt
      });
      this.cadenceProtectionState.set(status.state);
      this.cadenceProtectionMessage.set(status.message);
    }, 250);
  }

  private stopRecoveryMonitor() {
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = undefined;
    }
  }

  private needsProtectionConfirmation(): boolean {
    const state = this.cadenceProtectionState();
    return state === 'sustained-low-cadence' || state === 'pedalling-stopped' || state === 'recovering';
  }

  configure(workout: Workout, title = 'Custom workout', forceReset = true) {
    if (this.locked() && !forceReset) return;
    schedule(workout);
    this.reset();
    this.config.set({ ...workout });
    this.workoutTitle.set(title);
    this.control.enabled.set(false);
    this.applyTrainerPreferences();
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

  setResistanceLevel(percent: number) {
    if (this.course.routing() || !Number.isFinite(percent)) return;
    const clamped = Math.max(0, Math.min(100, Math.round(percent * 2) / 2));
    this.course.level.set(clamped);
    if (this.control.active() && !this.course.routing() && this.control.capabilities().resistance) {
      const limits = this.control.capabilities().resistance!;
      this.control.set('resistance', limits.min + clamped / 100 * (limits.max - limits.min));
    }
  }

  adjustResistance(deltaPct: number) {
    this.setResistanceLevel(this.course.level() + deltaPct);
  }

  setControlMode(mode: 'erg' | 'resistance' | 'guidance') {
    if (this.course.routing() && mode !== 'guidance') return;
    if (mode === 'guidance') {
      this.control.enabled.set(false);
      this.control.stop();
      return;
    }
    if (mode === 'erg') {
      this.ergMode.set(true);
      this.trainerPrefs.update({ preferredMode: 'erg' });
    } else {
      this.ergMode.set(false);
      this.trainerPrefs.update({ preferredMode: 'resistance' });
    }
  }

  continueWithoutControl() {
    this.stopRecoveryMonitor();
    if (this.control.active() || this.control.busy()) {
      void this.control.emergencyRelease();
    }
    this.control.acknowledgeFailure();
    this.control.dismissReconnectNotice();
    this.control.enabled.set(false);
    this.cadenceProtection.reset();
    this.cadenceProtectionState.set('normal');
    this.cadenceProtectionMessage.set('');
    this.pausedReason.set('Guidance only · Tap Resume when ready');
  }

  async confirmCadenceResume() {
    const liveWatts = this.devices.live().watts ?? 60;
    const accepted = this.cadenceProtection.confirmResume(liveWatts);
    if (!accepted) {
      this.cadenceProtectionMessage.set('Hold steady cadence for 2 seconds before resuming target.');
      return;
    }
    this.stopRecoveryMonitor();
    this.cadenceProtectionState.set(this.cadenceProtection.currentState);
    if (!this.running() && this.ready()) {
      // BUG-02 fix: explicitly re-arm trainer control so ERG actually reacquires before claiming gradual resume.
      const shouldReacquire = this.canControl() && this.ergMode();
      if (shouldReacquire) {
        this.control.acknowledgeFailure();
        this.control.enabled.set(true);
      }
      await this.toggle();
      if (shouldReacquire && !this.control.active()) {
        const msg = this.running()
          ? 'Trainer control unavailable · Continuing in guidance only.'
          : 'Trainer control unavailable · Workout paused. Tap Continue manually to ride without control.';
        this.cadenceProtectionMessage.set(msg);
        this.pausedReason.set(msg);
        return;
      }
      this.cadenceProtectionMessage.set(shouldReacquire
        ? 'Resuming gradually toward target'
        : 'Resumed in guidance only');
    }
  }

  async releaseTrainer(): Promise<string> {
    this.cadenceProtection.reset();
    this.cadenceProtectionState.set('normal');
    this.cadenceProtectionMessage.set('');
    const msg = await this.control.emergencyRelease();
    if (this.running()) this.tick(true);
    this.pausedReason.set(msg);
    return msg;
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

  canStartSimulation(ascent: number | null) {
    return ascent !== null && this.devices.mode() === 'Smart' && !!this.control.capabilities().grade &&
      this.trainerPrefs.value().preferredMode !== 'guidance' && !this.control.controlInterrupted() &&
      !this.control.reconnectedNotice() && !this.control.failure() && !this.control.calibrating();
  }

  private routeMass() {
    if (!this.course.routing()) return undefined;
    const { riderKg, bikeKg } = this.motionLocked() ? { riderKg: this.riderKg, bikeKg: this.bikeKg } : this.settings.value();
    return riderKg ? { riderKg, bikeKg } : undefined;
  }

  async enableRouteControl() {
    if (!this.course.routing() || !this.canControl() || !this.running() || !this.ready() ||
        this.autoPaused() || this.control.busy() || this.control.active() || document.hidden) return;
    this.course.gradientController.reset();
    this.control.enabled.set(true);
    if (!await this.control.acquire(this.routeMass())) return;
    if (!this.running() || !this.ready() || document.hidden) this.control.stop();
  }

  async toggle() {
    if (this.devices.control.calibrating()) return;
    if (this.running()) return this.tick(true);
    if (!this.ready() || this.control.busy() || this.course.lapEnd()) return;
    // All resume paths (button, notification, recovery UI) must enforce cadence recovery stability.
    if (this.needsProtectionConfirmation()) {
      await this.confirmCadenceResume();
      return;
    }
    if (this.done()) this.reset();
    if (this.canControl() && this.control.enabled()) {
      if (!await this.control.acquire(this.routeMass())) return;
      if (!this.ready() || document.hidden) { this.control.stop(); return; }
    }
    this.course.resetMotion();
    if (!this.motionLocked() && this.course.routing()) {
      this.riderKg = this.settings.value().riderKg ?? 0;
      this.bikeKg = this.settings.value().bikeKg;
      this.dragArea = { upright: .44, hoods: .32, drops: .27 }[this.settings.value().posture];
      this.course.powerBased.set(this.usePowerMotion());
      this.motionLocked.set(true);
    }
    const now = performance.now();
    this.lastTickMs = now;
    this.idleSeconds = 0;
    this.resumeSeconds = 0;
    this.autoPaused.set(false);
    if (!this.recording) {
      this.origin = now;
      this.recording = {
        id: localId(),
        title: this.course.open() && !this.course.routing() ? 'Free ride' : this.workoutTitle(),
        start: Date.now(), mode: this.devices.mode(),
        elevationSource: this.course.routing() ? this.course.elevationSource : undefined,
        ftpW: this.settings.value().ftp, ftpVerified: this.settings.value().ftpHistory.length > 0,
        originalProfile: this.course.originalProfile,
        routeProfile: this.course.routing() ? this.course.route() ?? undefined : undefined,
        loopMode: this.course.routing() ? this.course.loopMode() : undefined,
        targetLoops: this.course.routing() ? this.course.targetLoops() : undefined,
        trainerDifficultyPct: this.course.routing() ? this.course.scale() : undefined,
        efficiencyPct: this.settings.value().efficiencyPct,
        physics: this.course.powerBased() ? { version: 2, riderKg: this.riderKg, bikeKg: this.bikeKg, dragArea: this.dragArea,
          rolling: this.settings.value().rolling, airDensity: this.settings.value().airDensity } : undefined,
        style: this.course.style(), ftpTest: this.course.open() ? undefined : this.workout().ftpTest, blocks: this.plan().blocks, events: [], packets: [], rows: []
      };
    }
    this.ftpSnapshot.set(this.recording.ftpW);
    if (!this.course.motion && this.recording.physics && this.course.route()) {
      this.course.motion = new MotionEngine(this.course.route()!, this.recording.physics);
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
    this.motionLocked.set(false);
    this.control.enabled.set(false);
    this.stopRecoveryMonitor();
    this.rampMonitor.reset();
    this.cadenceProtection.reset();
    this.cadenceProtectionState.set('normal');
    this.cadenceProtectionMessage.set('');
    this.previousTargetBeforeInterrupt.set(null);
    this.controlledSec = 0;
    this.timeUnconfirmedSec = 0;
    this.timeByModeSec = { erg: 0, resistance: 0, gradient: 0 };
    this.lastControlReport.set(null);
    this.control.diagnostics.resetSession();
    this.applyTrainerPreferences();
    if (this.recording && !this.result()?.complete && this.store.checkpoint()?.activity.id === this.recording.id) {
      void this.store.clearCheckpoint();
    }
    this.recording = undefined;
    this.ftpSnapshot.set(undefined);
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
    this.power = new RidePower();
    this.wheelSeconds.clear();
    this.rideMeters.set(null);
    this.averagePower.set(null);
    this.workKj.set(null);
    this.powerWindow = [];
    this.blockStats = [];
    this.displayWatts.set(null);
    this.blockStatuses.set([]);
    this.powerTrace.set([]);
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
    const c = this.course;
    const prior = activity.events.at(-1);

    this.origin = performance.now() - Math.max(prior?.offset ?? 0, Date.now() - activity.start);
    if (c.open()) {
      for (const row of activity.rows) c.rows.push({ ...row });
      c.meters.set(activity.routeMeters ?? activity.rows.at(-1)?.meters ?? 0);
      c.climbedM.set(activity.rows.at(-1)?.ascentM ?? activity.elevationGainM ?? 0);
      c.descendedM.set(activity.rows.at(-1)?.descentM ?? 0);
      this.rideMeters.set(c.meters());
      if (c.routing()) {
        c.route.set(activity.routeProfile ?? null);
        c.originalProfile = activity.originalProfile;
        c.elevationSource = activity.elevationSource ?? 'original';
        c.loopMode.set(activity.loopMode ?? 'manual');
        c.targetLoops.set(activity.targetLoops ?? 2);
        c.configureSlope(activity.trainerDifficultyPct ?? 50);
        c.lap.set((activity.laps ?? 0) + 1);
        for (let i = 1; i < activity.rows.length; i++) {
          if (activity.rows[i].block !== activity.rows[i-1].block) c.boundaries.push(i);
        }
        c.powerBased.set(activity.routeMotion === 'power');
        this.motionLocked.set(true);
        if (activity.physics && activity.routeProfile && c.powerBased()) {
          this.riderKg = activity.physics.riderKg;
          this.bikeKg = activity.physics.bikeKg;
          this.dragArea = activity.physics.dragArea;
          c.motion = new MotionEngine(activity.routeProfile, activity.physics);
          c.motion.restore((prior?.active ?? elapsedSeconds) * 1000, c.meters());
        }
      }
    }
    this.ftpSnapshot.set(activity.ftpW);
    this.workoutTitle.set(activity.title || 'Recovered ride');
    this.recording = {
      ...activity,
      complete: undefined,
      rows: activity.rows.slice(),
      packets: activity.packets.slice(),
      events: activity.events.map(e => e === prior && !e.running && !e.reason
        ? { ...e, reason: 'application-suspended' as const } : e)
    };
    for (const [i, row] of activity.rows.entries()) if (row.watts !== undefined) this.power.add(i * 1000, row.watts);
    this.averagePower.set(this.power.average);
    this.workKj.set(this.power.workKj);
    if (!c.open()) for (const row of activity.rows) {
      if (row.speed !== undefined) this.rideMeters.update(m => (m ?? 0) + row.speed!);
    }
    this.lastCheckpointedSeq = activity.packets.length;
    const total = this.course.open() ? Infinity : this.plan().duration;
    const resumeAt = Math.max(0, Math.min(prior?.active ?? elapsedSeconds, total));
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
        return await this.persistFinished(res);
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
    return await this.persistFinished(finalized);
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
    this.course.gradientController.notifyLoopBoundary();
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
    this.control.setFailureHandler(reason => {
      const target = this.control.targetState();
      if (target && target.mode === 'erg') {
        this.previousTargetBeforeInterrupt.set(target.sent);
      }
      if (this.running()) {
        this.pausedReason.set(reason || 'Trainer control lost. Your workout has been paused.');
        this.tick(true);
      } else if (this.started()) {
        this.pausedReason.set(reason || 'Trainer control lost. Your workout has been paused.');
      }
    });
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
    this.stopRecoveryMonitor();
    this.stop();
    this.subscription.unsubscribe();
  }

  private tick(pause = false) {
    const now = performance.now();
    const dt = Math.max(0, (now - this.lastTickMs) / 1000);
    this.lastTickMs = now;
    // Bug 2.1 fix: check control failure/interruption INDEPENDENTLY of control.active().
    if (this.control.controlInterrupted() || this.control.failure()) {
      pause = true;
      this.pausedReason.set(this.control.failure() || 'Trainer control lost. Your workout has been paused.');
    } else if (this.control.active() && !this.canControl()) {
      pause = true;
      this.pausedReason.set('Control unavailable. Check your trainer before resuming.');
    }
    const suspended = dt > 10 && !this.autoPaused();
    if (suspended) {
      pause = true;
      this.pausedReason.set('Recording stalled. Check the sensors before resuming.');
    }
    const gap = this.course.powerBased() ? this.course.motion?.gap((this.elapsed() + dt) * 1000) : undefined;
    if ((gap !== undefined && gap >= 10000) || (!this.ready() && gap === undefined)) {
      this.pausedReason.set('Required signal lost. Wake or reconnect the sensor, then resume.');
      pause = true;
    }

    // Real-ride cadence protection runs BEFORE ordinary auto-pause (BUG-04 & BUG-05 fix).
    const isReal = !this.simulated();
    let protectionTargetW: number | null = null;
    let protectionTriggeredPause = false;
    if (!pause && isReal && this.control.active() && !this.course.open() && this.ergMode()) {
      this.cadenceProtection.configure({ enabled: this.trainerPrefs.value().lowCadenceProtection });
      const protection = this.cadenceProtection.update({
        cadenceRpm: this.devices.live().cadence,
        targetWatts: this.current().target,
        dtSeconds: dt
      });
      this.cadenceProtectionState.set(protection.state);
      this.cadenceProtectionMessage.set(protection.message);
      protectionTargetW = protection.effectiveTargetW;
      if (protection.shouldPause) {
        this.previousTargetBeforeInterrupt.set(this.current().target);
        this.pausedReason.set(protection.message || 'Pedalling stopped · Trainer load reduction requested');
        void this.control.emergencyRelease();
        this.startRecoveryMonitor();
        pause = true;
        protectionTriggeredPause = true;
      }
    }

    const progress = this.clock.tick(suspended ? now - (dt - 10) * 1000 : now, pause);

    // Block ordinary auto-resume when a protective pause requires explicit rider confirmation.
    const needsProtectionConfirm =
      this.cadenceProtectionState() === 'sustained-low-cadence' ||
      this.cadenceProtectionState() === 'pedalling-stopped' ||
      this.cadenceProtectionState() === 'recovering';

    // Real-ride auto-pause (3 s stop) and smart auto-resume grace (2 s pedalling).
    if (!pause && !protectionTriggeredPause && isReal && (this.autoPaused() || this.settings.value().autoPause) && (this.course.open() || !this.workout().ftpTest)) {
      const live = this.devices.live();
      const routing = this.course.routing();
      const stopped = routing
        ? routeStopped(this.autoPaused() ? (this.course.powerBased() ? 0 : live.speed) : this.course.displaySpeed(live.speed), live.cadence, live.watts)
        : isPedallingStopped(live.cadence, live.speed, live.watts);
      if (stopped) {
        this.idleSeconds += dt;
        this.resumeSeconds = 0;
        if (!this.autoPaused() && this.idleSeconds >= (routing ? 10 : 3) && !progress.finished) {
          const frozen = this.clock.tick(now, true);
          if (this.course.powerBased()) this.course.advancePower(Math.floor(frozen.elapsed * 1000), undefined, true);
          this.recording!.events.push({offset: Math.floor(now - this.origin), active: frozen.elapsed, running: false, reason: 'stationary'});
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
        if (this.autoPaused() && !needsProtectionConfirm && (!routing || (live.watts ?? 0) >= 5 || (live.cadence ?? 0) >= 5)) {
          this.resumeSeconds += dt;
          if (this.resumeSeconds >= 2) {
            this.recording!.events.push({offset: Math.floor(now - this.origin), active: this.elapsed(), running: true});
            this.course.resetMotion();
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
      if (c.powerBased()) c.advancePower(Math.floor(tick.elapsed * 1000), undefined, pause);
      if (this.simulated()) c.advance((tick.elapsed - before) * c.simSpeed());
      if (c.lapEnd() && !pause) { tick = this.clock.tick(now,true); pause = true; }
      while (!c.powerBased() && c.rows.length < Math.floor(tick.elapsed)) {
        const meters = this.simulated() ? Math.min(c.meters(),previous + (c.rows.length + 1 - before)*c.simSpeed()) : c.meters();
        const hasSpeed = this.simulated() || (c.powerBased()
          ? c.routeSpeed() !== undefined
          : this.devices.live().speed !== undefined);
        const pos = c.routing() && hasSpeed ? c.positionAtMeters(meters) : {};
        c.rows.push({offset:0, block:c.lap()-1, target:c.routing() ? 0 : this.freeTargetWatts(),
          meters:hasSpeed ? meters : undefined,
          virtualSpeedMs: c.routing() && hasSpeed ? c.routeSpeed() : undefined,
          ascentM: pos.elevation === undefined ? undefined : c.climbedM(),
          descentM: pos.elevation === undefined ? undefined : c.descendedM(),
          telemetryGapMs: gap, motionEstimated: gap !== undefined && gap >= 2000,
          grade:c.grade() ?? undefined, level:c.routing() ? undefined : c.level(),
          ...pos,
          ...(this.simulated() ? {watts:c.simWatts(),cadence:this.freeTargetCadence(),speed:c.simSpeed()} : {})});
      }
    }
    const currentRow = c.rows.length > Math.floor(before) ? c.rows.at(-1) : undefined;
    if (currentRow && c.routing() && this.control.active()) {
      const grade = this.control.diagnostics.latestGrade();
      if (grade) {
        const divisor = grade.protocol === 'ftms' ? 100 : 1;
        currentRow.requestedGradePct = grade.requested / divisor;
        currentRow.controlStatus = grade.status;
        currentRow.transmittedGradePct = ['accepted', 'unconfirmed', 'rejected', 'unsupported'].includes(grade.status)
          ? grade.sent / divisor : undefined;
        currentRow.confirmedGradePct = grade.status === 'accepted' && grade.acknowledged !== undefined
          ? grade.acknowledged / divisor : undefined;
      }
    }
    this.elapsed.set(tick.elapsed);

    // Track 1s/3s/10s smoothed display watts (raw FIT/TCX data remains unsmoothed!).
    const liveCur = this.current();
    const sec = Math.floor(tick.elapsed);
    if (sec !== this.lastScoreSecond && !pause) {
      for (const [second, speed] of this.wheelSeconds) {
        if (second >= sec) continue;
        this.rideMeters.update(m => (m ?? 0) + speed);
        this.wheelSeconds.delete(second);
      }
      this.lastScoreSecond = sec;
      const trace = this.power.recent(sec);
      this.powerTrace.set(trace);
      this.powerWindow = trace.slice(-10);
      this.displayWatts.set(rollingAverage(this.powerWindow, this.settings.value().powerSmoothing));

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

      // Track trainer control timing and diagnostics time
      this.control.diagnostics.setRideTime(sec);
      if (this.control.active()) {
        this.controlledSec++;
        const mode = c.routing() ? 'gradient' : (c.open() || !this.ergMode() ? 'resistance' : 'erg');
        this.timeByModeSec[mode]++;
        const ack = this.control.lastAckStatus();
        if (ack === 'unconfirmed' || ack === 'sent' || ack === 'awaiting-confirmation') {
          this.timeUnconfirmedSec++;
        }
      }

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
        if (c.routing()) {
          const live = this.devices.live();
          this.control.diagnostics.setTerrain(c.grade(), live.cadence, live.speed, live.watts);
          const g = c.stabilizedGrade(Math.max(0.2, dt), this.control.protocol() === 'fec-ble');
          this.control.set('grade', Math.round(g.trainerGradePct * 100));
        } else if (c.open() || (!this.ergMode() && this.control.capabilities().resistance)) {
          const limits = this.control.capabilities().resistance!;
          this.control.set('resistance', limits.min + c.level() / 100 * (limits.max - limits.min));
        } else {
          this.control.set('power', protectionTargetW ?? this.current().target, this.effectiveErgCapW());
        }
      }
      return;
    }
    this.stop();
    const snapshot = this.snapshot(tick.elapsed, tick.finished || rampTriggered);
    const stop = snapshot.events.at(-1);
    if (stop && !stop.running && !stop.reason && !tick.finished && !rampTriggered) {
      stop.reason = suspended ? 'application-suspended' : this.course.lapEnd() ? 'lap-boundary' : !this.ready() || (gap ?? 0) >= 10000
        ? 'sensor-loss' : this.pausedReason() ? 'safety' : 'manual';
    }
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
      const hasSpeed = this.simulated() || rec.packets.some(p =>
        c.powerBased() ? p.values.watts !== undefined : p.values.speed !== undefined);
      if (last && hasSpeed) {
        last.meters = c.meters();
        if (c.routing()) {
          Object.assign(last, c.positionAtMeters(c.meters()));
          if (last.elevation !== undefined) {
            last.ascentM = c.climbedM();
            last.descentM = c.descendedM();
          }
        }
      }
      rec.complete = false;
      if (c.routing()) rec.routeMotion = c.powerBased() ? 'power' : 'wheel';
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

  private async persistFinished(activity: Activity): Promise<Activity> {
    this.stopRecoveryMonitor();
    const report = buildTrainerReport({
      rows: activity.rows,
      commands: this.control.diagnostics.commands(),
      controlInterruptions: this.control.diagnostics.interruptions(),
      reconnections: this.control.diagnostics.reconnections(),
      controlledSeconds: this.controlledSec,
      timeUnconfirmedSec: this.timeUnconfirmedSec,
      timeByModeSec: this.timeByModeSec,
      freeRide: activity.style === 'Free' || activity.style === 'Route'
    });
    const persisted: Activity = {
      ...activity,
      trainerReport: report,
      trainerDiagnostics: this.control.diagnostics.snapshot()
    };
    this.lastControlReport.set(report);
    this.result.set(persisted);
    this.completedActivity.set(persisted);
    this.control.diagnostics.recordEvent('ride-complete');
    if (await this.store.finalizeRide(persisted) && persisted.mode !== 'Simulator' && this.settings.value().autoUploadIntervals) {
      await this.store.enqueueUpload(persisted.id);
    }
    return persisted;
  }

  private stop() {
    this.control.stop();
    clearInterval(this.timer);
    void this.wake?.release();
    this.wake = undefined;
    this.active.set(false);
  }
}
