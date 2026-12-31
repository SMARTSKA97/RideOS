import { WorkoutPreview } from '../workouts/workout-preview';
import { SpindownReminder } from '../devices/trainer-settings/spindown-reminder';
import { ChangeDetectionStrategy, Component, computed, ElementRef, inject, signal, viewChild } from '@angular/core';
import { Settings } from '../../core/settings';
import { RideStore } from '../../core/store';
import { Navigation } from '../../core/navigation';
import { RideSession } from '../workouts/ride/ride-session';
import { ftpTestSpecs } from '@workout/ftp';
import { withFtpPresets, type WorkoutPreset } from '@workout/library';
import { workoutMetrics } from '@workout/metrics';
import { weeklyGoalProgress } from '@workout/motivation';
import { recommendNextWorkout } from '@workout/planner';
import { schedule, type Workout } from '@workout/ride';
import { analyse, type Activity } from '@workout/activity';

@Component({
  selector: 'ride-home',
  imports: [SpindownReminder, WorkoutPreview],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './home.html'
})
export class HomePage {
  private readonly settings = inject(Settings);
  readonly store = inject(RideStore);
  readonly nav = inject(Navigation);
  readonly session = inject(RideSession);

  readonly freeDialog = viewChild<ElementRef<HTMLDialogElement>>('freeModal');
  readonly freeWatts = signal(Math.round(this.settings.value().ftp * 0.65));
  readonly freeCadence = signal(85);

  readonly greeting = computed(() => {
    const h = new Date().getHours();
    return h < 12 ? 'Good Morning' : h < 17 ? 'Good Afternoon' : 'Good Evening';
  });
  readonly username = computed(() => this.settings.value().username);
  readonly ftp = computed(() => this.settings.value().ftp);
  readonly todayWorkouts = this.store.todayWorkouts;
  readonly recentRides = computed(() => this.store.history().slice(0, 3));
  readonly goal = computed(() => weeklyGoalProgress(
    this.store.history().map(r => ({
      start: r.start,
      seconds: r.rows.length,
      workKj: (analyse(r.rows).work ?? 0),
      simulated: r.mode === 'Simulator'
    })),
    this.settings.value().weeklyGoalMinutes
  ));

  readonly adaptivePick = computed(() => {
    const rec = recommendNextWorkout(
      this.store.history().map(r => {
        const s = analyse(r.rows);
        const planned = r.blocks.reduce((sum, b) => sum + b.seconds, 0);
        return {
          startMs: r.start,
          durationSeconds: r.rows.length,
          scorePct: s.score,
          coveragePct: s.coverage,
          completionPct: planned ? Math.min(100, Math.round((r.rows.length * 100) / planned)) : 100,
          simulated: r.mode === 'Simulator'
        };
      })
    );
    const preset = withFtpPresets(ftpTestSpecs).find(p => p.id === rec.presetId);
    if (!preset) return null;
    const workout = preset.build(this.ftp());
    return {rec, workout, duration: schedule(workout).duration};
  });

  readonly suggestions = computed(() => {
    const ftp = this.ftp();
    const all = withFtpPresets(ftpTestSpecs);
    const picks = ['ftp-ramp', 'ss-3x10', 'endurance-45', 'vo2-4x4']
      .map(id => all.find(p => p.id === id))
      .filter((p): p is WorkoutPreset => !!p);
    return picks.filter(preset => preset.id !== this.adaptivePick()?.rec.presetId).slice(0,3).map(preset => {
      const workout = preset.build(ftp);
      const plan = schedule(workout);
      const metrics = workoutMetrics(plan.blocks, ftp);
      return { preset, workout, metrics };
    });
  });

  startWorkout(workout: Workout, title: string) {
    this.session.course.style.set('Workout');
    this.session.configure(workout, title);
    this.nav.go('ride');
    void this.session.toggle();
  }

  openFreeRideModal() {
    this.freeWatts.set(Math.round(this.ftp() * 0.65));
    this.freeCadence.set(85);
    this.freeDialog()?.nativeElement.showModal();
  }

  startFreeRide() {
    this.session.reset();
    this.session.course.style.set('Free');
    this.session.freeTargetWatts.set(this.freeWatts());
    this.session.freeTargetCadence.set(this.freeCadence());
    this.session.workoutTitle.set('Free ride');
    this.freeDialog()?.nativeElement.close();
    this.nav.go('ride');
    void this.session.toggle();
  }

  resumeCheckpoint() {
    const cp = this.store.checkpoint();
    if (!cp || !cp.activity.rows.length) return;
    this.session.resumeFromCheckpoint(cp.activity, cp.elapsedSeconds);
    this.nav.go('ride');
  }

  async recoverCheckpoint() {
    const cp = this.store.checkpoint();
    if (!cp) return;
    const recovered = { ...cp.activity, complete: true };
    if (await this.store.finalizeRide(recovered)) this.nav.openRideDetail(recovered);
  }

  async discardCheckpoint() {
    await this.store.clearCheckpoint();
  }

  rideSummary(ride: Activity) {
    const s = analyse(ride.rows);
    return {
      watts: s.watts,
      seconds: ride.rows.length,
      date: new Date(ride.start).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    };
  }

  formatDuration(sec: number) {
    if (sec < 60) return sec + " s";
    const m = Math.round(sec / 60);
    return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m} min`;
  }
}
