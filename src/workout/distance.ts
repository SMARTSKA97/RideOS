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

/** Virtual motion is separate from measured wheel speed and requires consecutive packets. */
export class RouteDistance extends Distance {
  private sample?: { at: number; source: string; speed: number };
  override reset() {
    super.reset();
    this.sample = undefined;
  }
  get speed() { return this.sample?.speed; }

  step(at: number, wheel: number, source: string, grade: number, cadence?: number, watts?: number) {
    const prev = this.sample;
    const dt = prev ? (at - prev.at) / 1000 : 0;
    let speed = wheel;
    if (prev && prev.source === source && dt > 0 && dt <= 2 && prev.speed > 0 &&
        cadence === 0 && (watts ?? 0) <= 0) {
      // Gravity, rolling resistance and aerodynamic drag in m/s².
      const acceleration = -9.81 * (grade / 100 + .005) - .003 * prev.speed ** 2;
      speed = Math.max(wheel, Math.min(20, prev.speed + acceleration * dt));
    }
    this.sample = { at, source, speed };
    return super.add(at, speed, source);
  }
}

export function routeStopped(speed?: number, cadence?: number, watts?: number) {
  return speed !== undefined && speed < .5 / 3.6 && cadence !== undefined && cadence < 5 && watts !== undefined && watts < 5;
}

/**
 * Road motion driven by timestamped power and bounded passive coasting.
 * Inputs use kg, watts, percent slope and active milliseconds. The wheel
 * channel is deliberately independent of this virtual speed estimate.
 */
export class PowerMotion {
  private last?: { at: number; watts: number; source: string };
  rolling = .004;
  airDensity = 1.225;
  private velocity = 0;
  private cursor = 0;
  gap(at: number) { return this.last ? Math.max(0, at - this.last.at) : undefined; }
  private started = false;
  get speed() { return this.last ? this.velocity : undefined; }

  reset() {
    this.last = undefined;
    this.velocity = 0;
    this.started = false;
  }

  step(at: number, source: string, watts: number, grade: number, riderKg: number, bikeKg: number,
       speedLimit = Infinity, dragArea = .32) {
    if (![at, watts, grade, riderKg, bikeKg].every(Number.isFinite) ||
        at < 0 || watts < 0 || riderKg <= 0 || bikeKg < 0 || !(speedLimit > 0) || !Number.isFinite(dragArea) || dragArea <= 0) {
      this.reset();
      return 0;
    }
    const prior = this.last;
    if (prior && at < this.cursor) return 0;
    if (!prior || prior.source !== source) {
      this.reset();
      this.cursor = at;
    }
    const meters = this.advance(at, grade, riderKg, bikeKg, speedLimit, dragArea);
    this.last = { at, watts, source };
    this.started ||= watts > 0;
    this.cursor = at;
    return meters;
  }

  // Active clock and packet callbacks share a cursor. Never integrate a span twice.
  advance(at: number, grade: number, riderKg: number, bikeKg: number, speedLimit = Infinity, dragArea = .32) {
    const prior = this.last;
    if (!prior || !Number.isFinite(at) || at <= this.cursor) return 0;
    const end = Math.min(at, prior.at + 10000);
    if (!Number.isFinite(end) || end <= this.cursor) return 0;
    const mass = riderKg + bikeKg;
    const slope = grade / 100;
    const gravityAndRolling = 9.80665 * (slope + this.rolling) / Math.hypot(1, slope);
    let meters = 0;
    while (this.cursor < end) {
      const power = this.cursor < prior.at + 2000 ? prior.watts : 0;
      const next = Math.min(end, this.cursor + 50, power ? prior.at + 2000 : Infinity);
      const dt = (next - this.cursor) / 1000;
      this.cursor = next;
      if (!this.started) continue;
      const v = this.velocity;
      // Solve v' = coast + P dt / (mass v') for the positive root.
      // Avoid alternating drive spikes and stalls near walking speed.
      const effectiveMass = mass + 1.5; // rotating wheel inertia, kg
      const drag = .5 * this.airDensity * dragArea * v * v;
      const coast = v - dt * (drag + mass * gravityAndRolling) / effectiveMass;
      const energy = .97 * power * dt / effectiveMass;
      const driven = (coast + Math.sqrt(coast * coast + 4 * energy)) / 2;
      const free = (Math.min(driven, coast + 260 * dt / effectiveMass) - v) / dt;
      const braking = Math.max(-2.5, (speedLimit - v) / dt);
      const acceleration = Math.min(3, free, braking);
      this.velocity = Math.max(0, v + acceleration * dt);
      meters += (v + this.velocity) * .5 * dt;
    }
    return meters;
  }
}
