/** Time-weight within a single active second. No sample crosses a silent bucket.
 * The first observation represents the start of its bucket. Later readings
 * replace it from their own timestamp, including same-time corrections. */
export class SecondAverage {
  private start = -1;
  private first = 0;
  private last = 0;
  private value = 0;
  private area = 0;

  add(ms: number, value: number) {
    const start = Math.floor(ms / 1000) * 1000;
    if (start !== this.start) {
      this.start = start;
      this.first = ms;
      this.last = ms;
      this.area = 0;
    }
    if (ms === this.first) this.area = value * (ms - start);
    else this.area += this.value * (ms - this.last);
    this.last = ms;
    this.value = value;
    return (this.area + value * (start + 1000 - ms)) / 1000;
  }
}
