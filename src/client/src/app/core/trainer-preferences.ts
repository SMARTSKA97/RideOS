import { Injectable, signal } from '@angular/core';
import {
  DEFAULT_TRAINER_PREFERENCES,
  sanitizeTrainerPreferences,
  type PersistedTrainerPreferences
} from '@workout/trainer/trainer-profile';

const STORAGE_KEY = 'rideos.trainer.preferences.v1';

interface StoredPreferencesShape {
  activeTrainerKey?: string;
  profiles?: Record<string, PersistedTrainerPreferences>;
}

function trainerKeyFor(id?: string, name?: string): string {
  const cleanId = (id ?? '').trim().toLowerCase();
  if (cleanId) return `id:${cleanId}`;
  const cleanName = (name ?? '').trim().toLowerCase();
  if (cleanName) return `name:${cleanName}`;
  return 'default';
}

/**
 * Local-first per-trainer preferences store.
 * Isolates settings between trainers using a stable local key while keeping
 * active control permission strictly separate (always false on load).
 */
@Injectable({ providedIn: 'root' })
export class TrainerPreferences {
  private profiles: Record<string, PersistedTrainerPreferences> = {};
  private activeKey = 'default';
  private readonly state = signal<PersistedTrainerPreferences>({ ...DEFAULT_TRAINER_PREFERENCES });
  readonly value = this.state.asReadonly();

  constructor() {
    this.load();
  }

  activateTrainer(id: string, name: string) {
    const key = trainerKeyFor(id, name);
    this.activeKey = key;
    const existing = this.profiles[key];
    const next = sanitizeTrainerPreferences({
      ...(existing ?? DEFAULT_TRAINER_PREFERENCES),
      hillDifficultyPct: existing?.hillDifficultyPct ?? this.profiles['default']?.hillDifficultyPct ??
        DEFAULT_TRAINER_PREFERENCES.hillDifficultyPct,
      trainerId: id,
      trainerName: name,
      autoControlOptIn: false
    });
    this.profiles[key] = next;
    this.state.set(next);
    this.save();
  }

  update(patch: Partial<PersistedTrainerPreferences>) {
    if (patch.trainerId || patch.trainerName) {
      const nextKey = trainerKeyFor(
        patch.trainerId ?? this.state().trainerId,
        patch.trainerName ?? this.state().trainerName
      );
      if (nextKey !== this.activeKey) {
        this.activeKey = nextKey;
        const base = this.profiles[nextKey] ?? DEFAULT_TRAINER_PREFERENCES;
        const merged = sanitizeTrainerPreferences({ ...base, ...patch, autoControlOptIn: false });
        this.profiles[nextKey] = merged;
        this.state.set(merged);
        this.save();
        return;
      }
    }
    const next = sanitizeTrainerPreferences({
      ...this.state(),
      ...patch,
      autoControlOptIn: false
    });
    this.profiles[this.activeKey] = next;
    this.state.set(next);
    this.save();
  }

  forgetTrainer() {
    delete this.profiles[this.activeKey];
    this.activeKey = 'default';
    const next = sanitizeTrainerPreferences(this.profiles['default'] ?? DEFAULT_TRAINER_PREFERENCES);
    this.state.set(next);
    this.save();
  }

  reset() {
    this.profiles = { default: { ...DEFAULT_TRAINER_PREFERENCES } };
    this.activeKey = 'default';
    this.state.set({ ...DEFAULT_TRAINER_PREFERENCES });
    this.save();
  }

  private load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as StoredPreferencesShape & Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && parsed.profiles && typeof parsed.profiles === 'object') {
        const clean: Record<string, PersistedTrainerPreferences> = {};
        for (const [k, v] of Object.entries(parsed.profiles)) {
          clean[k] = sanitizeTrainerPreferences(v);
        }
        this.profiles = clean;
        this.activeKey = typeof parsed.activeTrainerKey === 'string' && clean[parsed.activeTrainerKey]
          ? parsed.activeTrainerKey
          : Object.keys(clean)[0] ?? 'default';
        this.state.set(clean[this.activeKey] ?? { ...DEFAULT_TRAINER_PREFERENCES });
        return;
      }
      // Migrate legacy flat v1 object seamlessly
      const migrated = sanitizeTrainerPreferences(parsed);
      const key = trainerKeyFor(migrated.trainerId, migrated.trainerName);
      this.profiles[key] = migrated;
      this.activeKey = key;
      this.state.set(migrated);
    } catch {
      this.profiles = {};
      this.activeKey = 'default';
      this.state.set({ ...DEFAULT_TRAINER_PREFERENCES });
    }
  }

  private save() {
    try {
      const payload: StoredPreferencesShape = {
        activeTrainerKey: this.activeKey,
        profiles: this.profiles
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota errors in restricted webviews.
    }
  }
}
