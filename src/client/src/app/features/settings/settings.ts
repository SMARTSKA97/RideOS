import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { cogganZones } from '@workout/ftp';
import { TrainerPreferences } from '../../core/trainer-preferences';
import { accents, Settings } from '../../core/settings';
import { RideSession } from '../workouts/ride/ride-session';

@Component({
  selector: 'ride-settings',
  templateUrl: './settings.html',
  styleUrl: './settings.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class SettingsPanel {
  readonly trainer = inject(TrainerPreferences);
  readonly hills = [25, 50, 75, 100] as const;
  readonly settings = inject(Settings);
  readonly session = inject(RideSession);
  readonly prefs = this.settings.value;
  readonly colors = accents;
  readonly names = Object.keys(accents) as (keyof typeof accents)[];
  readonly zones = computed(() => cogganZones(this.prefs().ftp));
  readonly version = input.required<string>();
  readonly updates = output<void>();

  setFtp(raw: number) {
    if (Number.isInteger(raw) && raw >= 30 && raw <= 800) {
      this.settings.update({ ftp: raw });
    }
  }

  setUsername(raw: string) {
    const clean = raw.trim().slice(0, 32);
    if (clean) this.settings.update({ username: clean });
  }

  setPowerCap(raw: number) {
    if (Number.isFinite(raw) && raw >= 150 && raw <= 1200) {
      this.settings.update({ ergPowerCapW: Math.round(raw) });
    }
  }

  adjustPowerCap(delta: number) {
    const next = Math.max(150, Math.min(1200, this.prefs().ergPowerCapW + delta));
    this.settings.update({ ergPowerCapW: next });
  }

  adjustHydrationMin(delta: number) {
    const next = Math.max(5, Math.min(120, this.prefs().hydrationIntervalMin + delta));
    this.settings.update({ hydrationIntervalMin: next });
  }

  adjustNutritionMin(delta: number) {
    const next = Math.max(10, Math.min(180, this.prefs().nutritionIntervalMin + delta));
    this.settings.update({ nutritionIntervalMin: next });
  }
}
