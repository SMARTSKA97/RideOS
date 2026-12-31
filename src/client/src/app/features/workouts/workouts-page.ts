import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { WorkoutPreview } from './workout-preview';
import { Settings } from '../../core/settings';
import { localDateKey, RideStore, type ScheduledWorkout } from '../../core/store';
import { Navigation } from '../../core/navigation';
import { RideSession } from './ride/ride-session';
import { ftpTestSpecs } from '@workout/ftp';
import { withFtpPresets, workoutCategories, type WorkoutCategoryId } from '@workout/library';
import { workoutMetrics } from '@workout/metrics';
import { analyse } from '@workout/activity';
import { proposeAdaptiveSlot, recommendNextWorkout, scaleWorkoutIntensity } from '@workout/planner';
import { schedule, type Workout } from '@workout/ride';

interface SelectedDetail {
  title: string;
  category: string;
  workout: Workout;
}

@Component({
  selector: 'ride-workouts-page',
  imports: [WorkoutPreview],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './workouts-page.html'
})
export class WorkoutsPage {
  readonly settings = inject(Settings);
  readonly store = inject(RideStore);
  readonly nav = inject(Navigation);
  readonly session = inject(RideSession);

  readonly categories = workoutCategories;
  readonly activeCategory = signal<WorkoutCategoryId | 'saved' | 'all'>('all');
  readonly calendar = signal(false);
  readonly search = signal('');
  chooseCategory(id: string) {
    const category = this.categories.find(c => c.id === id);
    this.activeCategory.set(category?.id ?? (id === 'saved' ? 'saved' : 'all'));
  }
  readonly selected = signal<SelectedDetail | null>(null);
  readonly scheduleDate = signal(localDateKey());
  readonly statusMessage = signal('');
  readonly lastAddedScheduleId = signal<string | null>(null);

  readonly adaptive = computed(() => {
    const summaries = this.store.history().map(ride => {
      const stats = analyse(ride.rows);
      const coveragePct = ride.rows.length
        ? Math.round((ride.rows.filter(r => r.watts !== undefined).length / ride.rows.length) * 100)
        : 0;
      const plannedSeconds = ride.blocks.length
        ? ride.blocks.reduce((sum, b) => sum + b.seconds, 0)
        : ride.rows.length;
      const completionPct = plannedSeconds ? Math.min(100, Math.round((ride.rows.length / plannedSeconds) * 100)) : 100;
      return {
        startMs: ride.start,
        durationSeconds: ride.rows.length,
        scorePct: stats.score,
        coveragePct,
        completionPct,
        simulated: ride.mode === 'Simulator'
      };
    });
    const rec = recommendNextWorkout(summaries);
    const presets = withFtpPresets(ftpTestSpecs);
    const match = presets.find(p => p.id === rec.presetId) ?? presets.find(p => p.category === rec.category) ?? presets[0];
    const baseWorkout = match ? match.build(this.ftp()) : null;
    const workout = baseWorkout ? scaleWorkoutIntensity(baseWorkout, rec.intensityAdjustmentPct) : null;
    const nextSlot = proposeAdaptiveSlot(this.scheduleDate(), this.store.scheduledDates(), 14) ?? this.scheduleDate();
    return { ...rec, title: match?.name ?? rec.title, workout, nextSlot };
  });

  readonly monthOffset = signal(0);
  readonly weekdays = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
  readonly ftp = computed(() => this.settings.value().ftp);
  readonly todayKey = this.store.todayKey;

  readonly monthHeader = computed(() => {
    const now = new Date();
    const dt = new Date(now.getFullYear(), now.getMonth() + this.monthOffset(), 1);
    return dt.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  });

  /** Interactive Monday-first month calendar grid. */
  readonly calendarCells = computed(() => {
    const now = new Date();
    const first = new Date(now.getFullYear(), now.getMonth() + this.monthOffset(), 1);
    const year = first.getFullYear();
    const month = first.getMonth();
    const leadEmpty = (first.getDay() + 6) % 7; // Mon=0 ... Sun=6
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const done = this.store.completedDates();
    const planned = this.store.scheduledDates();
    const today = localDateKey();
    const selected = this.scheduleDate();

    const cells: ({ key: string; day: number; isToday: boolean; isSelected: boolean; completed: boolean; scheduled: boolean } | null)[] = [];
    for (let i = 0; i < leadEmpty; i++) cells.push(null);
    for (let d = 1; d <= daysInMonth; d++) {
      const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      cells.push({
        key,
        day: d,
        isToday: key === today,
        isSelected: key === selected,
        completed: done.has(key),
        scheduled: planned.has(key)
      });
    }
    return cells;
  });

  readonly selectedDayScheduled = computed(() =>
    this.store.scheduled().filter(item => item.date === this.scheduleDate())
  );

  readonly selectedDayDone = computed(() =>
    this.store.history().filter(r => localDateKey(r.start) === this.scheduleDate())
  );

  readonly categoryWorkouts = computed(() => {
    const cat = this.activeCategory();
    const ftp = this.ftp();
    const query = this.search().trim().toLowerCase();
    if (cat === 'saved') {
      return this.store.templates().filter(t => t.name.toLowerCase().includes(query)).map(t => {
        const plan = schedule(t.workout);
        const metrics = workoutMetrics(plan.blocks, ftp);
        return { id: t.name, title: t.name, category: 'Saved', workout: t.workout, metrics };
      });
    }
    return withFtpPresets(ftpTestSpecs)
      .filter(p => (cat === 'all' || p.category === cat) && p.name.toLowerCase().includes(query))
      .map(p => {
        const workout = p.build(ftp);
        const plan = schedule(workout);
        const metrics = workoutMetrics(plan.blocks, ftp);
        return { id: p.id, title: p.name, category: p.category, workout, metrics };
      });
  });

  readonly detailPlan = computed(() => {
    const s = this.selected();
    if (!s) return null;
    const plan = schedule(s.workout);
    const metrics = workoutMetrics(plan.blocks, this.ftp());
    const maxWatts = Math.max(1, ...plan.blocks.map(b => Math.max(b.target, b.endTarget ?? 0)));
    return { ...s, plan, metrics, maxWatts };
  });

  openDetail(item: SelectedDetail) {
    this.statusMessage.set('');
    this.selected.set(item);
    window.scrollTo({top: 0, behavior: 'instant'});
  }

  startSelected() {
    const d = this.detailPlan();
    if (!d) return;
    this.session.course.style.set('Workout');
    this.session.configure(d.workout, d.title);
    this.selected.set(null);
    this.nav.go('ride');
    void this.session.toggle();
  }

  startScheduled(item: ScheduledWorkout) {
    this.session.course.style.set('Workout');
    this.session.configure(item.workout, item.title);
    this.nav.go('ride');
    void this.session.toggle();
  }

  async scheduleSelected() {
    const d = this.detailPlan();
    if (!d || !this.scheduleDate()) return;
    const added = await this.store.scheduleWorkout({
      date: this.scheduleDate(),
      title: d.title,
      workout: d.workout,
      category: d.category
    });
    this.lastAddedScheduleId.set(added.id);
    this.statusMessage.set(this.scheduleDate());
  }

  async scheduleAdaptive() {
    const rec = this.adaptive();
    if (!rec.workout) return;
    const added = await this.store.scheduleWorkout({
      date: rec.nextSlot,
      title: rec.title,
      workout: rec.workout,
      category: 'Suggested'
    });
    this.lastAddedScheduleId.set(added.id);
    this.scheduleDate.set(rec.nextSlot);
    this.statusMessage.set(`Scheduled for ${rec.nextSlot}`);
  }

  startAdaptive() {
    const rec = this.adaptive();
    if (!rec.workout) return;
    this.session.course.style.set('Workout');
    this.session.configure(rec.workout, rec.title);
    this.nav.go('ride');
    void this.session.toggle();
  }

  async undoAdaptiveSchedule() {
    const id = this.lastAddedScheduleId();
    if (!id) return;
    await this.store.removeScheduled(id);
    this.lastAddedScheduleId.set(null);
    this.statusMessage.set('Undone');
  }

  formatDuration(sec: number) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s === 0 ? `${m}m` : `${m}:${String(s).padStart(2, '0')}`;
  }
}
