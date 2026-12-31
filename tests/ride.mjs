import test from 'node:test';
import assert from 'node:assert/strict';
import { frame, blocks, duration, simulationCsv } from '../src/workout/ride.ts';
test('fixture, effort boundaries and completion',()=>{
  assert.equal(blocks.length,8);
  assert.equal(duration,360);
  assert.deepEqual([119,120,149,150,180,240,300,360,361].map(t=>frame(t,70,130).target),
    [70,130,130,70,130,130,70,0,0]);
  assert.equal(frame(360).left,0);
});
test('three five-second cue windows',()=>{
  const times = Array.from({length:360},(_,t)=>t).filter(t=>frame(t).cue);
  assert.deepEqual(times,[115,116,117,118,119,175,176,177,178,179,235,236,237,238,239]);
});

test('CSV contains one sample per completed second, even after skipped UI ticks', () => {
  const rows = simulationCsv(361).split('\r\n').slice(1);
  assert.equal(rows.length, 360);
  rows.forEach((row, second) => assert.equal(Number(row.split(',')[0]), second));
  assert.equal(rows[120].split(',')[2], '180');
  assert.equal(simulationCsv(2.9).split('\r\n').length, 3);
});

import { RideClock } from '../src/workout/clock.ts';
import { defaults, sample, schedule, skipRemaining, summary } from '../src/workout/ride.ts';

test('fake clock preserves fractional progress across pause, skipped ticks and restart', () => {
  const clock = new RideClock();
  clock.start(1000, 360, 12);
  assert.equal(clock.tick(1125, true).elapsed, 1.5);
  assert.equal(clock.tick(9000).elapsed, 1.5);
  clock.start(10000, 360, 12);
  assert.equal(clock.tick(19875).elapsed, 120);
  assert.deepEqual(clock.tick(41000), { elapsed: 360, finished: true });
  assert.deepEqual(clock.tick(42000), { elapsed: 360, finished: false });
  clock.start(43000, 360, 1);
  assert.equal(clock.tick(43001).elapsed, 0.001);
  clock.reset();
  assert.equal(clock.tick(45000).elapsed, 0);
});

test('custom intervals change targets, cues, total duration and CSV together', () => {
  const plan = schedule({ ...defaults, repeats: 2, effort: 45, recovery: 15, work: 205 });
  assert.equal(plan.duration, 300);
  assert.equal(sample(plan, 164.99).target, 205);
  assert.equal(sample(plan, 165).target, 100);
  assert.match(sample(plan, 175).cue, /effort 2/);
  assert.equal(sample(plan, 300).name, 'Complete');
  const rows = simulationCsv(1000, plan).split('\r\n');
  assert.equal(rows.length, 301);
  assert.equal(rows[181].split(',')[2], '205');
  for (const invalid of [{ repeats: 0 }, { work: 100 }, { easy: -1 }, { effort: 10.5 }, { recovery: NaN }]) {
    assert.throws(() => schedule({ ...defaults, ...invalid }), RangeError);
  }
});

test('faults preserve missing vs zero, source times and rejected targets', () => {
  const plan = schedule({ ...defaults, easy: 0, diagnostics: true });
  assert.equal(sample(plan, 4).watts, 0);
  assert.equal(sample(plan, 5).watts, null);
  assert.equal(sample(plan, 7).powerOffsetMs, 5000);
  assert.equal(sample(plan, 16).cadence, null);
  assert.equal(sample(plan, 17).cadence !== null, true);
  assert.equal(sample(plan, 120).target, 180);
  assert.equal(sample(plan, 120).applied, 0);
  assert.equal(sample(plan, 180).applied, 180);
  const rows = simulationCsv(121, plan).split('\r\n').slice(1).map(row => row.split(','));
  assert.equal(rows[4][1], '0');
  assert.equal(rows[5][1], '');
  assert.equal(rows[12][3], '');
  assert.equal(rows[120][5], '0');
  const stats = summary(plan, 120);
  assert.equal(stats.watts, 0);
  assert.equal(stats.missingPower, 2);
  assert.equal(stats.missingCadence, 5);
  assert.ok(stats.cadence > 78);
  assert.equal(sample(schedule(defaults), 12).cadence !== null, true);
});

import { Decoder as SensorDecoder, ready } from '../src/workout/sensors.ts';
import { analyse, project } from '../src/workout/activity.ts';
import { fit, tcx } from '../src/workout/formats.ts';
import { Decoder as FitDecoder, Stream } from '../src/client/node_modules/@garmin/fitsdk/src/index.js';

const view = (...bytes) => new DataView(Uint8Array.from(bytes).buffer);

test('FTMS decodes optional fields, rejects truncated packets and preserves measured zero', () => {
  const decoder = new SensorDecoder();
  const flags = 4 + 16 + 32 + 64;
  assert.deepEqual(decoder.read('trainer', view(flags,2,16,14,180,0,1,2,3,5,0,0,0,142),0,2105),
    {speed:10,cadence:90,watts:0,hr:142});
  assert.deepEqual(decoder.read('trainer', view(65,0,200),0,2105),{});
  assert.deepEqual(decoder.read('trainer', view(65,0,200,0),0,2105),{watts:200});
  assert.deepEqual(decoder.read('heart', view(1,130,0),0,2105),{hr:130});
  assert.deepEqual(decoder.read('heart', view(4,130),0,2105),{});
  assert.deepEqual(decoder.read('power', view(0,0,44,1),0,2105),{watts:300});
});

test('wheel and crank counters wrap, coasting differs from silence, classic requires both', () => {
  const decoder = new SensorDecoder();
  const first = view(3,255,255,255,255,0,254,255,255,0,254);
  const next = view(3,0,0,0,0,0,2,0,0,0,2);
  assert.deepEqual(decoder.read('rotation',first,0,2105),{});
  assert.deepEqual(decoder.read('rotation',next,1000,2105),{speed:2.105,cadence:60});
  assert.deepEqual(decoder.read('rotation',next,4000,2105),{speed:0,cadence:0});
  assert.equal(ready('Classic',{speed:0,cadence:0},false),true);
  assert.equal(ready('Classic',{watts:200,cadence:90},true),false);
  assert.equal(ready('Classic',{watts:200,speed:7},false),false);
  assert.equal(ready('Smart',{watts:200},false),false);
});

test('packet order, pause offsets, missing readings, score and export interoperability', () => {
  const rows = Array.from({length:10},(_,i)=>({offset:i*1000+(i>=5?2000:0),block:i<5?0:1,target:100}));
  const packets = [{activeMs:3999,values:{watts:45,hr:130}},{activeMs:3999,values:{watts:100,speed:5}},
    {activeMs:4000,values:{watts:0,cadence:80}}];
  project(packets,rows);
  assert.equal(rows[3].watts,100);
  assert.equal(rows[4].watts,0);
  assert.equal(rows[5].watts,undefined);
  const stats = analyse(rows);
  assert.equal(stats.score,50);
  assert.equal(stats.coverage,50);
  assert.equal(stats.watts,50);
  assert.equal(stats.hr,130);
  assert.equal(stats.distance,5);
  const ride = {mode:'Classic',start:Date.UTC(2026,0,1),rows,packets,
    events:[{offset:0,running:true},{offset:5000,running:false},{offset:7000,running:true},{offset:12000,running:false}]};
  const xml = tcx(ride);
  assert.equal(xml.match(/<Trackpoint>/g).length,10);
  assert.equal(xml.match(/<HeartRateBpm>/g).length,1);
  assert.ok(xml.includes('<Watts>0</Watts>'));
  const bytes = fit(ride);
  const decoder = new FitDecoder(Stream.fromByteArray(bytes));
  assert.ok(decoder.checkIntegrity());
  const {messages, errors} = decoder.read();
  assert.deepEqual(errors,[]);
  assert.equal(messages.recordMesgs.length,10);
  assert.equal(messages.recordMesgs[3].heartRate,130);
  assert.equal(messages.recordMesgs[4].power,0);
  assert.equal(messages.recordMesgs[5].power,undefined);
  assert.equal(messages.lapMesgs.length,2);
  assert.equal(messages.sessionMesgs[0].totalTimerTime,10);
  assert.equal(messages.sessionMesgs[0].totalElapsedTime,12);
  assert.equal(messages.sessionMesgs[0].totalDistance,5);
});

import { course, separation, gradeAt } from '../src/workout/course.ts';
import { controlPacket, range } from '../src/workout/control.ts';
import { Distance } from '../src/workout/distance.ts';
import { intervals } from '../src/workout/text-workout.ts';

test('MRC percentages, ERG watts and hard transitions share one editable schedule', () => {
  const data = '[COURSE DATA]\n0 50\n1 80\n1 120\n1.5 120\n[END COURSE DATA]';
  const imported = intervals(data,200,true);
  assert.equal(imported.length,2);
  const plan = schedule({...defaults,imported});
  assert.equal(sample(plan,0).target,100);
  assert.equal(sample(plan,59).target,160);
  assert.equal(sample(plan,60).target,240);
  assert.equal(intervals(data,200,false)[0].target,50);
  assert.throws(()=>intervals('not a workout',200,false));
});

test('messages and cadence follow local block time', () => {
  const imported = [{name:'A',seconds:10,target:100,effort:false},
    {name:'B',seconds:15,target:120,rpm:92,effort:true,cues:[{offset:3,text:'Spin'}]}];
  const plan = schedule({...defaults,imported});
  assert.equal(sample(plan,12).rpmTarget,92);
  assert.equal(sample(plan,13).cue,'Spin');
  assert.equal(sample(plan,18).cue,'');
  imported[1].cues[0].offset = 15;
  assert.throws(()=>schedule({...defaults,imported}));
});

test('distance and elevation reject discontinuities and smooth grades over 30 m', () => {
  assert.ok(Math.abs(separation([0,0],[0,.001])-111.195)<.01);
  const track = course([{distance:0,elevation:20},{distance:0,elevation:20},
    {distance:50,elevation:25},{distance:100,elevation:20}]);
  assert.equal(track.length,100);
  assert.equal(track.ascent,5);
  assert.equal(gradeAt(track,0),10);
  assert.equal(gradeAt(track,50),0);
  assert.equal(gradeAt(track,99),-10);
  assert.equal(gradeAt(course([{distance:0},{distance:40}]),0),null);
  assert.throws(()=>course([{distance:0},{distance:60},{distance:40}]));
  assert.throws(()=>course([{distance:0,elevation:0},{distance:50,elevation:200}]));
  const meter = new Distance();
  assert.equal(meter.add(0,5,'a'),0);
  assert.equal(meter.add(500,7,'a'),3);
  assert.equal(meter.add(3000,7,'a'),0);
  assert.equal(meter.add(4000,7,'b'),0);
  meter.reset();
  assert.equal(meter.add(4500,7,'b'),0);
});

test('FTMS target packets respect start level, step, ramp limits, signed grade and cap', () => {
  const limits = range(view(10,0,244,1,5,0));
  assert.equal(range(view(0,0,20,0,0,0)),undefined);
  assert.deepEqual(controlPacket('power',500,limits).bytes,[5,50,0]);
  assert.equal(controlPacket('power',500,limits,50).raw,75);
  assert.equal(controlPacket('power',500,limits,300).raw,300);
  assert.deepEqual(controlPacket('resistance',128,limits,120).bytes,[4,125,0]);
  assert.deepEqual(controlPacket('grade',-400,{min:-300,max:600,step:1},0).bytes,[17,0,0,212,254,40,51]);
});

test('loop distances in FIT and TCX use integrated meters instead of multiplying display speed', () => {
  const rows = [3, 6, 9, 12].map((meters,t) => ({offset:t*1000,meters,speed:4,block:Math.floor(t/2),target:0}));
  const ride = {mode:'Smart',start:Date.UTC(2026,0,1),rows,packets:[],events:[{offset:0,running:true},{offset:4000,running:false}]};
  const result = new FitDecoder(Stream.fromByteArray(fit(ride))).read();
  assert.deepEqual(result.errors,[]);
  assert.equal(result.messages.sessionMesgs[0].totalDistance,12);
  assert.deepEqual(result.messages.lapMesgs.map(lap => lap.totalDistance),[6,6]);
  assert.match(tcx(ride),/<DistanceMeters>12.00<\/DistanceMeters>/);
});

import { bestRollingPower, calculateFtp, cogganZones, ftpTestSpecs } from '../src/workout/ftp.ts';

test('all global FTP test templates build valid schedules and preserve metadata', () => {
  assert.deepEqual(ftpTestSpecs.map(s => s.id), ['ramp', 'ramp-lite', '20min', '2x8min', '60min']);
  for (const spec of ftpTestSpecs) {
    const workout = spec.build(250);
    assert.equal(workout.ftpTest, spec.id);
    const plan = schedule(workout);
    assert.ok(plan.blocks.length >= 3);
    assert.ok(plan.duration >= 1800 && plan.duration <= 21600);
    assert.equal(plan.ftpTest, spec.id);
  }
});

test('Ramp FTP uses 75% of best 60 s rolling power and excludes missing data', () => {
  const rows = [
    ...Array.from({ length: 60 }, (_, i) => ({ watts: 150, block: 0, offset: i * 1000 })),
    ...Array.from({ length: 60 }, (_, i) => ({ watts: i < 5 ? undefined : 320, block: 1, offset: (60 + i) * 1000 })),
    ...Array.from({ length: 30 }, (_, i) => ({ watts: 120, block: 2, offset: (120 + i) * 1000 }))
  ];
  const best = bestRollingPower(rows, 60, 0.9);
  assert.equal(best?.watts, 320);
  assert.equal(best?.validSeconds, 55);
  const res = calculateFtp('ramp', [], rows);
  assert.equal(res.measuredPower, 320);
  assert.equal(res.estimatedFtp, 240);
  assert.equal(res.coveragePct, 92);
  assert.equal(res.zones.length, 7);

  // Too many gaps (<90% coverage) must return unavailable, never backfill.
  const gappy = Array.from({ length: 60 }, (_, i) => ({ watts: i < 10 ? undefined : 300, block: 0 }));
  assert.equal(bestRollingPower(gappy, 60, 0.9), null);
  assert.equal(calculateFtp('ramp-lite', [], gappy).estimatedFtp, null);

  // Measured zero is valid and must not be treated as missing.
  const zeros = Array.from({ length: 60 }, () => ({ watts: 0, block: 0 }));
  assert.equal(calculateFtp('ramp', [], zeros).estimatedFtp, 0);
});

test('20-min, 2x8-min and 60-min FTP calculations follow standard multipliers', () => {
  const w20 = ftpTestSpecs.find(s => s.id === '20min').build(200);
  const p20 = schedule(w20);
  const rows20 = p20.blocks.flatMap((b, block) =>
    Array.from({ length: b.seconds }, () => ({ block, watts: b.seconds === 1200 && b.effort ? 260 : 120 }))
  );
  const r20 = calculateFtp('20min', p20.blocks, rows20);
  assert.equal(r20.measuredPower, 260);
  assert.equal(r20.estimatedFtp, 247);

  const w8 = ftpTestSpecs.find(s => s.id === '2x8min').build(200);
  const p8 = schedule(w8);
  const effortIdxs = p8.blocks.reduce((acc, b, i) => (b.seconds === 480 && b.name.includes('8-min') ? [...acc, i] : acc), []);
  const rows8 = p8.blocks.flatMap((b, block) =>
    Array.from({ length: b.seconds }, () => ({ block, watts: block === effortIdxs[0] ? 280 : block === effortIdxs[1] ? 260 : 120 }))
  );
  const r8 = calculateFtp('2x8min', p8.blocks, rows8);
  assert.equal(r8.measuredPower, 270);
  assert.equal(r8.estimatedFtp, 243);

  const w60 = ftpTestSpecs.find(s => s.id === '60min').build(200);
  const p60 = schedule(w60);
  const rows60 = p60.blocks.flatMap((b, block) =>
    Array.from({ length: b.seconds }, () => ({ block, watts: b.seconds === 3600 ? 255 : 110 }))
  );
  const r60 = calculateFtp('60min', p60.blocks, rows60);
  assert.equal(r60.measuredPower, 255);
  assert.equal(r60.estimatedFtp, 255);

  // Incomplete 20-min test must not report a fabricated FTP.
  assert.equal(calculateFtp('20min', p20.blocks, rows20.slice(0, 100)).estimatedFtp, null);

  // Coggan zones at 200 W FTP.
  const z = cogganZones(200);
  assert.equal(z[0].maxWatts, 110);
  assert.equal(z[3].minWatts, 181);
  assert.equal(z[3].maxWatts, 210);
  assert.equal(z[6].maxWatts, null);
});

import { blockAccuracyStatus, coachingCue, declineAutoSpeed, isPedallingStopped, normalizedPower, powerZoneColor, RampStopMonitor, rollingAverage, workoutMetrics } from '../src/workout/metrics.ts';
import { workoutCategories, workoutPresets } from '../src/workout/library.ts';

test('NP, IF, TSS and preset workout library stay valid across categories', () => {
  assert.equal(normalizedPower(Array.from({ length: 60 }, () => 200)), 200);
  const steady = workoutMetrics([{ name: 'Steady', seconds: 3600, target: 200, effort: true }], 200);
  assert.equal(steady.np, 200);
  assert.equal(steady.intensityFactor, 1);
  assert.equal(steady.tss, 100);

  assert.equal(workoutCategories.length, 7);
  for (const preset of workoutPresets) {
    const plan = schedule(preset.build(220));
    const m = workoutMetrics(plan.blocks, 220);
    assert.ok(m.duration > 0 && m.intensityFactor > 0 && m.tss > 0, `Invalid metrics for ${preset.id}`);
  }
});

test('auto-pause and Ramp FTP auto-stop behave deterministically', () => {
  assert.equal(isPedallingStopped(0, 0, 0), true);
  assert.equal(isPedallingStopped(85, 8, 180), false);
  assert.equal(isPedallingStopped(undefined, undefined, undefined), false);

  const monitor = new RampStopMonitor(10, 0.8);
  // Warmup (blockIndex < 2) must never trigger auto-stop.
  assert.equal(monitor.update({ blockIndex: 0, targetWatts: 100, actualWatts: 0, cadence: 0, dtSeconds: 15 }).triggered, false);
  // Active ramp step below 80% target counts down and triggers at 10 s.
  assert.equal(monitor.update({ blockIndex: 3, targetWatts: 250, actualWatts: 180, cadence: 75, dtSeconds: 5 }).failing, true);
  assert.equal(monitor.update({ blockIndex: 3, targetWatts: 250, actualWatts: 180, cadence: 75, dtSeconds: 5 }).triggered, true);
  // Recovering above target reduces counter.
  monitor.reset();
  monitor.update({ blockIndex: 3, targetWatts: 250, actualWatts: 180, cadence: 75, dtSeconds: 4 });
  assert.equal(monitor.update({ blockIndex: 3, targetWatts: 250, actualWatts: 245, cadence: 90, dtSeconds: 3 }).failing, false);
});

test('coaching cues respect ±5% / ±5W power and ±5 rpm cadence tolerances, decline adds auto-speed', () => {
  // At 80 W, tolerance is ±5 W (75..85 W on target).
  assert.equal(coachingCue({ targetWatts: 80, actualWatts: 84, actualCadence: 85 }).kind, 'ok');
  assert.equal(coachingCue({ targetWatts: 80, actualWatts: 74, actualCadence: 85 }).direction, 'up');
  assert.equal(coachingCue({ targetWatts: 80, actualWatts: 87, actualCadence: 85 }).direction, 'down');
  // Cadence warnings when power is on target.
  assert.equal(coachingCue({ targetWatts: 200, actualWatts: 200, targetCadence: 90, actualCadence: 80 }).kind, 'cadence');
  assert.equal(coachingCue({ targetWatts: 200, actualWatts: 200, targetCadence: 90, actualCadence: 100 }).direction, 'down');
  // Decline coasting speed boost.
  assert.equal(declineAutoSpeed(0, 5), 5);
  assert.ok(declineAutoSpeed(-5, 3) > 8);
});

test('power smoothing, zone colors, block accuracy and clock seek stay exact', () => {
  assert.equal(rollingAverage([100, null, 200], 3), 150);
  assert.equal(rollingAverage([0, 0, 0], 3), 0);
  assert.equal(rollingAverage([null, null], 3), null);

  assert.equal(powerZoneColor(100, 200), '#a6b4ba'); // Z1
  assert.equal(powerZoneColor(140, 200), '#56b9ce'); // Z2
  assert.equal(powerZoneColor(200, 200), '#facc15'); // Z4
  assert.equal(powerZoneColor(320, 200), '#c084fc'); // Z7
  assert.equal(powerZoneColor(null, 200), '#f4f7f5');

  assert.equal(blockAccuracyStatus(2, 2), 'pending');
  assert.equal(blockAccuracyStatus(8, 10), 'hit');
  assert.equal(blockAccuracyStatus(5, 10), 'miss');

  const clock = new RideClock();
  clock.start(1000, 300, 1);
  clock.seek(120, 2000, 300, 1);
  assert.equal(clock.tick(2500).elapsed, 120.5);
  clock.setLimit(330);
  assert.equal(clock.tick(330000).finished, true);
});

import { aerobicDrift, hrRecovery, powerCurve, timeInZones } from '../src/workout/analysis.ts';
import { recommendNextWorkout } from '../src/workout/planner.ts';
import { reverseRoute, trimRoute } from '../src/workout/course.ts';

test('M4 deep analysis computes power curve, zones, aerobic drift guardrails and HR recovery', () => {
  const short = Array.from({ length: 120 }, (_, i) => ({ watts: i < 10 ? 400 : 200, hr: 160 - Math.floor(i / 2) }));
  const pc = powerCurve(short);
  assert.equal(pc[0].watts, 400); // 5s
  assert.equal(pc[1].watts, 233); // 1m (10*400 + 50*200)/60 = 233.3
  assert.equal(pc[2].watts, null); // 5m unavailable

  const zones = timeInZones([{ watts: 100 }, { watts: 200 }, { watts: undefined }], 200);
  assert.equal(zones[0].pct, 50); // Z1
  assert.equal(zones[3].pct, 50); // Z4
  assert.equal(hrRecovery(short, 60), 30);

  // Under 20 min => unavailable drift.
  assert.equal(aerobicDrift(short).driftPct, null);
  // 20 min steady 180 W, 135 -> 150 bpm => +10% drift.
  const longRide = Array.from({ length: 1200 }, (_, i) => ({ watts: 180, hr: i < 600 ? 135 : 150 }));
  assert.equal(aerobicDrift(longRide).driftPct, 10);
});

test('M6 route reverse/trim and M8 adaptive planner rules stay deterministic', () => {
  const base = course([{ distance: 0, elevation: 10 }, { distance: 100, elevation: 20 }, { distance: 200, elevation: 20 }]);
  const rev = reverseRoute(base);
  assert.equal(rev.length, 200);
  assert.equal(rev.points[0].elevation, 20);
  const trimmed = trimRoute(base, 50, 150);
  assert.equal(trimmed.length, 100);
  assert.equal(trimmed.points[0].elevation, 15);

  // Sensor dropout (<75% coverage) must never cause a recovery downgrade.
  const dropout = recommendNextWorkout([
    { startMs: 1, durationSeconds: 1800, scorePct: 40, coveragePct: 40, completionPct: 100, simulated: false },
    { startMs: 2, durationSeconds: 1800, scorePct: 40, coveragePct: 40, completionPct: 100, simulated: false }
  ]);
  assert.equal(dropout.category, 'endurance');

  // Two strong real rides => +2% progression.
  const strong = recommendNextWorkout([
    { startMs: 10, durationSeconds: 1800, scorePct: 92, coveragePct: 98, completionPct: 100, simulated: false },
    { startMs: 20, durationSeconds: 1800, scorePct: 90, coveragePct: 96, completionPct: 98, simulated: false }
  ]);
  assert.equal(strong.intensityAdjustmentPct, 2);
});

test('ramp FTP ignores warmup and cooldown and needs a full step', () => {
  for (const spec of ftpTestSpecs.slice(0, 2)) {
    const { blocks } = schedule(spec.build(200));
    const minute = (block, watts) => Array.from({length:60}, () => ({block, watts}));
    const warm = minute(0, 500);
    const step = minute(1, 200);
    assert.equal(calculateFtp(spec.id, blocks, [...warm, ...step.slice(1)]).estimatedFtp, null);
    assert.equal(calculateFtp(spec.id, blocks, [...warm, ...step, ...minute(blocks.length-1, 600)]).estimatedFtp, 150);
  }
});

test('skip trims remaining time without adding skipped seconds or future cues', () => {
  const plan = schedule({...defaults, imported: [
    {name:'Rise', seconds:11, target:100, endTarget:200, effort:false, cues:[{offset:8,text:'later'}]},
    {name:'Work', seconds:60, target:300, effort:true}
  ]});
  const shortened = schedule({...defaults, imported:skipRemaining(plan, 5.2)});
  assert.equal(shortened.duration, 65);
  assert.equal(sample(shortened, 4).target, 140);
  assert.equal(sample(shortened, 5).target, 300);
  assert.equal(skipRemaining(plan, 0).length, 1);
  assert.equal(skipRemaining(plan, 11), null);
});

test('configurable ERG power cap respects trainer limit and keeps 300 W default', () => {
  const limits = { min: 0, max: 1000, step: 5 };
  assert.equal(controlPacket('power', 500, limits, 300).raw, 300);
  assert.equal(controlPacket('power', 500, limits, 300, 450).raw, 325);
  assert.equal(controlPacket('power', 500, limits, 440, 450).raw, 450);
  assert.equal(controlPacket('power', 1500, limits, 990, 1200).raw, 1000);
});

import { buildSyncDelta, mergeByUpdatedAt, stableChecksum } from '../src/workout/sync.ts';

test('offline-first sync merges deterministically, preserves conflicts and propagates deletions', () => {
  const local = [
    { id: 'a', updatedAt: 1000, title: 'Old' },
    { id: 'b', updatedAt: 5000, title: 'Local newer' },
    { id: 'c', updatedAt: 10000, title: 'Conflict local' }
  ];
  const remote = [
    { id: 'a', updatedAt: 2000, title: 'Remote newer', deleted: true },
    { id: 'b', updatedAt: 3000, title: 'Remote older' },
    { id: 'c', updatedAt: 15000, title: 'Conflict remote' },
    { id: 'd', updatedAt: 8000, title: 'Remote only' }
  ];
  const result = mergeByUpdatedAt(local, remote, true);
  assert.equal(result.merged.find(x => x.id === 'a')?.deleted, true);
  assert.equal(result.merged.find(x => x.id === 'b')?.title, 'Local newer');
  assert.equal(result.merged.find(x => x.id === 'd')?.title, 'Remote only');
  assert.ok(result.conflicts.some(c => c.id === 'c'));

  assert.deepEqual(buildSyncDelta(local, 4000).map(x => x.id), ['b', 'c']);
  assert.equal(stableChecksum('rideos'), stableChecksum('rideos'));
  assert.notEqual(stableChecksum('rideos-1'), stableChecksum('rideos-2'));
});

import { blocksFromFitSteps } from '../src/workout/fit-workout.ts';
import { workoutDifficulty } from '../src/workout/metrics.ts';

test('FIT workout converter handles watts, zones, repeats and difficulty classification', () => {
  const blocks = blocksFromFitSteps([
    { wktStepName: 'Warmup', durationType: 'time', durationValue: 300000, intensity: 'warmup' },
    { wktStepName: 'On', durationType: 'time', durationValue: 60000, customTargetPowerLow: 1200, customTargetPowerHigh: 1240, intensity: 'active' },
    { wktStepName: 'Off', durationType: 'time', durationValue: 60000, targetPowerZone: 1, intensity: 'rest' },
    { durationType: 'repeatUntilStepsCmplt', durationStep: 1, repeatSteps: 3 }
  ], 200);
  assert.equal(blocks.length, 7);
  assert.equal(blocks[0].seconds, 300);
  assert.equal(blocks[1].target, 220); // ((1200-1000) + (1240-1000))/2
  assert.equal(blocks[2].target, 90);  // Z1 45% of 200
  assert.equal(workoutDifficulty(0.55, 20), 'Easy');
  assert.equal(workoutDifficulty(0.75, 50), 'Moderate');
  assert.equal(workoutDifficulty(0.9, 60), 'Hard');
  assert.equal(workoutDifficulty(1.0, 90), 'Severe');
});

import { cadenceConsistency, compareDelta, personalRecords, trainingSummary } from '../src/workout/analysis.ts';

test('Phase 4 analytics compute cadence consistency, PRs excluding simulator, summaries and deltas', () => {
  const steadyCad = Array.from({ length: 20 }, () => ({ cadence: 90, watts: 220, speed: 9 }));
  assert.equal(cadenceConsistency(steadyCad), 100);
  const uneven = Array.from({ length: 20 }, (_, i) => ({ cadence: i % 2 === 0 ? 60 : 120 }));
  assert.ok(cadenceConsistency(uneven) < 75);

  const prs = personalRecords([
    { simulated: true, rows: Array.from({ length: 60 }, () => ({ watts: 999 })) },
    { simulated: false, rows: Array.from({ length: 60 }, () => ({ watts: 310 })) }
  ]);
  assert.equal(prs[0].watts, 310); // ignores simulator 999 W
  assert.equal(prs[1].watts, 310);

  const now = Date.UTC(2026, 11, 29);
  const sum = trainingSummary([
    { start: now - 86400000, rows: steadyCad },
    { start: now - 10 * 86400000, rows: steadyCad }
  ], 7, now);
  assert.equal(sum.rides, 1);
  assert.equal(sum.seconds, 20);
  assert.equal(compareDelta(220, 205), 15);
  assert.equal(compareDelta(null, 205), null);
});

import { computeBadges, weeklyGoalProgress } from '../src/workout/motivation.ts';

test('Phase 5 badges and weekly goals exclude simulator rides', () => {
  const now = Date.UTC(2026, 11, 29);
  const rides = [
    { start: now - 86400000, seconds: 3600, workKj: 600, simulated: false },
    { start: now - 86400000, seconds: 7200, workKj: 2000, simulated: true }
  ];
  const badges = computeBadges(rides, 3);
  assert.equal(badges.find(b => b.id === 'first-ride')?.unlocked, true);
  assert.equal(badges.find(b => b.id === 'streak-3')?.unlocked, true);
  assert.equal(badges.find(b => b.id === 'hour-club')?.unlocked, true);
  assert.equal(badges.find(b => b.id === 'kj-1000')?.unlocked, false); // ignores 2000 kJ sim ride

  const goal = weeklyGoalProgress(rides, 120, now);
  assert.equal(goal.completedMinutes, 60);
  assert.equal(goal.pct, 50);
  assert.equal(goal.reached, false);
});

import { computeFitness } from '../src/workout/fitness.ts';

test('Priority 5 CTL/ATL/TSB fitness model tracks load accurately', () => {
  const now = Date.UTC(2026, 11, 29);
  const daily = [{ date: '2026-12-29', tss: 100 }];
  const snap = computeFitness(daily, 42, now);
  assert.ok(snap.atl > snap.ctl);
  assert.ok(snap.tsb <= 0);
  assert.equal(snap.series.length, 42);
  assert.equal(computeFitness([], 42, now).ctl, 0);
  assert.equal(computeFitness([], 42, now).formLabel, 'Optimal');
});

import { parseIntervalsEvents } from '../src/workout/intervals.ts';

test('0.24.0 Intervals.icu planned workout parser converts %FTP, ramps and repeats', () => {
  const drafts = parseIntervalsEvents([
    {
      id: 42,
      start_date_local: '2026-12-30T07:00:00',
      name: 'Sweet Spot 2x10',
      type: 'VirtualRide',
      category: 'WORKOUT',
      workout_doc: {
        steps: [
          { duration: 600, power: { start: 50, end: 70, units: '%ftp' }, text: 'Warmup' },
          { reps: 2, steps: [
            { duration: 600, power: { value: 90, units: '%ftp' }, cadence: { value: 90 }, text: 'SS' },
            { duration: 300, power: { value: 55, units: '%ftp' }, text: 'Easy' }
          ]}
        ]
      }
    },
    { id: 99, start_date_local: '2026-12-30T09:00:00', name: 'Run', type: 'Run', category: 'WORKOUT' },
    { id: 100, start_date_local: '2026-12-31T08:00:00', name: 'Note', type: 'Ride', category: 'NOTE' }
  ], 200);

  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].id, 'intervals-42');
  assert.equal(drafts[0].date, '2026-12-30');
  const blocks = drafts[0].workout.imported;
  assert.equal(blocks.length, 5);
  assert.equal(blocks[0].target, 100);
  assert.equal(blocks[0].endTarget, 140);
  assert.equal(blocks[1].target, 180);
  assert.equal(blocks[1].rpm, 90);
  assert.equal(blocks[1].effort, true);
  assert.equal(blocks[2].target, 110);
  assert.equal(blocks[2].effort, false);
});

import { scaleWorkoutIntensity, proposeAdaptiveSlot } from '../src/workout/planner.ts';

test('0.25.0 adaptive scaling clamps watts, preserves zero and respects locked days', () => {
  const base = {
    repeats: 3, effort: 30, recovery: 30, easy: 100, work: 200, diagnostics: false,
    imported: [
      { name: 'Rest', seconds: 60, effort: false, target: 0 },
      { name: 'Ramp', seconds: 300, effort: true, target: 100, endTarget: 200 }
    ]
  };
  const up = scaleWorkoutIntensity(base, 5);
  assert.equal(up.imported[0].target, 0);
  assert.equal(up.imported[1].target, 105);
  assert.equal(up.imported[1].endTarget, 210);

  const down = scaleWorkoutIntensity(base, -10);
  assert.equal(down.imported[1].target, 90);
  assert.equal(down.imported[1].endTarget, 180);

  const locked = new Set(['2026-12-29', '2026-12-30']);
  assert.equal(proposeAdaptiveSlot('2026-12-29', locked, 7), '2026-12-31');
  assert.equal(proposeAdaptiveSlot('2026-12-29', new Set(['2026-12-29']), 1), null);
});

import { ascentBetween } from '../src/workout/course.ts';

test('0.26.0 ascentBetween computes positive climb across partial routes, descents and loops', () => {
  const rt = course([
    { distance: 0, elevation: 100 },
    { distance: 100, elevation: 110 },
    { distance: 200, elevation: 102 },
    { distance: 300, elevation: 117 }
  ]);
  assert.equal(Math.round(ascentBetween(rt, 0, 100)), 10);
  assert.equal(Math.round(ascentBetween(rt, 100, 200)), 0);
  assert.equal(Math.round(ascentBetween(rt, 0, 300)), 25);
  assert.equal(Math.round(ascentBetween(rt, 0, 400)), 35); // 1 full loop + first 100 m climb

  const flatNoElev = course([{ distance: 0 }, { distance: 100 }]);
  assert.equal(ascentBetween(flatNoElev, 0, 100), null);

  const now = Date.UTC(2026, 11, 29);
  const sum = trainingSummary([
    { start: now - 1000, rows: [{ watts: 200 }], routeMeters: 12500, elevationGainM: 320 },
    { start: now - 2000, rows: [{ watts: 150 }], routeMeters: 5000, elevationGainM: 80 }
  ], 7, now);
  assert.equal(sum.distanceKm, 17.5);
  assert.equal(sum.elevationM, 400);
});

import { positionAt } from '../src/workout/course.ts';

test('0.27.0 Strava-compatible GPS & altitude export round-trips in TCX and FIT', async () => {
  const rt = course([
    { distance: 0, elevation: 100, lat: 12.9716, lon: 77.5946 },
    { distance: 100, elevation: 118, lat: 12.9725, lon: 77.5955 }
  ]);
  const mid = positionAt(rt, 50);
  assert.equal(Math.round(mid.elevation), 109);
  assert.ok(Math.abs(mid.lat - 12.97205) < 0.0001);
  assert.ok(Math.abs(mid.lon - 77.59505) < 0.0001);

  const ride = {
    id: 'geo-test-1',
    mode: 'Smart',
    style: 'Route',
    start: Date.UTC(2026, 11, 29, 8, 0, 0),
    blocks: [{ name: 'Loop 1', seconds: 2, target: 0, effort: false }],
    rows: [
      { offset: 0, block: 0, target: 0, meters: 0, speed: 5, watts: 200, lat: 12.9716, lon: 77.5946, elevation: 100 },
      { offset: 1000, block: 0, target: 0, meters: 50, speed: 5, watts: 220, lat: mid.lat, lon: mid.lon, elevation: mid.elevation }
    ],
    packets: [],
    events: [{ offset: 0, active: 0, running: true }, { offset: 2000, active: 2, running: false }]
  };

  const tcxXml = tcx(ride);
  assert.ok(tcxXml.includes('<LatitudeDegrees>12.971600</LatitudeDegrees>'));
  assert.ok(tcxXml.includes('<LongitudeDegrees>77.594600</LongitudeDegrees>'));
  assert.ok(tcxXml.includes('<AltitudeMeters>100.0</AltitudeMeters>'));

  const fitBytes = fit(ride);
  const { Decoder: FitDecoder, Stream } = await import('../src/client/node_modules/@garmin/fitsdk/src/index.js');
  const { messages, errors } = new FitDecoder(Stream.fromByteArray(fitBytes)).read();
  assert.equal(errors.length, 0);
  assert.equal(messages.recordMesgs.length, 2);
  assert.ok(Math.abs(messages.recordMesgs[0].altitude - 100) < 0.5);
  assert.ok(Math.abs((messages.recordMesgs[0].positionLat * 180) / 2147483648 - 12.9716) < 0.0001);
  assert.ok(Math.abs((messages.recordMesgs[0].positionLong * 180) / 2147483648 - 77.5946) < 0.0001);

  assert.throws(() => tcx({ ...ride, mode: 'Simulator' }), /Simulated/);
  assert.throws(() => fit({ ...ride, mode: 'Simulator' }), /Simulated/);
});

import { ridingProfile } from '../src/workout/course.ts';
import { RouteDistance, routeStopped } from '../src/workout/distance.ts';

test('noisy climb keeps its direction and endpoints', () => {
  const raw = course(Array.from({length:101},(_,i)=>({distance:i*10,elevation:i*.5+10*Math.sin(i/2)})));
  const filtered = ridingProfile(raw);
  assert.ok(gradeAt(raw,60)<0);
  for(let d=200; d<=800; d+=10) assert.ok(gradeAt(filtered,d)>3);
  assert.equal(filtered.length,raw.length);
  assert.ok(Math.abs(filtered.points.at(-1).elevation-raw.points.at(-1).elevation)<1e-8);
});

test('route coasts on measured zero and breaks integration across silence or source changes', () => {
  const d = new RouteDistance();
  d.step(0,5,'a',-5,80,100);
  assert.ok(d.step(500,0,'a',-5,0,0)>2.5);
  assert.equal(routeStopped(d.speed,0,0),false);
  assert.equal(routeStopped(0,0,0),true);
  assert.equal(routeStopped(undefined,0,0),false);
  assert.equal(routeStopped(0,0,50),false);
  assert.equal(d.step(2600,0,'a',-5,0,0),0);
  assert.equal(d.step(2700,5,'b',-5,0,0),0);
  assert.equal(d.step(2800,0,'b',-5,undefined,undefined),.25);
  d.reset();
  assert.equal(d.step(2900,0,'b',-5,0,0),0);
});

test('clean climbs and tracks without elevation stay untouched', () => {
  for (const r of [course([{distance:0,elevation:0},{distance:500,elevation:110}]),
                   course([{distance:0},{distance:500}])]) assert.equal(ridingProfile(r),r);
});

import { RidePower } from '../src/workout/metrics.ts';

test('full ride power matches projected seconds beyond the graph window, including zero and gaps', () => {
  const power = new RidePower();
  assert.equal(power.average, null);
  power.add(10, 70);
  power.add(999, 300);
  power.add(1000, 0);
  power.add(99010, 60);
  assert.equal(power.average, 120);
  assert.equal(power.recent(100).length, 90);
  assert.deepEqual(power.recent(100, 3), [null, null, 60]);
  assert.deepEqual(power.recent(3), [300, 0, null]);
});
import { PowerMotion } from '../src/workout/distance.ts';
import { routeFeatures, cornerSpeed, riderLean } from '../src/workout/road-view.ts';

test('road speed responds to mass, position, turns and power sampling', () => {
  function run(grade,kg=70,area=.32,interval=1000,limit=Infinity) {
    const bike = new PowerMotion();
    let meters = 0;
    for(let t=0;t<=60000;t+=interval)
      meters += bike.step(t,'a',180,grade,kg,9,limit,area);
    return meters;
  }
  assert.ok(Math.abs(run(5)-run(5,70,.32,250)) < .01);
  assert.ok(run(7,60)>run(7,90));
  assert.ok(run(0,70,.27)>run(0,70,.44));
  assert.ok(run(-6)>run(-6,70,.32,500,5));
});

test('coasting needs an initial effort and measured zeros, gaps break motion', () => {
  const bike = new PowerMotion();
  const step = (t,w,g=-7,id='a') => bike.step(t,id,w,g,70,9);
  step(0,0);
  assert.equal(step(1000,0),0);
  step(2000,180);
  step(3000,0);
  const rolling = bike.speed;
  assert.ok(step(4000,0)>0 && bike.speed>rolling);
  step(5000,0,12);
  assert.ok(bike.speed<rolling);
  assert.equal(step(8000,0),0);
  assert.equal(bike.speed,0);
  step(9000,180);
  assert.equal(step(9500,180,0,'b'),0);
  bike.reset();
  assert.equal(bike.speed,undefined);
  assert.equal(step(10000,180),0);
});

test('north to east turn, lean, braking and summit are distance based', () => {
  const points = Array.from({length:31},(_,i)=>({distance:i*10,
    elevation:Math.min(15,i),lat:Math.min(i,15)/11000,lon:Math.max(0,i-15)/11000}));
  const {turns,climbs} = routeFeatures(course(points));
  assert.equal(turns.length,1);
  assert.equal(turns[0].at,150);
  assert.ok(riderLean(turns[0],150,6)>0);
  assert.equal(riderLean(turns[0],150,0),0);
  assert.ok(cornerSpeed(turns[0],100)>cornerSpeed(turns[0],150));
  assert.equal(climbs.length,1);
  assert.ok(climbs[0].rise>=14);
  assert.deepEqual(routeFeatures(course(points.map(({distance})=>({distance})))),{turns:[],climbs:[]});
});

import { descentTarget } from '../src/workout/course.ts';

test('FE-C anticipates a valley while preserving the real road and the climb', () => {
  const route=course([{distance:0,elevation:20},{distance:200,elevation:0},{distance:400,elevation:20}]);
  assert.equal(descentTarget(route,0,10,-10),-10);
  assert.equal(descentTarget(route,170,10,-10),-2);
  assert.equal(descentTarget(route,190,10,-10),0);
  assert.equal(descentTarget(route,170,0,-10),-10);
  assert.equal(descentTarget(route,220,10,10),10);
  assert.equal(gradeAt(route,170),-10);
});

import { archiveChunks, archiveId, backupParts, rideDirectory } from '../src/workout/archive.ts';

test('archive file names never use an imported path or route title', () => {
  assert.equal(rideDirectory('abc-123',Date.UTC(2026,11,31)), 'Historical rides/2026/2026-12-31-abc-123');
  assert.match(archiveId('../../outside/folder'), /^_[a-f0-9]+$/);
  assert.notEqual(archiveId('a/b'),archiveId('a.b'));
});

test('archive transfers preserve Unicode, zeros, packet order and the existing backup schema', () => {
  const text='x'.repeat(128*1024-1)+'🚴'+'y'.repeat(350000);
  const chunks=[...archiveChunks([text])];
  assert.equal(chunks.map(c=>Buffer.from(c.text).toString()).join(''),text);
  assert.ok(chunks.every(c=>c.text.length<=128*1024));
  assert.deepEqual(chunks.map(c=>c.last),[false,false,false,true]);
  const sections={history:[{id:'one',packets:[{elapsedMs:122,values:{watts:0}},{elapsedMs:123,values:{}}]}],
    routes:[{name:text}],scheduled:[],templates:[]};
  const exportedAt='2026-12-31T01:00:00.000Z';
  const raw=[...archiveChunks(backupParts(sections,exportedAt))].map(c=>c.text).join('');
  assert.deepEqual(JSON.parse(raw),{schema:'rideos-backup-v1',exportedAt,...sections});
});
