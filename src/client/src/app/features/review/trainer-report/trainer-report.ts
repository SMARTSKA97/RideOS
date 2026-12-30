import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { Activity } from '@workout/activity';
import { buildTrainerReport } from '@workout/trainer/trainer-analysis';
import { deliver } from '../files';

@Component({
  selector: 'ride-trainer-report',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './trainer-report.html'
})
export class TrainerReport {
  readonly ride = input.required<Activity>();
  readonly hasPersistedReport = computed(() => !!this.ride().trainerReport);

  readonly report = computed(() => {
    const r = this.ride();
    if (r.trainerReport) return r.trainerReport;
    // Honest fallback for older rides: compute ONLY row-based sensor availability & power accuracy; never pull live session commands.
    return buildTrainerReport({
      rows: r.rows,
      commands: [],
      freeRide: r.style === 'Free' || r.style === 'Route'
    });
  });

  async exportDiagnostics() {
    const r = this.ride();
    if (!r.trainerDiagnostics) return;
    const blob = new Blob([JSON.stringify({ rideId: r.id, ...r.trainerDiagnostics }, null, 2)], { type: 'application/json' });
    await deliver(blob, `RideOS-trainer-diagnostics-${r.id.slice(0, 8)}.json`, false);
  }
}
