import { SpindownReminder } from './spindown-reminder';
import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { TrainerPreferences } from '../../../core/trainer-preferences';
import { Devices } from '../devices';
import {
  matchTrainerProfile,
  type CapabilityConfidence,
  type PersistedTrainerPreferences
} from '@workout/trainer/trainer-profile';

@Component({
  selector: 'ride-trainer-settings',
  imports: [SpindownReminder],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './trainer-settings.html'
})
export class TrainerSettings {
  readonly prefs = inject(TrainerPreferences);
  readonly devices = inject(Devices);
  readonly hills: (25 | 50 | 75 | 100)[] = [25, 50, 75, 100];

  readonly profile = computed(() => {
    const trainer = this.devices.sources().find(s => s.kind === 'trainer');
    const name = trainer?.name || this.prefs.value().trainerName;
    const proto = trainer?.protocol || 'fec-ble';
    if (!name && !trainer) return null;
    return matchTrainerProfile(name, proto);
  });

  readonly capabilityRows = computed(() => {
    const prof = this.profile();
    if (!prof) return [];
    const c = prof.capabilities;
    return [
      { label: 'Power', status: c.powerMeasurement },
      { label: 'Cadence', status: c.cadenceMeasurement },
      { label: 'Speed', status: c.speedMeasurement },
      { label: 'HR relay', status: c.heartRateRelay },
      { label: 'ERG control', status: c.ergPowerControl },
      { label: 'Resistance', status: c.manualResistance },
      { label: 'Gradient', status: c.gradientSimulation },
      { label: 'Cmd ack', status: c.commandAcknowledgement }
    ];
  });

  confidenceClass(status: CapabilityConfidence): string {
    if (status === 'confirmed') return 'text-emerald-300';
    if (status === 'available' || status === 'detected') return 'text-sky-300';
    if (status === 'unsupported' || status === 'unavailable') return 'text-muted';
    return 'text-amber-300';
  }

  setMode(mode: PersistedTrainerPreferences['preferredMode']) {
    this.prefs.update({ preferredMode: mode });
  }

  setTransition(speed: PersistedTrainerPreferences['powerTransitionSpeed']) {
    this.prefs.update({ powerTransitionSpeed: speed });
    this.devices.control.applyPreferences();
  }

  setMaxErg(val: number) {
    if (!Number.isFinite(val)) return;
    this.prefs.update({ maxErgPowerW: val });
    this.devices.control.applyPreferences();
  }

  setStartRes(val: number) {
    if (!Number.isFinite(val)) return;
    this.prefs.update({ startingResistancePct: val });
  }

  setStrictAck(strict: boolean) {
    this.prefs.update({ controlConfirmation: strict ? 'strict' : 'allow-unconfirmed' });
    this.devices.control.applyPreferences();
  }
}
