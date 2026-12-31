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
  return speed !== undefined && speed <= .1 && (cadence ?? 0) <= 5 && (watts ?? 0) <= 0;
}

/**
 * Road motion driven only by consecutive power observations from one source.
 * Inputs use kg, watts, percent slope and active milliseconds. The wheel
 * channel is deliberately independent of this virtual speed estimate.
 */
export class PowerMotion {
  private last?: { at: number; watts: number; source: string };
  private velocity = 0;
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
    if (prior && at < prior.at) return 0;
    this.last = { at, watts, source };
    if (!prior || prior.source !== source || at - prior.at > 2000) {
      this.velocity = 0;
      this.started = watts > 0;
      return 0;
    }
    if (at === prior.at) return 0;
    const seconds = (at - prior.at) / 1000;
    const mass = riderKg + bikeKg;
    const slope = grade / 100;
    const gravityAndRolling = 9.80665 * (slope + .004) / Math.hypot(1, slope);
    const steps = Math.ceil(seconds / .05);
    const dt = seconds / steps;
    let meters = 0;
    for (let i = 0; i < steps; i++) {
      const power = prior.watts + (watts - prior.watts) * (i + .5) / steps;
      if (power > 0) this.started = true;
      if (!this.started) continue;
      const v = this.velocity;
      // Solve v' = coast + P dt / (mass v') for the positive root.
      // Avoid alternating drive spikes and stalls near walking speed.
      const effectiveMass = mass + 1.5; // rotating wheel inertia, kg
      const drag = .5 * 1.225 * dragArea * v * v;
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
