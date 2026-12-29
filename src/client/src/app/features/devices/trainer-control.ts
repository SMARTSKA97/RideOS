import { Injectable, signal } from '@angular/core';
import { BleClient, numberToUUID } from '@capacitor-community/bluetooth-le';
import { controlPacket, range, type Capabilities, type Target } from '@workout/control';

const ftms = numberToUUID(0x1826);
const point = numberToUUID(0x2ad9);

@Injectable({providedIn:'root'})
export class TrainerControl {
  readonly capabilities = signal<Capabilities>({});
  readonly enabled = signal(false);
  readonly active = signal(false);
  readonly busy = signal(false);
  readonly failure = signal('');
  readonly applied = signal('');
  private id = '';
  private generation = 0;
  private nextWrite = 0;
  private last?: number;
  private lastType?: Target;
  private response?: (data?: DataView) => void;
  private pending: Promise<void> = Promise.resolve();

  async inspect(id: string) {
    this.id = id;
    this.failure.set('');
    const caps: Capabilities = {};
    const read = (uuid: number) => BleClient.read(id,ftms,numberToUUID(uuid));
    try {
      const flags = (await read(0x2acc)).getUint32(4,true);
      if (flags & 8) {
        const power = await read(0x2ad8).then(range).catch(() => undefined);
        if (power && power.min >= 0 && power.min <= 100 && power.step <= 25) caps.power = power;
      }
      if (flags & 4) {
        const resistance = await read(0x2ad6).then(range).catch(() => undefined);
        if (resistance && resistance.min >= 0) caps.resistance = resistance;
      }
      if (flags & 8192) {
        // FTMS Supported Inclination Range (0x2AD5) uses 0.1% units; convert to 0.01% units for 0x11 simulation packets.
        const incl = await read(0x2ad5).then(range).catch(() => undefined);
        caps.grade = incl
          ? { min: incl.min * 10, max: incl.max * 10, step: Math.max(1, incl.step * 10) }
          : { min: -1000, max: 2000, step: 10 };
      }
      if (this.id !== id || !Object.keys(caps).length) return;
      await BleClient.startNotifications(id,ftms,point,data => {
        if (this.id === id) this.response?.(data);
      });
      await BleClient.startNotifications(id,ftms,numberToUUID(0x2ada), data => {
        if (id !== this.id || !this.active() || !data.byteLength) return;
        // Reset, user stop, safety stop and control permission loss interrupt the ride.
        if ([1,2,3,255].includes(data.getUint8(0))) this.fail();
      }).catch(() => {});
      if (this.id === id) this.capabilities.set(caps);
    } catch { /* Read-only trainer. */ }
  }

  disconnect(id: string) {
    if (id !== this.id) return;
    if (this.active() || this.busy()) this.fail();
    this.id = '';
    this.generation++;
    this.response?.();
    this.busy.set(false);
    this.active.set(false);
    this.enabled.set(false);
    this.capabilities.set({});
    this.applied.set('');
  }

  private async send(bytes: number[]) {
    const id = this.id;
    if (!id) throw Error('Disconnected');
    // Install the indication listener before writing, including on fast local links.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const indication = new Promise<void>((resolve,reject) => {
      timer = setTimeout(() => reject(Error('No control response')),3000);
      this.response = data => {
        if (data && data.byteLength >= 3 && data.getUint8(0) === 128 && data.getUint8(1) !== bytes[0]) return;
        if (data && data.byteLength >= 3 && data.getUint8(0) === 128 && data.getUint8(2) === 1) resolve();
        else reject(Error('Control rejected'));
      };
    });
    try {
      await Promise.all([indication, BleClient.write(id,ftms,point,new DataView(Uint8Array.from(bytes).buffer),{timeout:3000})]);
    } finally {
      clearTimeout(timer);
      this.response = undefined;
    }
  }

  private fail() {
    this.failure.set('Trainer control interrupted. Stop pedalling if needed. The last load may remain. Reconnect before using control again.');
    this.enabled.set(false);
    this.capabilities.set({});
  }

  async acquire() {
    this.failure.set('');
    if (!this.enabled() || this.busy() || !this.id) return false;
    this.busy.set(true);
    const generation = ++this.generation;
    const start = async () => {
      await this.send([0]);
      if (this.generation !== generation) return;
      this.active.set(true);
      await this.send([7]);
      this.nextWrite = 0;
      this.last = this.lastType = undefined;
    };
    this.pending = start().catch(() => this.fail());
    await this.pending;
    if (generation !== this.generation) return false;
    this.busy.set(false);
    if (this.failure()) { this.stop(); return false; }
    return true;
  }

  set(type: Target, target: number, powerCap = 300) {
    if (this.failure() || !this.active() || this.busy() || performance.now() < this.nextWrite) return;
    const limits = this.capabilities()[type];
    if (!limits) { this.fail(); this.stop(); return; }
    const {raw,bytes} = controlPacket(type,target,limits,this.lastType === type ? this.last : undefined, powerCap);
    if (type === this.lastType && this.last === raw) return;
    this.busy.set(true);
    const generation = this.generation;
    this.nextWrite = performance.now() + 1000;
    this.pending = this.send(bytes).then(() => {
      if (generation !== this.generation) return;
      this.last = raw;
      this.lastType = type;
      this.applied.set(type === 'power' ? raw + ' W' : type === 'grade' ? raw/100 + '%' : 'Level ' + raw/10);
    }).catch(() => this.fail()).finally(() => {
      if (this.generation === generation) this.busy.set(false);
    });
  }

  stop() {
    if (!this.active() && !this.busy()) return;
    const generation = ++this.generation;
    const id = this.id;
    this.active.set(false);
    this.applied.set('');
    this.busy.set(true);
    this.pending = this.pending.then(async () => {
      if (!id || this.id !== id || generation !== this.generation) return;
      await this.send([8,1]);
    }).catch(() => this.fail()).finally(() => {
      if (generation === this.generation) this.busy.set(false);
    });
  }
}
