import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RideStore, addDays, localDateKey } from '../../core/store';
import { Navigation } from '../../core/navigation';
import { RideSession } from '../workouts/ride/ride-session';
import { Review } from '../review/review';
import { activityFtp } from '@workout/ftp-history';
import { activityRows } from '@workout/export-normalizer';
import { analyse, type Activity } from '@workout/activity';
import { personalRecords, trainingSummary } from '@workout/analysis';
import { computeFitness } from '@workout/fitness';
import { normalizedPower } from '@workout/metrics';
import { computeBadges } from '@workout/motivation';
import { Settings } from '../../core/settings';
import { defaults } from '@workout/ride';

@Component({
  selector: 'ride-history-page',
  imports: [Review],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './history-page.html'
})
export class HistoryPage {
  readonly store = inject(RideStore);
  readonly settings = inject(Settings);
  readonly nav = inject(Navigation);
  readonly session = inject(RideSession);

  readonly scheduleDate = signal(addDays(localDateKey(), 1));
  readonly message = signal('');

  readonly detailRide = computed(() => this.nav.page() === 'ride-detail' ? this.nav.selectedRide() : null);
  readonly rangeDays = signal<7 | 30>(7);
  readonly summaryStats = computed(() => trainingSummary(this.store.history(), this.rangeDays()));
  readonly prs = computed(() => personalRecords(
    this.store.history().map(r => ({ simulated: r.mode === 'Simulator', rows: r.rows }))
  ));
  readonly badges = computed(() => computeBadges(
    this.store.history().map(r => ({
      start: r.start,
      seconds: r.rows.length,
      workKj: analyse(r.rows).work ?? 0,
      simulated: r.mode === 'Simulator'
    })),
    this.store.streak()
  ));

  readonly fitness = computed(() => {
    const prefs = this.settings.value();
    const loads = this.store.history()
      .filter(r => r.mode !== 'Simulator' && r.rows.length > 0)
      .map(r => {
        const ftp = activityFtp(r, prefs.ftpHistory, prefs.ftp);
        const seconds = r.rows.filter(row => row.watts !== undefined).length;
        const np = normalizedPower(r.rows.map(row => row.watts)) ?? 0;
        const intensity = np / ftp;
        const tss = Math.round((seconds * np * intensity) / (ftp * 3600) * 100);
        return { date: localDateKey(r.start), tss };
      });
    return computeFitness(loads, 42);
  });

  readonly fitnessChart = computed(() => {
    const s = this.fitness().series;
    if (s.length < 2) return null;
    const maxV = Math.max(10, ...s.map(p => Math.max(p.ctl, p.atl, Math.abs(p.tsb))));
    const x = (i: number) => ((i * 300) / Math.max(1, s.length - 1)).toFixed(1);
    const y = (v: number) => (54 - (v / maxV) * 46).toFixed(1);
    return {
      ctl: s.map((p, i) => `${x(i)},${y(p.ctl)}`).join(' '),
      atl: s.map((p, i) => `${x(i)},${y(p.atl)}`).join(' ')
    };
  });
  readonly heatmap = computed(() => {
    const counts = new Map<string, number>();
    for (const r of this.store.history()) {
      const k = localDateKey(r.start);
      counts.set(k, (counts.get(k) ?? 0) + r.rows.length);
    }
    const today = localDateKey();
    return Array.from({ length: 28 }, (_, i) => {
      const k = addDays(today, i - 27);
      const sec = counts.get(k) ?? 0;
      const lvl = sec === 0 ? 0 : sec < 1800 ? 1 : sec < 3600 ? 2 : 3;
      return { key: k, lvl };
    });
  });

  summary(ride: Activity) {
    const s = analyse(activityRows(ride));
    return {
      ...s, distance: ride.routeMeters ?? s.distance,
      seconds: ride.rows.length,
      date: new Date(ride.start).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
    };
  }

  startAgain(ride: Activity) {
    if (ride.style === 'Route') return;
    if (ride.style === 'Free') {
      this.session.freeTargetWatts.set(ride.rows[0]?.target || 150);
      this.session.freeTargetCadence.set(85);
    }
    this.session.course.style.set(ride.style ?? 'Workout');
    this.session.configure({ ...defaults, imported: ride.style === 'Free' ? undefined : [...ride.blocks], ftpTest: ride.style === 'Free' ? undefined : ride.ftpTest }, ride.title || 'Replay workout');
    this.nav.go('ride');
    void this.session.toggle();
  }

  async scheduleAgain(ride: Activity) {
    if (!this.scheduleDate()) return;
    await this.store.scheduleWorkout({
      date: this.scheduleDate(),
      title: ride.title || 'Replay workout',
      workout: { ...defaults, imported: [...ride.blocks], ftpTest: ride.ftpTest },
      category: 'History'
    });
    this.message.set(`Scheduled for ${this.scheduleDate()}.`);
  }

  async deleteRide(ride: Activity) {
    if (!window.confirm('Delete this ride from local history?')) return;
    await this.store.deleteRide(ride.id);
    this.nav.go('history');
  }

  formatDuration(sec: number) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }
}
