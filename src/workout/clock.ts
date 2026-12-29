// The caller supplies a monotonic clock. Each run has exactly one terminal tick.
export class RideClock {
  private anchor: number | null = null;
  private base = 0;
  private speed = 1;
  private limit = 0;

  start(now: number, seconds: number, speed: 1 | 12) {
    if (this.anchor !== null) return;
    this.limit = seconds * 1000;
    if (this.base >= this.limit) this.base = 0;
    this.speed = speed;
    this.anchor = now;
  }

  tick(now: number, pause = false) {
    if (this.anchor === null) return { elapsed: this.base / 1000, finished: false };
    const ms = Math.min(this.limit, this.base + Math.max(0, now - this.anchor) * this.speed);
    const finished = ms === this.limit;
    if (pause || finished) {
      this.anchor = null;
      this.base = ms;
    }
    return { elapsed: ms / 1000, finished };
  }

  reset() {
    this.anchor = null;
    this.base = 0;
  }

  /** Jump cleanly to a specific active second (e.g. Skip block / Skip warmup). */
  seek(seconds: number, now: number, limitSeconds: number, speed: 1 | 12) {
    this.limit = limitSeconds * 1000;
    this.base = Math.max(0, Math.min(this.limit, seconds * 1000));
    this.speed = speed;
    if (this.anchor !== null) this.anchor = now;
  }

  /** Update total duration limit when extending a block mid-ride (+30s). */
  setLimit(limitSeconds: number) {
    this.limit = limitSeconds * 1000;
  }
}
