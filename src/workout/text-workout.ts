import type { Block } from './ride';

export function intervals(text: string, ftp: number, percent: boolean): Block[] {
  const data = text.match(/\[COURSE DATA\]([\s\S]*?)\[END COURSE DATA\]/i);
  if (!data) throw Error('Missing ERG or MRC course data.');
  const values = data[1].trim().split(/\r?\n/).filter(s => s.trim()).map(line => {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 2 || parts.some(n => !/^\d+(\.\d+)?$/.test(n))) throw Error('Expected minutes and power in each row.');
    return { t: Math.round(+parts[0] * 60), w: Math.round(+parts[1] * (percent ? ftp / 100 : 1)) };
  });
  if (values[0]?.t !== 0) throw Error('Workout must start at zero minutes.');
  const blocks: Block[] = [];
  for (let i = 1; i < values.length; i++) {
    const a = values[i-1], b = values[i];
    if (a.t === b.t) continue;
    blocks.push({ name:a.w === b.w ? 'Steady' : 'Ramp', seconds:b.t-a.t, target:a.w,
      endTarget:b.w === a.w ? undefined : b.w, effort:Math.max(a.w,b.w) >= ftp * .8 });
  }
  return blocks;
}
