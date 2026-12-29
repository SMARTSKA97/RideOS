import { intervals } from '@workout/text-workout';
import { defaults, schedule, type Block, type Workout } from '@workout/ride';

export function importWorkout(xml: string, ftp: number, filename = 'workout.zwo'): Workout {
  if (!Number.isInteger(ftp) || ftp < 30 || ftp > 800) throw Error('Enter FTP from 30 to 800 watts.');
  if (/\.(mrc|erg)$/i.test(filename)) {
    const result = {...defaults, imported: intervals(xml,ftp,/\.mrc$/i.test(filename))};
    schedule(result);
    return result;
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error('External entities are unsupported.');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const workout = doc.querySelector('workout_file > workout');
  if (!workout || doc.querySelector('parsererror')) throw Error('Choose a valid cycling ZWO file.');
  if (doc.querySelector('sportType')?.textContent?.trim().toLowerCase() === 'run') throw Error('Cycling workouts only.');
  const blocks: Block[] = [];
  const messages: {offset: number; text: string}[] = [];
  let time = 0;
  const cue = (node: Element, base: number) => {
    const offset = Number(node.getAttribute('timeoffset') ?? 0);
    const text = node.getAttribute('message')?.trim() ?? '';
    if (!Number.isInteger(offset) || offset < 0 || !text || messages.length >= 500) throw Error('Invalid or excessive text cues.');
    messages.push({offset:base + offset,text});
  };
  for (const el of Array.from(workout.children)) {
    for (const child of Array.from(el.children)) if (child.tagName === 'textevent') cue(child,time);
    const field = (key: string) => {
      const s = el.getAttribute(key);
      if (!s || !/^(?:\d+\.?\d*|\.\d+)$/.test(s)) throw Error('Invalid ' + key);
      return Number(s);
    };
    const power = (key: string) => Math.round(field(key) * ftp);
    const add = (name: string, seconds: number, target: number, endTarget?: number) => {
      if (blocks.length >= 500) throw Error('Maximum 500 intervals.');
      const key = name === 'Recovery' && el.hasAttribute('CadenceResting') ? 'CadenceResting' : 'Cadence';
      const rpm = el.hasAttribute(key) ? field(key) || undefined : undefined;
      blocks.push({name, seconds, target, endTarget, rpm, effort: target >= ftp * .8});
      time += seconds;
    };
    switch (el.tagName) {
      case 'IntervalsT': {
        const count = field('Repeat');
        if (!Number.isInteger(count) || count < 1 || count > 250) throw Error('Invalid repeat count.');
        for (let i = 1; i <= count; i++) {
          add('Effort ' + i, field('OnDuration'), power('OnPower'));
          add('Recovery', field('OffDuration'), power('OffPower'));
        }
        break;
      }
      case 'Warmup': case 'Cooldown': case 'Ramp':
        add(el.tagName, field('Duration'), power('PowerLow'), power('PowerHigh'));
        break;
      case 'SteadyState': add('Steady', field('Duration'), power('Power')); break;
      case 'FreeRide': add('Free ride', field('Duration'), 0); break;
      case 'textevent': cue(el,0); break;
      default: throw Error('Unsupported ZWO block: ' + el.tagName);
    }
  }
  let base = 0;
  if (messages.some(c => c.offset >= time)) throw Error('A message is outside the workout.');
  for (const [i,b] of blocks.entries()) {
    const cues = messages.filter(c => c.offset >= base && c.offset < base + b.seconds)
      .map(c => ({...c, offset:c.offset-base}));
    blocks[i] = {...b,cues};
    base += b.seconds;
  }
  const result = {...defaults, imported: blocks};
  schedule(result);
  return result;
}
