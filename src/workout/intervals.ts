import type { Block, Workout } from './ride';

export interface IntervalsStep {
  duration?: number;
  power?: { value?: number; start?: number; end?: number; units?: string };
  cadence?: { value?: number };
  text?: string;
  reps?: number;
  steps?: IntervalsStep[];
}

export interface IntervalsEvent {
  id: number | string;
  start_date_local?: string;
  name?: string;
  type?: string;
  category?: string;
  moving_time?: number;
  workout_doc?: { steps?: IntervalsStep[] };
}

export interface PlannedWorkoutDraft {
  id: string;
  date: string;
  title: string;
  workout: Workout;
  category: string;
}

function powerToWatts(
  raw: { value?: number; start?: number; end?: number; units?: string } | undefined,
  ftp: number
): { target: number; endTarget?: number } {
  if (!raw) return { target: Math.round(ftp * 0.65) };
  const units = (raw.units ?? '%ftp').toLowerCase();
  const toW = (v: number) => (units.includes('w') ? Math.round(v) : Math.round((v / 100) * ftp));
  if (raw.start !== undefined && raw.end !== undefined) {
    return {
      target: Math.max(0, Math.min(2000, toW(raw.start))),
      endTarget: Math.max(0, Math.min(2000, toW(raw.end)))
    };
  }
  if (raw.value !== undefined) {
    return { target: Math.max(0, Math.min(2000, toW(raw.value))) };
  }
  return { target: Math.round(ftp * 0.65) };
}

function flattenSteps(steps: readonly IntervalsStep[], ftp: number, out: Block[]) {
  for (const step of steps) {
    if (step.reps && step.reps > 1 && Array.isArray(step.steps) && step.steps.length) {
      for (let i = 0; i < step.reps; i++) {
        flattenSteps(step.steps, ftp, out);
      }
      continue;
    }
    const seconds = Math.round(step.duration ?? 0);
    if (seconds < 5) continue;
    const { target, endTarget } = powerToWatts(step.power, ftp);
    const rpmRaw = step.cadence?.value;
    const rpm = rpmRaw !== undefined && Number.isFinite(rpmRaw) ? Math.max(1, Math.min(250, Math.round(rpmRaw))) : undefined;
    const text = step.text?.trim();
    const name = (text?.slice(0, 80) || (endTarget !== undefined ? 'Ramp' : 'Interval')).trim();
    const block: Block = {
      name,
      seconds: Math.min(21600, seconds),
      effort: target >= ftp * 0.85,
      target,
      ...(endTarget !== undefined ? { endTarget } : {}),
      ...(rpm !== undefined ? { rpm } : {}),
      ...(text ? { cues: [{ offset: 0, text: text.slice(0, 240) }] } : {})
    };
    out.push(block);
  }
}

/**
 * Pure converter from Intervals.icu calendar events into RideOS scheduled workouts.
 * Uses deterministic IDs (`intervals-<id>`) so re-syncing never creates duplicates.
 */
export function parseIntervalsEvents(events: readonly IntervalsEvent[], ftpWatts: number): PlannedWorkoutDraft[] {
  const ftp = Math.max(50, Math.round(ftpWatts || 200));
  const drafts: PlannedWorkoutDraft[] = [];

  for (const ev of events) {
    if (!ev || ev.id === undefined || ev.id === null) continue;
    if (ev.category && ev.category.toUpperCase() !== 'WORKOUT') continue;
    const type = (ev.type ?? 'Ride').toLowerCase();
    if (!type.includes('ride') && !type.includes('cycl')) continue;
    const date = (ev.start_date_local ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;

    const imported: Block[] = [];
    if (Array.isArray(ev.workout_doc?.steps) && ev.workout_doc.steps.length) {
      flattenSteps(ev.workout_doc.steps, ftp, imported);
    }
    if (!imported.length) {
      const secs = Math.max(300, Math.min(21600, Math.round(ev.moving_time ?? 1800)));
      imported.push({ name: 'Planned Ride', seconds: secs, effort: false, target: Math.round(ftp * 0.7) });
    }

    const workout: Workout = {
      repeats: 3,
      effort: 30,
      recovery: 30,
      easy: 100,
      work: 180,
      diagnostics: false,
      imported: imported.slice(0, 500)
    };

    drafts.push({
      id: `intervals-${ev.id}`,
      date,
      title: (ev.name ?? 'Planned Workout').trim().slice(0, 48) || 'Planned Workout',
      workout,
      category: 'Intervals.icu'
    });
  }

  return drafts.sort((a, b) => a.date.localeCompare(b.date));
}
