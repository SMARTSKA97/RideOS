import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Devices } from './devices';
import { Navigation } from '../../core/navigation';
import { RideSession } from '../workouts/ride/ride-session';
import { metricState, type Metric, type Mode, type Sensor } from '@workout/sensors';
import type { GattCharacteristicProperties } from '@workout/ble-protocols';
import { TrainerSettings } from './trainer-settings/trainer-settings';

type CardRole = 'trainer' | Metric;

interface SensorCardInfo {
  role: CardRole;
  title: string;
  scanKind: Sensor;
  connected: boolean;
  deviceName: string;
  valueText: string;
  battery?: number;
  badge?: string;
  stateText?: string;
}

@Component({
  selector: 'ride-connect-page',
  imports: [TrainerSettings],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './connect-page.html'
})
export class ConnectPage {
  readonly d = inject(Devices);
  readonly nav = inject(Navigation);
  readonly session = inject(RideSession);

  readonly activeSheet = signal<CardRole | null>(null);
  readonly exportStatus = signal('');

  readonly modeOptions = computed<{ id: Mode; label: string }[]>(() => [
    { id: 'Smart', label: 'Smart' },
    { id: 'Classic', label: 'Classic' }
  ]);

  readonly sensorCards = computed<SensorCardInfo[]>(() => {
    const mode = this.d.mode();
    const live = this.d.live();
    const sel = this.d.selected();
    const sources = this.d.sources();
    const trainer = sources.find(s => s.kind === 'trainer');

    const metricCard = (role: Metric, title: string, scanKind: Sensor, unit: string, fmt: (n: number) => string): SensorCardInfo => {
      const id = sel[role];
      const src = this.d.available().find(s => s.id === id);
      const state = metricState(role, id, src, this.d.now());
      const val = live[role];
      return {
        role,
        title,
        scanKind,
        connected: !!src,
        stateText: state,
        deviceName: src?.name ?? '',
        valueText: val === undefined ? '—' : `${fmt(val)} ${unit}`,
        battery: src?.battery,
        badge: src?.badge
      };
    };

    const cards: SensorCardInfo[] = [];
    if (mode === 'Smart') {
      const tVal = trainer ? this.sheetMetric(trainer.id, 'watts') : '—';
      cards.push({
        role: 'trainer',
        title: 'Smart Trainer',
        scanKind: 'trainer',
        connected: !!trainer,
        deviceName: trainer?.name ?? '',
        valueText: trainer ? tVal : '—',
        battery: trainer?.battery,
        badge: trainer?.badge,
        stateText: trainer ? this.d.trainerStateLabel() : undefined
      });
    }
    cards.push(
      metricCard('watts', 'Power', 'power', 'W', n => String(Math.round(n))),
      metricCard('cadence', 'Cadence', 'rotation', 'rpm', n => String(Math.round(n))),
      metricCard('speed', 'Speed', 'rotation', 'km/h', n => (n * 3.6).toFixed(1)),
      metricCard('hr', 'Heart Rate', 'heart', 'bpm', n => String(Math.round(n)))
    );
    return cards;
  });

  readonly activeCardInfo = computed(() => {
    const role = this.activeSheet();
    if (!role) return null;
    return this.sensorCards().find(c => c.role === role) ?? null;
  });

  readonly connectedForSheet = computed(() => {
    const info = this.activeCardInfo();
    if (!info) return [];
    if (info.role === 'trainer') return this.d.sources().filter(s => s.kind === 'trainer');
    const role = info.role as Metric;
    return this.d.available().filter(s => s.values[role] !== undefined || s.kind === info.scanKind);
  });

  selectMode(mode: Mode) {
    if (this.d.mode() === mode) return;
    if (this.session.started()) this.session.reset();
    void this.d.stopScan();
    this.activeSheet.set(null);
    this.d.choose(mode);
  }

  openSensorSheet(card: SensorCardInfo) {
    this.activeSheet.set(card.role);
    void this.d.pair(card.scanKind);
  }

  closeSheet() {
    this.activeSheet.set(null);
    void this.d.stopScan();
  }

  selectOverride(sourceId: string) {
    const info = this.activeCardInfo();
    if (!info || info.role === 'trainer') return;
    this.d.select(info.role as Metric, sourceId);
  }

  isSelectedSource(sourceId: string): boolean {
    const info = this.activeCardInfo();
    if (!info) return false;
    if (info.role === 'trainer') return true;
    return this.d.selected()[info.role as Metric] === sourceId;
  }

  sheetLiveValue(sourceId: string): string {
    const info = this.activeCardInfo();
    if (!info) return '—';
    return this.sheetMetric(sourceId, info.role === 'trainer' ? 'watts' : info.role);
  }

  private sheetMetric(sourceId: string, role: Metric): string {
    const src = this.d.sources().find(s => s.id === sourceId);
    const state = metricState(role, sourceId, src, this.d.now());
    if (state !== 'Receiving data') return state;
    const val = src!.values[role]!;
    if (role === 'speed') return `${(val * 3.6).toFixed(1)} km/h`;
    const unit = role === 'watts' ? 'W' : role === 'cadence' ? 'rpm' : 'bpm';
    return `${Math.round(val)} ${unit}`;
  }

  formatProps(props: GattCharacteristicProperties): string {
    const flags: string[] = [];
    if (props.read) flags.push('READ');
    if (props.write) flags.push('WRITE');
    if (props.writeWithoutResponse) flags.push('WRITE_NO_RESP');
    if (props.notify) flags.push('NOTIFY');
    if (props.indicate) flags.push('INDICATE');
    return flags.length ? flags.join(', ') : 'NONE';
  }

  formatLastPacket(at: number | null): string {
    if (at === null) return 'No packets received yet';
    const ageSec = Math.max(0, (performance.now() - at) / 1000);
    return `${ageSec.toFixed(1)} s ago`;
  }

  exportDiagnostics() {
    try {
      const json = this.d.exportDiagnosticsJson();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `rideos-ble-diagnostics-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      this.exportStatus.set('Diagnostics exported locally');
    } catch {
      this.exportStatus.set('Could not export diagnostics');
    }
  }

  signalLevel(rssi?: number): number {
    if (rssi === undefined) return 3;
    if (rssi >= -60) return 4;
    if (rssi >= -72) return 3;
    if (rssi >= -85) return 2;
    return 1;
  }

  continueHome() {
    void this.d.stopScan();
    this.activeSheet.set(null);
    this.nav.go('home');
  }
}
