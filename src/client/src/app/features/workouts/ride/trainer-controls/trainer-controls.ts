import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RideSession } from '../ride-session';
import { Navigation } from '../../../../core/navigation';
import { commandStatusLabel } from '@workout/trainer/command-status';

@Component({
  selector: 'ride-trainer-controls',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './trainer-controls.html'
})
export class TrainerControls {
  readonly session = inject(RideSession);
  readonly nav = inject(Navigation);
  readonly control = this.session.control;
  readonly devices = this.session.devices;
  readonly course = this.session.course;
  readonly sheetOpen = signal(false);

  readonly modeLabel = computed(() => {
    if (this.course.routing()) return 'Simulation';
    if (this.course.open() || !this.session.ergMode()) return 'Resistance';
    return 'ERG';
  });

  readonly statusText = computed(() => {
    if (this.control.releaseStatus()) return this.control.releaseStatus();
    const ack = this.control.lastAckStatus();
    const target = this.control.applied();
    if (this.course.routing() && this.control.protocol() === 'fec-ble') {
      const goal = this.course.appliedGrade().toFixed(1) + '%';
      const sent = target ? ' · Sent ' + target : '';
      const status = ack === 'accepted' ? ' · Accepted' : ack === 'unconfirmed' ? ' · Unconfirmed' :
        ack === 'awaiting-confirmation' ? ' · Waiting' : '';
      return 'Target ' + goal + sent + status;
    }
    if (ack) return target ? `${target} · ${commandStatusLabel(ack)}` : commandStatusLabel(ack);
    return target || 'Starting';
  });

  readonly cadenceAlert = computed(() => {
    const state = this.session.cadenceProtectionState();
    if (state === 'sustained-low-cadence' || state === 'pedalling-stopped' || state === 'recovering') {
      return this.session.cadenceProtectionMessage() || 'Trainer load reduction requested. Resume when ready.';
    }
    return '';
  });

  selectMode(mode: 'erg' | 'resistance' | 'guidance') {
    this.session.setControlMode(mode);
    this.sheetOpen.set(false);
  }

  async onRelease() {
    this.sheetOpen.set(false);
    await this.session.releaseTrainer();
  }

  resumeGradually() {
    this.control.acknowledgeFailure();
    this.control.dismissReconnectNotice();
    this.control.enabled.set(true);
    void this.session.toggle();
  }

  goDevices() {
    this.nav.go('connect');
  }

  async finishRide() {
    const saved = await this.session.finishEarly();
    if (saved) this.nav.openRideDetail(saved);
    else this.nav.go('home');
  }
}
