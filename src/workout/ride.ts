export const defaults = {
  repeats: 3, effort: 30, recovery: 30, easy: 100, work: 180, diagnostics: false
};

export type FtpProtocol = 'ramp' | 'ramp-lite' | '20min' | '2x8min' | '60min';
export type Workout = typeof defaults & { imported?: Block[]; ftpTest?: FtpProtocol };
export type Cue = { offset: number; text: string };
export type Block = Readonly<{ name: string; seconds: number; effort: boolean; target: number; endTarget?: number; rpm?: number; cues?: Cue[] }>;

export function schedule(config: Workout) {
  const { repeats, effort, recovery, easy, work, diagnostics } = config;
  const within = (n: number, low: number, high: number) => Number.isInteger(n) && n >= low && n <= high;
  if (!within(repeats, 1, 12) || !within(effort, 10, 600) || !within(recovery, 10, 600) ||
      !within(easy, 0, 500) || !within(work, 1, 1000) || work <= easy || typeof diagnostics !== 'boolean') {
    throw new RangeError('Invalid simulator workout');
  }
  if (config.imported !== undefined) {
    const blocks = config.imported;
    if (!Array.isArray(blocks) || !blocks.length || blocks.length > 500 ||
        blocks.some(b => typeof b.name !== 'string' || !b.name.trim() || b.name.length > 80 ||
          (b.rpm !== undefined && !within(b.rpm,1,250)) ||
          (b.cues !== undefined && (!Array.isArray(b.cues) || b.cues.length > 100 ||
            b.cues.some((c: Cue) => !within(c.offset,0,b.seconds-1) || typeof c.text !== 'string' || !c.text.trim() || c.text.length > 240))) || !within(b.seconds, 1, 21600) ||
          !within(b.target, 0, 2000) || (b.endTarget !== undefined && !within(b.endTarget, 0, 2000)) || typeof b.effort !== 'boolean')) throw new RangeError('Invalid intervals');
    const duration = blocks.reduce((sum, b) => sum + b.seconds, 0);
    if (duration > 21600) throw new RangeError('Maximum duration is 6 hours');
    return {blocks, duration, diagnostics: false, ftpTest: config.ftpTest};
  }
  const blocks: Block[] = [
    { name: 'Warm up', seconds: 120, effort: false, target: easy },
    ...Array.from({ length: repeats }, (_, i) => [
      { name: 'Effort ' + (i + 1), seconds: effort, effort: true, target: work },
      { name: 'Recovery', seconds: recovery, effort: false, target: easy }
    ]).flat(),
    { name: 'Cool down', seconds: 60, effort: false, target: easy }
  ];
  return { blocks, duration: blocks.reduce((sum, b) => sum + b.seconds, 0), diagnostics, ftpTest: undefined as FtpProtocol | undefined };
}

export type Schedule = ReturnType<typeof schedule>;

/** Trim only the unrecorded part of a block. The activity clock stays continuous. */
export function skipRemaining(plan: Schedule, elapsed: number): Block[] | null {
  const { i, left } = sample(plan, elapsed);
  if (plan.ftpTest || i < 0 || i === plan.blocks.length - 1) return null;
  const block = plan.blocks[i];
  const seconds = block.seconds - left;
  const blocks = plan.blocks.slice();
  if (seconds === 0) blocks.splice(i, 1);
  else blocks[i] = {
    ...block, seconds,
    endTarget: block.endTarget === undefined ? undefined : sample(plan, elapsed - 1).target,
    cues: block.cues?.filter(c => c.offset < seconds)
  };
  return blocks;
}
const fixture = schedule(defaults);
export const { blocks, duration } = fixture;

export function frame(elapsed: number, easy = 100, work = 180) {
  return sample(schedule({ ...defaults, easy, work }), elapsed);
}

// Synthetic trainer only. A delayed sample retains its original capture time.
export function sample(plan: Schedule, elapsed: number) {
  const t = Math.min(plan.duration, Math.max(0, Math.floor(elapsed)));
  let end = 0;
  const i = plan.blocks.findIndex(b => (end += b.seconds) > t);
  const block = plan.blocks[i];
  const next = plan.blocks[i + 1];
  const target = block?.endTarget === undefined ? block?.target ?? 0 :
    Math.round(block.target + (block.endTarget - block.target) * (t - end + block.seconds) / Math.max(1, block.seconds - 1));
  const delayed = plan.diagnostics && t >= 5 && t < 10;
  const waiting = delayed && t < 7;
  const missing = plan.diagnostics && t >= 12 && t < 17;
  const rejected = plan.diagnostics && i === 1;
  const applied = rejected ? plan.blocks[0].target : target;
  const captured = delayed ? t - 2 : t;
  const rpm = block?.rpm ?? (block?.effort && !rejected ? 95 : 80);
  const local = t - end + (block?.seconds ?? 0);
  const message = block?.cues?.filter(c => local >= c.offset && local < c.offset + 5).map(c => c.text).join(' · ');
  return {
    t, i, target, applied, rpmTarget: block?.rpm, message, left: end - t, name: block?.name ?? 'Complete',
    next: block ? next?.name ?? 'Finish' : '',
    cue: message || (block && next?.effort && end - t <= 5 ? 'Get ready for ' + next.name.toLowerCase() : ''),
    status: waiting ? 'Waiting for power' : delayed ? 'Power delayed by 2 s' : missing ? 'Cadence signal lost' :
      rejected ? 'Target rejected · Holding ' + applied + ' W' : '',
    powerOffsetMs: block && !waiting ? captured * 1000 : null,
    watts: block && !waiting ? Math.round(applied * (1 + .04 * Math.sin(captured / 3))) : null,
    cadence: block && !missing ? rpm + Math.round(3 * Math.sin(t / 5)) : null
  };
}

// One row per completed active second. Empty fields mean no reading.
export function simulationCsv(seconds: number, plan = fixture): string {
  const rows = ['active_second,power_w,target_w,cadence_rpm,source,applied_w,power_sample_ms,status'];
  for (let second = 0; second < Math.min(Math.floor(seconds), plan.duration); second++) {
    const s = sample(plan, second);
    rows.push([second, s.watts, s.target, s.cadence, 'simulator', s.applied, s.powerOffsetMs, s.status].join(','));
  }
  return rows.join('\r\n');
}

export function summary(plan: Schedule, seconds: number) {
  const count = Math.min(Math.floor(seconds), plan.duration);
  let watts = 0, powerCount = 0, rpm = 0, cadenceCount = 0;
  for (let t = 0; t < count; t++) {
    const reading = sample(plan, t);
    if (reading.watts !== null) { watts += reading.watts; powerCount++; }
    if (reading.cadence !== null) {
      rpm += reading.cadence;
      cadenceCount++;
    }
  }
  return {
    watts: powerCount ? Math.round(watts / powerCount) : null,
    missingPower: count - powerCount,
    cadence: cadenceCount ? Math.round(rpm / cadenceCount) : null,
    missingCadence: count - cadenceCount
  };
}
