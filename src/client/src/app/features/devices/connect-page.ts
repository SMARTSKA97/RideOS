import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Devices } from './devices';
import { Navigation } from '../../core/navigation';
import { RideSession } from '../workouts/ride/ride-session';
import type { Metric, Mode, Sensor } from '@workout/sensors';

type CardRole = 'trainer' | Metric;

interface SensorCardInfo {
  role: CardRole;
  title: string;
  scanKind: Sensor;
  connected: boolean;
  deviceName: string;
  valueText: string;
  battery?: number;
}

@Component({
  selector: 'ride-connect-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './connect-page.html'
})
export class ConnectPage {
  readonly d = inject(Devices);
  readonly nav = inject(Navigation);
  readonly session = inject(RideSession);

  readonly activeSheet = signal<CardRole | null>(null);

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
      const src = sources.find(s => s.id === id) ?? (mode === 'Smart' && trainer ? trainer : undefined);
      const val = live[role];
      return {
        role,
        title,
        scanKind,
        connected: !!src,
        deviceName: src?.name ?? '',
        valueText: val === undefined ? '—' : `${fmt(val)} ${unit}`,
        battery: src?.battery
      };
    };

    const cards: SensorCardInfo[] = [];
    if (mode === 'Smart') {
      const tVal = live.watts !== undefined ? `${Math.round(live.watts)} W` : '—';
      cards.push({
        role: 'trainer',
        title: 'Smart Trainer',
        scanKind: 'trainer',
        connected: !!trainer,
        deviceName: trainer?.name ?? '',
        valueText: trainer ? tVal : '—',
        battery: trainer?.battery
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
    // Allow switching cleanly out of Simulator/paused rides (Item #7).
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
    const src = this.d.sources().find(s => s.id === sourceId);
    if (!src) return '—';
    if (info.role === 'trainer') {
      return src.values.watts === undefined ? '—' : `${Math.round(src.values.watts)} W`;
    }
    const val = src.values[info.role as Metric];
    if (val === undefined) return '—';
    if (info.role === 'speed') return `${(val * 3.6).toFixed(1)} km/h`;
    const unit = info.role === 'watts' ? 'W' : info.role === 'cadence' ? 'rpm' : 'bpm';
    return `${Math.round(val)} ${unit}`;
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
