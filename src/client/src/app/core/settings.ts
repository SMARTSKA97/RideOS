import type { FtpEntry } from '@workout/ftp-history';
import { Injectable, signal } from '@angular/core';
import { APP_CONFIG } from './config';

const storageKey = APP_CONFIG.storageKeys.preferences;
export const accents = { Lime: '#c1fa69', Sky: '#86d9ff', Lilac: '#d3b5ff', Peach: '#ffb699' };
type Preferences = {
  accent: keyof typeof accents;
  black: boolean;
  calm: boolean;
  cues: boolean;
  speed: 1 | 12;
  ftp: number;
  ftpHistory: FtpEntry[];
  username: string;
  autoPause: boolean;
  rampAutoStop: boolean;
  powerSmoothing: 1 | 3 | 10;
  audioCues: boolean;
  autoSkipConnect: boolean;
  lastTrainerId: string;
  lastTrainerName: string;
  wheelMm: number;
  riderKg: number | null;
  efficiencyPct: number;
  rolling: number;
  airDensity: number;
  bikeKg: number;
  roadPhysics: boolean;
  posture: 'upright' | 'hoods' | 'drops';
  ergPowerCapW: number;
  weeklyGoalMinutes: number;
  autoUploadIntervals: boolean;
  hydrationReminders: boolean;
  hydrationIntervalMin: number;
  nutritionReminders: boolean;
  nutritionIntervalMin: number;
};
const defaults: Preferences = {
  accent: 'Lime', black: false, calm: false, cues: true, speed: 1, ftp: 200, ftpHistory: [],
  username: '', autoPause: true, rampAutoStop: true,
  powerSmoothing: 3, audioCues: true, autoSkipConnect: true,
  lastTrainerId: '', lastTrainerName: '', wheelMm: 2105, riderKg: null, efficiencyPct: 22, rolling: .004, airDensity: 1.225, bikeKg: 9, roadPhysics: true, posture: 'hoods', ergPowerCapW: 300,
  weeklyGoalMinutes: 150, autoUploadIntervals: false,
  hydrationReminders: true, hydrationIntervalMin: 15,
  nutritionReminders: true, nutritionIntervalMin: 30
};

@Injectable({ providedIn: 'root' })
export class Settings {
  readonly temporary = signal(false);
  private readonly state = signal(this.load());
  readonly value = this.state.asReadonly();

  update(change: Partial<Preferences>) {
    this.state.update(old => {
      const next = { ...old, ...change };
      if (change.ftp !== undefined && !change.ftpHistory && (!old.ftpHistory.length || change.ftp !== old.ftp)) {
        next.ftpHistory = [...old.ftpHistory, { effectiveMs: Date.now(), watts: change.ftp }];
      }
      return next;
    });
    try {
      localStorage.setItem(storageKey, JSON.stringify(this.state()));
      this.temporary.set(false);
    } catch {
      this.temporary.set(true);
    }
  }

  reset() { this.update(defaults); }

  private load(): Preferences {
    try {
      const data = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
      return {
        accent: typeof data?.accent === 'string' && Object.hasOwn(accents, data.accent) ? data.accent : defaults.accent,
        black: data?.black === true,
        calm: data?.calm === true,
        cues: data?.cues !== false,
        speed: data?.speed === 12 ? 12 : 1,
        ftpHistory: Array.isArray(data?.ftpHistory) ? data.ftpHistory.filter((p: Preferences['ftpHistory'][number]) =>
          Number.isFinite(p?.effectiveMs) && Number.isInteger(p.watts) && p.watts >= 30 && p.watts <= 800) : [],
        ftp: Number.isInteger(data?.ftp) && data.ftp >= 30 && data.ftp <= 800 ? data.ftp : defaults.ftp,
        username: typeof data?.username === 'string' && data.username.trim() ? data.username.trim().slice(0, 32) : defaults.username,
        autoPause: data?.autoPause !== false,
        rampAutoStop: data?.rampAutoStop !== false,
        powerSmoothing: data?.powerSmoothing === 1 || data?.powerSmoothing === 10 ? data.powerSmoothing : 3,
        audioCues: data?.audioCues !== false,
        autoSkipConnect: data?.autoSkipConnect !== false,
        lastTrainerId: typeof data?.lastTrainerId === 'string' ? data.lastTrainerId : '',
        lastTrainerName: typeof data?.lastTrainerName === 'string' ? data.lastTrainerName : '',
        riderKg: Number.isFinite(data?.riderKg) && data.riderKg >= 20 && data.riderKg <= 300 ? data.riderKg : null,
        efficiencyPct: Number.isFinite(data?.efficiencyPct) && data.efficiencyPct >= 15 && data.efficiencyPct <= 30 ? data.efficiencyPct : 22,
        rolling: Number.isFinite(data?.rolling) && data.rolling >= .001 && data.rolling <= .025 ? data.rolling : .004,
        airDensity: Number.isFinite(data?.airDensity) && data.airDensity >= .7 && data.airDensity <= 1.5 ? data.airDensity : 1.225,
        bikeKg: Number.isFinite(data?.bikeKg) && data.bikeKg >= 3 && data.bikeKg <= 60 ? data.bikeKg : defaults.bikeKg,
        posture: data?.posture === 'upright' || data?.posture === 'drops' ? data.posture : 'hoods',
        roadPhysics: data?.roadPhysics !== false,
        wheelMm: Number.isInteger(data?.wheelMm) && data.wheelMm >= 500 && data.wheelMm <= 3000 ? data.wheelMm : defaults.wheelMm,
        ergPowerCapW: Number.isInteger(data?.ergPowerCapW) && data.ergPowerCapW >= 150 && data.ergPowerCapW <= 1200 ? data.ergPowerCapW : defaults.ergPowerCapW,
        weeklyGoalMinutes: Number.isInteger(data?.weeklyGoalMinutes) && data.weeklyGoalMinutes >= 15 && data.weeklyGoalMinutes <= 1800 ? data.weeklyGoalMinutes : defaults.weeklyGoalMinutes,
        autoUploadIntervals: data?.autoUploadIntervals === true,
        hydrationReminders: data?.hydrationReminders !== false,
        hydrationIntervalMin: Number.isInteger(data?.hydrationIntervalMin) && data.hydrationIntervalMin >= 5 && data.hydrationIntervalMin <= 120 ? data.hydrationIntervalMin : defaults.hydrationIntervalMin,
        nutritionReminders: data?.nutritionReminders !== false,
        nutritionIntervalMin: Number.isInteger(data?.nutritionIntervalMin) && data.nutritionIntervalMin >= 10 && data.nutritionIntervalMin <= 180 ? data.nutritionIntervalMin : defaults.nutritionIntervalMin
      };
    } catch {
      this.temporary.set(true);
      return defaults;
    }
  }
}
