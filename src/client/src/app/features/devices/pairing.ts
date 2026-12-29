import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { Devices, metrics } from './devices';

@Component({
  selector: 'ride-pairing',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './pairing.html'
})
export class Pairing {
  readonly locked = input.required<boolean>();
  readonly d = inject(Devices);
  readonly metrics = metrics;
  readonly labels = { watts: 'Power', cadence: 'Cadence', speed: 'Speed', hr: 'Heart rate' };
  readonly units = { watts: 'W', cadence: 'rpm', speed: 'km/h', hr: 'bpm' };
  readonly modes = ['Smart', 'Classic'] as const;

  unavailable(metric: typeof metrics[number]) {
    const id = this.d.selected()[metric];
    return id && !this.d.available().some(s => s.id === id && s.values[metric] !== undefined);
  }

  display(metric: typeof metrics[number]) {
    const n = this.d.live()[metric];
    return n === undefined ? '—' : (metric === 'speed' ? (n * 3.6).toFixed(1) : Math.round(n)) + ' ' + this.units[metric];
  }
}
