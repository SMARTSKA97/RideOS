import type { FtpTestSpec } from './ftp';
import type { Block, FtpProtocol, Workout } from './ride';

export type WorkoutCategoryId = 'ftp' | 'fitness' | 'endurance' | 'crit' | 'vo2' | 'threshold' | 'recovery';

export interface WorkoutPreset {
  readonly id: string;
  readonly category: WorkoutCategoryId;
  readonly name: string;
  readonly tagline: string;
  readonly standard: string;
  readonly difficulty: 'Easy' | 'Moderate' | 'Hard' | 'Max';
  readonly ftpTest?: FtpProtocol;
  readonly build: (ftp: number) => Workout;
}

export interface WorkoutCategory {
  readonly id: WorkoutCategoryId;
  readonly name: string;
  readonly shortName: string;
  readonly description: string;
}

export const workoutCategories: readonly WorkoutCategory[] = [
  { id: 'ftp', name: 'FTP Testing', shortName: 'FTP Tests', description: 'Global standard tests with automatic FTP calculation.' },
  { id: 'fitness', name: 'Building Fitness', shortName: 'Fitness', description: 'Sweet Spot progressions to raise sustainable aerobic power.' },
  { id: 'endurance', name: 'Endurance', shortName: 'Endurance', description: 'Steady Zone 2 rides to build durability and mitochondrial density.' },
  { id: 'crit', name: 'Crit & Race Prep', shortName: 'Crit', description: 'Sharp surges and micro-bursts for racing dynamics.' },
  { id: 'vo2', name: 'VO2 Max Builder', shortName: 'VO2 Max', description: 'High-intensity aerobic intervals to lift your ceiling.' },
  { id: 'threshold', name: 'Threshold & Tempo', shortName: 'Threshold', description: 'Over/unders and cruise blocks at or near FTP.' },
  { id: 'recovery', name: 'Recovery & Cadence', shortName: 'Recovery', description: 'Easy flushing spins and smooth pedalling drills.' }
];

const pct = (ftp: number, ratio: number) => Math.max(20, Math.min(2000, Math.round(ftp * ratio)));
const wrap = (blocks: Block[], easy: number, work: number): Workout => ({
  repeats: 1, effort: 60, recovery: 60, easy, work, diagnostics: false, imported: blocks
});

const repeat = (count: number, makePair: (i: number) => Block[]): Block[] =>
  Array.from({ length: count }, (_, i) => makePair(i + 1)).flat();

export function withFtpPresets(specs: readonly FtpTestSpec[]): readonly WorkoutPreset[] {
  return [
    ...specs.map((spec): WorkoutPreset => ({
      id: `ftp-${spec.id}`,
      category: 'ftp',
      name: spec.name,
      tagline: spec.description,
      standard: spec.standard,
      difficulty: 'Max',
      ftpTest: spec.id,
      build: (ftp: number) => spec.build(ftp)
    })),
    ...workoutPresets
  ];
}

export const workoutPresets: readonly WorkoutPreset[] = [
  // Building Fitness (Sweet Spot).
  {
    id: 'ss-3x10',
    category: 'fitness',
    name: 'Sweet Spot 3 × 10',
    tagline: 'Three 10-minute blocks at 88–90% FTP for maximum aerobic gain with manageable fatigue.',
    standard: '88–90% FTP Sweet Spot',
    difficulty: 'Moderate',
    build: ftp => wrap([
      { name: 'Warm up', seconds: 480, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.72), rpm: 85, cues: [{ offset: 0, text: 'Progressive warmup.' }] },
      { name: 'Recovery', seconds: 120, effort: false, target: pct(ftp, 0.55), rpm: 85 },
      ...repeat(3, i => [
        { name: `Sweet Spot ${i}`, seconds: 600, effort: true, target: pct(ftp, 0.89), rpm: 90, cues: [{ offset: 0, text: `Block ${i}: smooth, steady sweet spot.` }] },
        { name: 'Recovery', seconds: 240, effort: false, target: pct(ftp, 0.55), rpm: 85 }
      ]),
      { name: 'Cool down', seconds: 300, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.35), rpm: 80 }
    ], pct(ftp, 0.55), pct(ftp, 0.89))
  },
  {
    id: 'ss-2x15',
    category: 'fitness',
    name: 'Sweet Spot 2 × 15',
    tagline: 'Extended sweet spot intervals building muscular endurance near threshold.',
    standard: '90% FTP Sweet Spot',
    difficulty: 'Hard',
    build: ftp => wrap([
      { name: 'Warm up', seconds: 600, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.75), rpm: 85 },
      { name: 'Easy', seconds: 120, effort: false, target: pct(ftp, 0.55), rpm: 85 },
      ...repeat(2, i => [
        { name: `Sweet Spot ${i}`, seconds: 900, effort: true, target: pct(ftp, 0.9), rpm: 88, cues: [{ offset: 0, text: 'Hold a relaxed upper body and steady cadence.' }] },
        { name: 'Recovery', seconds: 300, effort: false, target: pct(ftp, 0.55), rpm: 85 }
      ]),
      { name: 'Cool down', seconds: 300, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.35), rpm: 80 }
    ], pct(ftp, 0.55), pct(ftp, 0.9))
  },

  // Endurance (Zone 2).
  {
    id: 'endurance-45',
    category: 'endurance',
    name: 'Zone 2 Foundation 45',
    tagline: 'Conversational aerobic base ride hovering around 65–70% FTP.',
    standard: 'Coggan Z2 (65–70% FTP)',
    difficulty: 'Easy',
    build: ftp => wrap([
      { name: 'Warm up', seconds: 300, effort: false, target: pct(ftp, 0.45), endTarget: pct(ftp, 0.65), rpm: 85 },
      { name: 'Z2 Steady', seconds: 1200, effort: false, target: pct(ftp, 0.67), rpm: 88, cues: [{ offset: 0, text: 'Keep breathing rhythmic and nasal if possible.' }] },
      { name: 'Z2 Slightly higher', seconds: 900, effort: false, target: pct(ftp, 0.72), rpm: 90 },
      { name: 'Cool down', seconds: 300, effort: false, target: pct(ftp, 0.55), endTarget: pct(ftp, 0.4), rpm: 80 }
    ], pct(ftp, 0.55), pct(ftp, 0.72))
  },
  {
    id: 'endurance-60',
    category: 'endurance',
    name: 'Aerobic Cruise 60',
    tagline: 'One-hour undulating Zone 2 endurance session to build fat oxidation and durability.',
    standard: 'Coggan Z2 (62–73% FTP)',
    difficulty: 'Easy',
    build: ftp => wrap([
      { name: 'Warm up', seconds: 420, effort: false, target: pct(ftp, 0.45), endTarget: pct(ftp, 0.65), rpm: 85 },
      ...repeat(3, i => [
        { name: `Aerobic ${i}`, seconds: 600, effort: false, target: pct(ftp, 0.68), rpm: 88 },
        { name: `Tempo touch ${i}`, seconds: 300, effort: false, target: pct(ftp, 0.74), rpm: 92 }
      ]),
      { name: 'Cool down', seconds: 480, effort: false, target: pct(ftp, 0.55), endTarget: pct(ftp, 0.35), rpm: 80 }
    ], pct(ftp, 0.55), pct(ftp, 0.74))
  },

  // Crit & Race Prep.
  {
    id: 'crit-30-30',
    category: 'crit',
    name: 'Crit Micro-Bursts 30/30',
    tagline: 'Sharp 30-second surges at 120% FTP with 30-second active recovery to mimic corner exits.',
    standard: '120% / 55% FTP Repeats',
    difficulty: 'Hard',
    build: ftp => wrap([
      { name: 'Warm up', seconds: 480, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.75), rpm: 88 },
      { name: 'Easy', seconds: 120, effort: false, target: pct(ftp, 0.55), rpm: 85 },
      ...repeat(8, i => [
        { name: `Surge ${i}`, seconds: 30, effort: true, target: pct(ftp, 1.2), rpm: 100 },
        { name: 'Float', seconds: 30, effort: false, target: pct(ftp, 0.55), rpm: 85 }
      ]),
      { name: 'Set recovery', seconds: 300, effort: false, target: pct(ftp, 0.5), rpm: 82 },
      ...repeat(8, i => [
        { name: `Surge ${i + 8}`, seconds: 30, effort: true, target: pct(ftp, 1.2), rpm: 100 },
        { name: 'Float', seconds: 30, effort: false, target: pct(ftp, 0.55), rpm: 85 }
      ]),
      { name: 'Cool down', seconds: 360, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.35), rpm: 80 }
    ], pct(ftp, 0.55), pct(ftp, 1.2))
  },
  {
    id: 'crit-race-starts',
    category: 'crit',
    name: 'Crit Starts & Holds',
    tagline: 'Hard 1-minute accelerations settling into threshold for 3 minutes.',
    standard: '125% → 98% FTP',
    difficulty: 'Hard',
    build: ftp => wrap([
      { name: 'Warm up', seconds: 480, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.8), rpm: 88 },
      { name: 'Easy', seconds: 120, effort: false, target: pct(ftp, 0.55), rpm: 85 },
      ...repeat(4, i => [
        { name: `Start ${i}`, seconds: 60, effort: true, target: pct(ftp, 1.25), rpm: 102, cues: [{ offset: 0, text: 'Jump out of the corner!' }] },
        { name: `Settle ${i}`, seconds: 180, effort: true, target: pct(ftp, 0.98), rpm: 92 },
        { name: 'Recover', seconds: 180, effort: false, target: pct(ftp, 0.55), rpm: 85 }
      ]),
      { name: 'Cool down', seconds: 360, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.35), rpm: 80 }
    ], pct(ftp, 0.55), pct(ftp, 1.25))
  },

  // VO2 Max Builder.
  {
    id: 'vo2-4x4',
    category: 'vo2',
    name: 'Norwegian 4 × 4 VO2',
    tagline: 'Classic 4-minute intervals at 112% FTP with 3-minute easy spins.',
    standard: '4 × 4 min @ 112% FTP',
    difficulty: 'Max',
    build: ftp => wrap([
      { name: 'Warm up', seconds: 480, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.78), rpm: 88 },
      { name: 'Easy', seconds: 120, effort: false, target: pct(ftp, 0.55), rpm: 85 },
      ...repeat(4, i => [
        { name: `VO2 Interval ${i}`, seconds: 240, effort: true, target: pct(ftp, 1.12), rpm: 95, cues: [{ offset: 0, text: `Interval ${i}: deep, controlled breathing.` }] },
        { name: 'Recovery', seconds: 180, effort: false, target: pct(ftp, 0.5), rpm: 82 }
      ]),
      { name: 'Cool down', seconds: 360, effort: false, target: pct(ftp, 0.45), endTarget: pct(ftp, 0.35), rpm: 80 }
    ], pct(ftp, 0.5), pct(ftp, 1.12))
  },
  {
    id: 'vo2-5x3',
    category: 'vo2',
    name: 'VO2 Max 5 × 3',
    tagline: 'Five punchy 3-minute intervals at 115% FTP to push maximal oxygen uptake.',
    standard: '5 × 3 min @ 115% FTP',
    difficulty: 'Max',
    build: ftp => wrap([
      { name: 'Warm up', seconds: 480, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.78), rpm: 88 },
      { name: 'Easy', seconds: 120, effort: false, target: pct(ftp, 0.55), rpm: 85 },
      ...repeat(5, i => [
        { name: `VO2 ${i}`, seconds: 180, effort: true, target: pct(ftp, 1.15), rpm: 98 },
        { name: 'Recovery', seconds: 180, effort: false, target: pct(ftp, 0.5), rpm: 82 }
      ]),
      { name: 'Cool down', seconds: 300, effort: false, target: pct(ftp, 0.45), endTarget: pct(ftp, 0.35), rpm: 80 }
    ], pct(ftp, 0.5), pct(ftp, 1.15))
  },

  // Threshold & Tempo.
  {
    id: 'threshold-over-under',
    category: 'threshold',
    name: 'Over / Unders 3 × 9',
    tagline: 'Alternating 2 min under (95%) and 1 min over (105%) FTP to train lactate clearance.',
    standard: '95% / 105% FTP',
    difficulty: 'Hard',
    build: ftp => wrap([
      { name: 'Warm up', seconds: 480, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.78), rpm: 88 },
      { name: 'Easy', seconds: 120, effort: false, target: pct(ftp, 0.55), rpm: 85 },
      ...repeat(3, i => [
        { name: `Under ${i}.1`, seconds: 120, effort: true, target: pct(ftp, 0.95), rpm: 90 },
        { name: `Over ${i}.1`, seconds: 60, effort: true, target: pct(ftp, 1.05), rpm: 95 },
        { name: `Under ${i}.2`, seconds: 120, effort: true, target: pct(ftp, 0.95), rpm: 90 },
        { name: `Over ${i}.2`, seconds: 60, effort: true, target: pct(ftp, 1.05), rpm: 95 },
        { name: `Under ${i}.3`, seconds: 120, effort: true, target: pct(ftp, 0.95), rpm: 90 },
        { name: `Over ${i}.3`, seconds: 60, effort: true, target: pct(ftp, 1.05), rpm: 95 },
        { name: 'Recovery', seconds: 240, effort: false, target: pct(ftp, 0.55), rpm: 85 }
      ]),
      { name: 'Cool down', seconds: 300, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.35), rpm: 80 }
    ], pct(ftp, 0.55), pct(ftp, 1.05))
  },
  {
    id: 'threshold-2x12',
    category: 'threshold',
    name: 'Cruise Threshold 2 × 12',
    tagline: 'Two sustained 12-minute efforts directly at 98–100% FTP.',
    standard: '2 × 12 min @ 99% FTP',
    difficulty: 'Hard',
    build: ftp => wrap([
      { name: 'Warm up', seconds: 540, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.78), rpm: 88 },
      { name: 'Easy', seconds: 120, effort: false, target: pct(ftp, 0.55), rpm: 85 },
      ...repeat(2, i => [
        { name: `Threshold ${i}`, seconds: 720, effort: true, target: pct(ftp, 0.99), rpm: 90 },
        { name: 'Recovery', seconds: 300, effort: false, target: pct(ftp, 0.55), rpm: 85 }
      ]),
      { name: 'Cool down', seconds: 300, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.35), rpm: 80 }
    ], pct(ftp, 0.55), pct(ftp, 0.99))
  },

  // Recovery & Cadence.
  {
    id: 'recovery-30',
    category: 'recovery',
    name: 'Active Recovery Spin',
    tagline: 'Very easy 30-minute Zone 1 flush to promote blood flow between hard days.',
    standard: 'Coggan Z1 (≤55% FTP)',
    difficulty: 'Easy',
    build: ftp => wrap([
      { name: 'Easy spin', seconds: 600, effort: false, target: pct(ftp, 0.42), rpm: 85, cues: [{ offset: 0, text: 'Keep tension light and legs loose.' }] },
      { name: 'Cruise spin', seconds: 900, effort: false, target: pct(ftp, 0.5), rpm: 90 },
      { name: 'Cool down', seconds: 300, effort: false, target: pct(ftp, 0.42), endTarget: pct(ftp, 0.32), rpm: 82 }
    ], pct(ftp, 0.45), pct(ftp, 0.5))
  },
  {
    id: 'cadence-drills',
    category: 'recovery',
    name: 'Cadence & Spin Drills',
    tagline: 'Smooth high-cadence blocks alternating with low-cadence control at easy power.',
    standard: '80–110 rpm efficiency',
    difficulty: 'Easy',
    build: ftp => wrap([
      { name: 'Warm up', seconds: 300, effort: false, target: pct(ftp, 0.45), endTarget: pct(ftp, 0.6), rpm: 85 },
      ...repeat(4, i => [
        { name: `High cadence ${i}`, seconds: 60, effort: false, target: pct(ftp, 0.65), rpm: 108, cues: [{ offset: 0, text: 'Fast feet, zero bounce in the saddle.' }] },
        { name: `Smooth spin ${i}`, seconds: 120, effort: false, target: pct(ftp, 0.55), rpm: 88 }
      ]),
      { name: 'Cool down', seconds: 300, effort: false, target: pct(ftp, 0.5), endTarget: pct(ftp, 0.35), rpm: 80 }
    ], pct(ftp, 0.55), pct(ftp, 0.65))
  }
];
