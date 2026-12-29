// Integrate only consecutive speed samples within the same uninterrupted source.
export class Distance {
  private previous?: { at: number; speed: number; source: string };
  reset() { this.previous = undefined; }
  add(at: number, speed: number, source: string) {
    const prev = this.previous;
    this.previous = {at,speed,source};
    if (!prev || prev.source !== source || at <= prev.at || at - prev.at > 2000) return 0;
    return (speed + prev.speed) / 2 * (at - prev.at) / 1000;
  }
}
