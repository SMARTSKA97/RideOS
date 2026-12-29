import type { Block, Workout } from './ride';

export type FtpTestProtocol = 'ramp' | 'ramp-lite' | '20min' | '2x8min' | '60min';

export interface FtpTestSpec {
  readonly id: FtpTestProtocol;
  readonly name: string;
  readonly shortName: string;
  readonly standard: string;
  readonly description: string;
  readonly multiplier: number;
  readonly build: (ftp: number) => Workout;
}

export interface PowerZone {
  readonly zone: number;
  readonly name: string;
  readonly minPct: number;
  readonly maxPct: number | null;
  readonly minWatts: number;
  readonly maxWatts: number | null;
}

export interface FtpResult {
  readonly protocol: FtpTestProtocol;
  readonly name: string;
  readonly standard: string;
  readonly estimatedFtp: number | null;
  readonly measuredPower: number | null;
  readonly multiplier: number;
  readonly coveragePct: number;
  readonly validSeconds: number;
  readonly requiredSeconds: number;
  readonly complete: boolean;
  readonly note: string;
  readonly zones: PowerZone[];
}

const roundWatts = (n: number) => Math.max(1, Math.min(2000, Math.round(n)));
const clampFtp = (ftp: number) => Math.max(30, Math.min(800, Math.round(ftp)));

/**
 * Standard global FTP test protocols:
 * - Ramp Test (Zwift / MyWhoosh / TrainerRoad): 1-min steps, +6% FTP/min. FTP = 0.75 * best 60 s average.
 * - Ramp Test Lite: gentler 1-min steps, +5% FTP/min starting lower. FTP = 0.75 * best 60 s average.
 * - 20-Minute Test (Allen & Coggan): warmup, openers, 5-min blowout, recovery, 20-min TT. FTP = 0.95 * 20-min avg.
 * - 2x8-Minute Test (Carmichael / CTS): warmup, openers, two 8-min efforts with 10-min rest. FTP = 0.90 * mean of both.
 * - 60-Minute Test (Direct Hour TT): warmup, 60-min steady maximal effort. FTP = 1.00 * 60-min avg.
 */
export const ftpTestSpecs: readonly FtpTestSpec[] = [
  {
    id: 'ramp',
    name: 'Ramp FTP Test',
    shortName: 'Ramp Test',
    standard: '75% × best 1-min power',
    description: '1-minute steps increasing by 6% FTP until exhaustion. Stop when you cannot hold the target.',
    multiplier: 0.75,
    build(rawFtp: number): Workout {
      const ftp = clampFtp(rawFtp);
      const steps: Block[] = [
        { name: 'Warm up', seconds: 300, effort: false, target: roundWatts(ftp * 0.4), endTarget: roundWatts(ftp * 0.46), rpm: 85,
          cues: [{ offset: 0, text: 'Easy spin. Ramp steps start at 46% FTP and rise 6% each minute.' }] }
      ];
      // 20 steps from 46% to 160% FTP (supports up to 160% of estimated FTP).
      for (let i = 0; i < 20; i++) {
        const pct = 0.46 + i * 0.06;
        const target = roundWatts(ftp * pct);
        const cues = i === 9 ? [{ offset: 0, text: '100% FTP step. Stay seated and keep a smooth cadence.' }] :
          i === 13 ? [{ offset: 0, text: '124% FTP. Ride to failure, then pause or stop to calculate FTP.' }] : undefined;
        steps.push({ name: `Step ${i + 1} (${Math.round(pct * 100)}%)`, seconds: 60, effort: pct >= 0.9, target, cues });
      }
      steps.push({ name: 'Cool down', seconds: 300, effort: false, target: roundWatts(ftp * 0.45), endTarget: roundWatts(ftp * 0.35), rpm: 80 });
      return { repeats: 1, effort: 60, recovery: 60, easy: roundWatts(ftp * 0.45), work: roundWatts(ftp), diagnostics: false, imported: steps, ftpTest: 'ramp' };
    }
  },
  {
    id: 'ramp-lite',
    name: 'Ramp FTP Test Lite',
    shortName: 'Ramp Lite',
    standard: '75% × best 1-min power',
    description: 'Gentler ramp with smaller 5% FTP steps for newer riders or lower power targets.',
    multiplier: 0.75,
    build(rawFtp: number): Workout {
      const ftp = clampFtp(rawFtp);
      const steps: Block[] = [
        { name: 'Warm up', seconds: 300, effort: false, target: roundWatts(ftp * 0.35), endTarget: roundWatts(ftp * 0.4), rpm: 85,
          cues: [{ offset: 0, text: 'Easy warmup. Ramp Lite increases by 5% FTP each minute.' }] }
      ];
      for (let i = 0; i < 22; i++) {
        const pct = 0.4 + i * 0.05;
        const target = roundWatts(ftp * pct);
        steps.push({ name: `Step ${i + 1} (${Math.round(pct * 100)}%)`, seconds: 60, effort: pct >= 0.9, target });
      }
      steps.push({ name: 'Cool down', seconds: 300, effort: false, target: roundWatts(ftp * 0.4), endTarget: roundWatts(ftp * 0.3), rpm: 80 });
      return { repeats: 1, effort: 60, recovery: 60, easy: roundWatts(ftp * 0.4), work: roundWatts(ftp), diagnostics: false, imported: steps, ftpTest: 'ramp-lite' };
    }
  },
  {
    id: '20min',
    name: '20-Minute FTP Test',
    shortName: '20-min Test',
    standard: '95% × 20-min avg power (Allen & Coggan)',
    description: 'Classic protocol with warmup, fast-pedal openers, 5-min blowout, 10-min rest and a 20-min maximal effort.',
    multiplier: 0.95,
    build(rawFtp: number): Workout {
      const ftp = clampFtp(rawFtp);
      const easy = roundWatts(ftp * 0.55);
      const warmup = roundWatts(ftp * 0.65);
      const blowout = roundWatts(ftp * 1.1);
      const test = roundWatts(ftp * 1.05);
      const blocks: Block[] = [
        { name: 'Warm up', seconds: 1200, effort: false, target: warmup, rpm: 85,
          cues: [{ offset: 0, text: '20-minute aerobic warmup.' }] },
        { name: 'Opener 1', seconds: 60, effort: true, target: roundWatts(ftp * 0.8), rpm: 100, cues: [{ offset: 0, text: 'Fast pedaling at 100+ rpm.' }] },
        { name: 'Recovery', seconds: 60, effort: false, target: easy, rpm: 85 },
        { name: 'Opener 2', seconds: 60, effort: true, target: roundWatts(ftp * 0.85), rpm: 100 },
        { name: 'Recovery', seconds: 60, effort: false, target: easy, rpm: 85 },
        { name: 'Opener 3', seconds: 60, effort: true, target: roundWatts(ftp * 0.9), rpm: 100 },
        { name: 'Recovery', seconds: 300, effort: false, target: easy, rpm: 85 },
        { name: '5-min blowout', seconds: 300, effort: true, target: blowout, rpm: 95,
          cues: [{ offset: 0, text: 'Strong 5-minute effort to clear anaerobic capacity.' }] },
        { name: 'Pre-test recovery', seconds: 600, effort: false, target: easy, rpm: 85,
          cues: [{ offset: 540, text: '1 minute until the 20-minute FTP test.' }] },
        { name: '20-min FTP effort', seconds: 1200, effort: true, target: test, rpm: 90,
          cues: [{ offset: 0, text: 'Pace evenly for the best 20-minute average power.' }, { offset: 600, text: 'Halfway. Stay smooth and steady.' }, { offset: 1080, text: 'Final 2 minutes. Empty the tank.' }] },
        { name: 'Cool down', seconds: 600, effort: false, target: roundWatts(ftp * 0.45), endTarget: roundWatts(ftp * 0.35), rpm: 80 }
      ];
      return { repeats: 1, effort: 600, recovery: 600, easy, work: test, diagnostics: false, imported: blocks, ftpTest: '20min' };
    }
  },
  {
    id: '2x8min',
    name: '2×8-Minute FTP Test',
    shortName: '2×8-min Test',
    standard: '90% × mean of two 8-min efforts (CTS)',
    description: 'Two 8-minute maximal efforts separated by 10 minutes easy recovery.',
    multiplier: 0.9,
    build(rawFtp: number): Workout {
      const ftp = clampFtp(rawFtp);
      const easy = roundWatts(ftp * 0.55);
      const test = roundWatts(ftp * 1.1);
      const blocks: Block[] = [
        { name: 'Warm up', seconds: 600, effort: false, target: roundWatts(ftp * 0.6), rpm: 85,
          cues: [{ offset: 0, text: '10-minute progressive warmup.' }] },
        { name: 'Opener 1', seconds: 60, effort: true, target: roundWatts(ftp * 0.85), rpm: 100 },
        { name: 'Recovery', seconds: 60, effort: false, target: easy, rpm: 85 },
        { name: 'Opener 2', seconds: 60, effort: true, target: roundWatts(ftp * 0.9), rpm: 100 },
        { name: 'Recovery', seconds: 60, effort: false, target: easy, rpm: 85 },
        { name: 'Opener 3', seconds: 60, effort: true, target: roundWatts(ftp * 0.95), rpm: 100 },
        { name: 'Easy spin', seconds: 300, effort: false, target: easy, rpm: 85,
          cues: [{ offset: 240, text: '1 minute until 8-minute effort 1.' }] },
        { name: '8-min FTP effort 1', seconds: 480, effort: true, target: test, rpm: 92,
          cues: [{ offset: 0, text: 'First 8-minute maximal effort. Keep pacing controlled.' }, { offset: 420, text: 'Final minute of effort 1.' }] },
        { name: 'Recovery', seconds: 600, effort: false, target: easy, rpm: 85,
          cues: [{ offset: 540, text: '1 minute until 8-minute effort 2.' }] },
        { name: '8-min FTP effort 2', seconds: 480, effort: true, target: test, rpm: 92,
          cues: [{ offset: 0, text: 'Second 8-minute maximal effort. Match or beat effort 1.' }, { offset: 420, text: 'Final minute. Push to the finish.' }] },
        { name: 'Cool down', seconds: 600, effort: false, target: roundWatts(ftp * 0.45), endTarget: roundWatts(ftp * 0.35), rpm: 80 }
      ];
      return { repeats: 2, effort: 480, recovery: 600, easy, work: test, diagnostics: false, imported: blocks, ftpTest: '2x8min' };
    }
  },
  {
    id: '60min',
    name: '60-Minute FTP Test',
    shortName: '60-min TT',
    standard: '100% × 60-min avg power',
    description: 'Direct 1-hour maximal steady effort with warmup and cooldown.',
    multiplier: 1,
    build(rawFtp: number): Workout {
      const ftp = clampFtp(rawFtp);
      const easy = roundWatts(ftp * 0.55);
      const blocks: Block[] = [
        { name: 'Warm up', seconds: 600, effort: false, target: roundWatts(ftp * 0.55), endTarget: roundWatts(ftp * 0.75), rpm: 85,
          cues: [{ offset: 0, text: '10-minute progressive warmup before the hour effort.' }] },
        { name: '60-min FTP effort', seconds: 3600, effort: true, target: ftp, rpm: 90,
          cues: [{ offset: 0, text: 'Hold your highest sustainable power for 60 minutes.' }, { offset: 1800, text: 'Halfway (30 min). Check pacing and hydration.' }, { offset: 3300, text: 'Final 5 minutes.' }] },
        { name: 'Cool down', seconds: 600, effort: false, target: roundWatts(ftp * 0.45), endTarget: roundWatts(ftp * 0.35), rpm: 80 }
      ];
      return { repeats: 1, effort: 600, recovery: 600, easy, work: ftp, diagnostics: false, imported: blocks, ftpTest: '60min' };
    }
  }
];

export function getFtpTestSpec(id: FtpTestProtocol): FtpTestSpec {
  return ftpTestSpecs.find(spec => spec.id === id)!;
}

/** Coggan 7-zone power model derived from FTP. */
export function cogganZones(ftp: number): PowerZone[] {
  const f = Math.max(1, Math.round(ftp));
  const pct = (p: number) => Math.round(f * p / 100);
  return [
    { zone: 1, name: 'Active Recovery', minPct: 0, maxPct: 55, minWatts: 0, maxWatts: pct(55) },
    { zone: 2, name: 'Endurance', minPct: 56, maxPct: 75, minWatts: pct(55) + 1, maxWatts: pct(75) },
    { zone: 3, name: 'Tempo', minPct: 76, maxPct: 90, minWatts: pct(75) + 1, maxWatts: pct(90) },
    { zone: 4, name: 'Threshold', minPct: 91, maxPct: 105, minWatts: pct(90) + 1, maxWatts: pct(105) },
    { zone: 5, name: 'VO2 Max', minPct: 106, maxPct: 120, minWatts: pct(105) + 1, maxWatts: pct(120) },
    { zone: 6, name: 'Anaerobic', minPct: 121, maxPct: 150, minWatts: pct(120) + 1, maxWatts: pct(150) },
    { zone: 7, name: 'Neuromuscular', minPct: 151, maxPct: null, minWatts: pct(150) + 1, maxWatts: null }
  ];
}

/**
 * Best rolling average power over a window of `windowSeconds`, excluding missing seconds (`watts === undefined`).
 * Requires at least `minCoverage` (default 90%) valid power readings inside the window.
 * Preserves measured zero (`watts === 0`).
 */
export function bestRollingPower(
  rows: readonly { watts?: number }[],
  windowSeconds: number,
  minCoverage = 0.9
): { watts: number; validSeconds: number } | null {
  if (windowSeconds <= 0 || rows.length < windowSeconds) return null;
  const minValid = Math.ceil(windowSeconds * minCoverage);
  let sum = 0;
  let count = 0;
  let best: { watts: number; validSeconds: number } | null = null;
  for (let i = 0; i < rows.length; i++) {
    const add = rows[i].watts;
    if (add !== undefined) {
      sum += add;
      count++;
    }
    if (i >= windowSeconds) {
      const drop = rows[i - windowSeconds].watts;
      if (drop !== undefined) {
        sum -= drop;
        count--;
      }
    }
    if (i >= windowSeconds - 1 && count >= minValid) {
      const avg = sum / count;
      if (!best || avg > best.watts) best = { watts: avg, validSeconds: count };
    }
  }
  return best;
}

function blockAverage(rows: readonly { watts?: number }[]) {
  let sum = 0;
  let count = 0;
  for (const row of rows) {
    if (row.watts !== undefined) {
      sum += row.watts;
      count++;
    }
  }
  return { avg: count ? sum / count : null, count };
}

/**
 * Calculates FTP from recorded 1-second ride rows using the selected global standard protocol.
 * Missing sensor seconds are never backfilled; if coverage is below 90%, returns null estimatedFtp with an explanation.
 */
export function calculateFtp(
  protocol: FtpTestProtocol,
  blocks: readonly Block[],
  rows: readonly { watts?: number; block: number }[]
): FtpResult {
  const spec = getFtpTestSpec(protocol);
  const empty = (requiredSeconds: number, validSeconds: number, note: string): FtpResult => ({
    protocol,
    name: spec.name,
    standard: spec.standard,
    estimatedFtp: null,
    measuredPower: null,
    multiplier: spec.multiplier,
    coveragePct: requiredSeconds ? Math.round((validSeconds * 100) / requiredSeconds) : 0,
    validSeconds,
    requiredSeconds,
    complete: false,
    note,
    zones: []
  });

  if (protocol === 'ramp' || protocol === 'ramp-lite') {
    // Only the contiguous one-minute steps between warm-up and cooldown count.
    const steps = blocks.length ? rows.filter(r =>
      r.block > 0 && r.block < blocks.length - 1 && blocks[r.block]?.seconds === 60
    ) : rows;
    const best = bestRollingPower(steps, 60, 0.9);
    if (!best) {
      const valid = Math.min(60, steps.filter(r => r.watts !== undefined).length);
      return empty(60, valid, 'Need at least 60 seconds of ramp steps with ≥90% valid power to calculate Ramp FTP.');
    }
    const measuredPower = Math.round(best.watts);
    const estimatedFtp = Math.round(best.watts * spec.multiplier);
    const complete = rows.length >= 60;
    return {
      protocol,
      name: spec.name,
      standard: spec.standard,
      estimatedFtp,
      measuredPower,
      multiplier: spec.multiplier,
      coveragePct: Math.round((best.validSeconds * 100) / 60),
      validSeconds: best.validSeconds,
      requiredSeconds: 60,
      complete,
      note: 'Calculated from best 60-second rolling average power (excludes missing seconds).',
      zones: cogganZones(estimatedFtp)
    };
  }

  if (protocol === '2x8min') {
    const effortIndexes = blocks.reduce<number[]>((acc, b, i) => {
      if (b.seconds === 480 && b.name.includes('8-min')) acc.push(i);
      return acc;
    }, []);
    if (effortIndexes.length < 2) {
      return empty(960, 0, 'Both 8-minute test blocks are required.');
    }
    const e1 = rows.filter(r => r.block === effortIndexes[0]);
    const e2 = rows.filter(r => r.block === effortIndexes[1]);
    const a1 = blockAverage(e1);
    const a2 = blockAverage(e2);
    const valid = a1.count + a2.count;
    const minEach = Math.ceil(480 * 0.9);
    if (a1.avg === null || a2.avg === null || e1.length < 480 || e2.length < 480 || a1.count < minEach || a2.count < minEach) {
      return empty(960, valid, 'Complete both 8-minute efforts with ≥90% valid power coverage.');
    }
    const measured = (a1.avg + a2.avg) / 2;
    const estimatedFtp = Math.round(measured * spec.multiplier);
    return {
      protocol,
      name: spec.name,
      standard: spec.standard,
      estimatedFtp,
      measuredPower: Math.round(measured),
      multiplier: spec.multiplier,
      coveragePct: Math.round((valid * 100) / 960),
      validSeconds: valid,
      requiredSeconds: 960,
      complete: true,
      note: `Effort 1: ${Math.round(a1.avg)} W · Effort 2: ${Math.round(a2.avg)} W (missing seconds excluded).`,
      zones: cogganZones(estimatedFtp)
    };
  }

  // 20min or 60min single-block protocols.
  const targetSeconds = protocol === '20min' ? 1200 : 3600;
  const blockIndex = blocks.findIndex(b => b.seconds === targetSeconds && b.effort);
  if (blockIndex === -1) {
    return empty(targetSeconds, 0, `Could not find the ${targetSeconds / 60}-minute test block.`);
  }
  const effortRows = rows.filter(r => r.block === blockIndex);
  const { avg, count } = blockAverage(effortRows);
  const minValid = Math.ceil(targetSeconds * 0.9);
  if (avg === null || effortRows.length < targetSeconds || count < minValid) {
    return empty(targetSeconds, count, `Complete the ${targetSeconds / 60}-minute effort with ≥90% valid power coverage.`);
  }
  const estimatedFtp = Math.round(avg * spec.multiplier);
  return {
    protocol,
    name: spec.name,
    standard: spec.standard,
    estimatedFtp,
    measuredPower: Math.round(avg),
    multiplier: spec.multiplier,
    coveragePct: Math.round((count * 100) / targetSeconds),
    validSeconds: count,
    requiredSeconds: targetSeconds,
    complete: true,
    note: `Calculated from the ${targetSeconds / 60}-minute test block (missing seconds excluded).`,
    zones: cogganZones(estimatedFtp)
  };
}
