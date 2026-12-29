export type Target = 'power' | 'resistance' | 'grade';
export type Range = { min: number; max: number; step: number };
export type Capabilities = Partial<Record<Target,Range>>;

export function range(data: DataView): Range | undefined {
  if (data.byteLength < 6) return;
  const min = data.getInt16(0,true), max = data.getInt16(2,true), step = data.getUint16(4,true);
  if (step > 0 && max > min && step <= max - min) return {min,max,step};
}

export function controlPacket(type: Target, target: number, limits: Range, last?: number, powerCap = 300) {
  if (!Number.isFinite(target)) throw Error('Invalid trainer target');
  const {min,max,step} = limits;
  const start = type === 'power' ? Math.max(min,50) : type === 'grade' ? 0 : min;
  const increment = type === 'power' ? 25 : type === 'grade' ? 100 : Math.max(step,(max-min)*.05);
  const safeCap = Math.max(100, Math.min(1200, Math.round(powerCap)));
  const cap = type === 'power' ? Math.min(safeCap,max) : max;
  const ceiling = last === undefined ? start : last + increment;
  const desired = Math.max(min,Math.min(target,cap,ceiling));
  // Round down to a supported setting without overshooting the ceiling.
  const raw = min + Math.floor((desired-min)/step) * step;
  const bytes = type === 'grade' ? [17,0,0,raw & 255,(raw >> 8) & 255,40,51] :
    [type === 'power' ? 5 : 4,raw & 255,(raw >> 8) & 255];
  return {raw,bytes};
}
