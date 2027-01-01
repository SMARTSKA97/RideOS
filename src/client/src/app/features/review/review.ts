import { ChangeDetectionStrategy, Component, computed, effect, ElementRef, inject, input, signal, viewChild } from '@angular/core';
import { activityFtp } from '@workout/ftp-history';
import { activityRows, verifyIndoor } from '@workout/export-normalizer';
import { inspectPowerPackets } from '@workout/telemetry-quality';
import { replayPower } from '@workout/ride-replay';
import { timeline } from '@workout/activity-timeline';
import { analyse, type Activity } from '@workout/activity';
import { aerobicDrift, cadenceConsistency, compareDelta, hrRecovery, personalRecords, powerCurve, timeInZones } from '@workout/analysis';
import { normalizedPower } from '@workout/metrics';
import { calculateFtp } from '@workout/ftp';
import { fit, tcx, routeGpx } from '@workout/formats';
import { Settings } from '../../core/settings';
import { RideStore } from '../../core/store';
import { Strava } from './strava';
import { Intervals } from './intervals';
import { TrainerReport } from './trainer-report/trainer-report';
import { deliver } from './files';

@Component({
  selector: 'ride-review',
  imports: [Intervals, TrainerReport, Strava],
  templateUrl: './review.html',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class Review {
  readonly Math = Math;
  private readonly settings = inject(Settings);
  private readonly store = inject(RideStore);
  readonly ride = input.required<Activity>();
  private readonly checked = signal<{ activity: Activity; message: string } | null>(null);
  readonly verification = computed(() => this.checked()?.activity === this.ride() ? this.checked()?.message : null);
  async verifyFit() {
    const activity = this.ride();
    this.checked.set({ activity, message: 'Decoding indoor FIT...' });
    try {
      const { Decoder, Stream } = await import('@garmin/fitsdk');
      const { messages, errors } = new Decoder(Stream.fromByteArray(fit(activity))).read();
      const problems = verifyIndoor(activity, messages.recordMesgs ?? [], messages.sessionMesgs?.[0]);
      if (errors.length) problems.push('decoder errors');
      this.checked.set({ activity, message: problems.length ? 'Check ' + problems.join(', ') :
        'Decoded indoor FIT matches the recording. GPS excluded.' });
    } catch {
      this.checked.set({ activity, message: 'FIT verification failed. Save JSON for review.' });
    }
  }
  readonly hasRoute = computed(() => this.ride().rows.some(s => s.lat !== undefined && s.lon !== undefined));
  readonly packetHealth = computed(() => inspectPowerPackets(this.ride().packets));
  readonly replayResult = signal('');
  replay() {
    try {
      const ride = this.ride();
      const rows = replayPower(ride);
      const diff = Math.abs((rows.at(-1)?.meters ?? 0) - (ride.routeMeters ?? 0));
      const deviations = rows.filter((row, i) => Math.abs((row.meters ?? 0) - (ride.rows[i].meters ?? 0)) > 1).length;
      this.replayResult.set(rows.length + ' seconds replayed. Final distance difference ' + diff.toFixed(2) +
        ' m. Seconds differing by more than one metre: ' + deviations + '.');
    } catch {
      this.replayResult.set('Replay unavailable. Check the route profile, packet clock and physics settings.');
    }
  }
  readonly times = computed(() => timeline(this.ride()));
  readonly useCurrent = signal(false);
  readonly threshold = computed(() => this.useCurrent() ? this.settings.value().ftp :
    activityFtp(this.ride(), this.settings.value().ftpHistory, this.settings.value().ftp));
  readonly ftpSaved = signal(false);
  readonly ftpResult = computed(() => {
    const r = this.ride();
    return r.ftpTest ? calculateFtp(r.ftpTest, r.blocks, r.rows) : null;
  });
  readonly curve = computed(() => {
    const cur = this.ride();
    const curCurve = powerCurve(cur.rows);
    const others = this.store.history()
      .filter(h => h.id !== cur.id && h.mode !== 'Simulator')
      .map(h => ({ simulated: false, rows: h.rows }));
    const prevPrs = personalRecords(others);
    return curCurve.map((pt, i) => ({
      ...pt,
      isPr: cur.mode !== 'Simulator' && pt.watts !== null && (prevPrs[i].watts === null || pt.watts > prevPrs[i].watts!)
    }));
  });
  readonly load = computed(() => {
    const rows = this.ride().rows;
    const seconds = rows.length - this.stats().missingPower;
    if (seconds < 30) return null;
    const np = normalizedPower(rows.map(row => row.watts));
    const ftp = this.threshold();
    if (np === null || ftp <= 0) return null;
    const intensity = np / ftp;
    return { np, ftp, intensity, stress: Math.round(seconds * intensity ** 2 / 36) };
  });
  readonly zones = computed(() => timeInZones(this.ride().rows, this.threshold()));
  readonly drift = computed(() => aerobicDrift(this.ride().rows));
  readonly hrr = computed(() => hrRecovery(this.ride().rows, 60));
  readonly smooth = computed(() => cadenceConsistency(this.ride().rows));
  readonly prevDeltaWatts = computed(() => {
    const cur = this.ride();
    if (!cur.title) return null;
    const prev = this.store.history().find(h => h.id !== cur.id && h.title === cur.title && h.mode === cur.mode);
    if (!prev) return null;
    return compareDelta(this.stats().watts, analyse(prev.rows).watts);
  });

  saveFtp(watts: number) {
    if (!this.finished() || this.ride().mode === 'Simulator' || !Number.isInteger(watts) || watts < 30 || watts > 800) return;
    this.settings.update({ ftp: watts });
    this.ftpSaved.set(true);
    this.message.set(`Saved ${watts} W as your FTP on this device.`);
  }
  readonly elapsed = computed(() => this.ride().mode === 'Simulator' ? this.ride().rows.length :
    Math.round((this.ride().events.at(-1)?.offset ?? this.ride().rows.length * 1000) / 1000));
  readonly stats = computed(() => {
    const r = this.ride(), stats = analyse(activityRows(r));
    return {
      ...stats,
      distance: r.routeMeters ?? stats.distance,
      elevationGainM: r.elevationGainM !== undefined ? Math.round(r.elevationGainM) : null
    };
  });
  readonly openRide = computed(() => this.ride().style === 'Free' || this.ride().style === 'Route');
  readonly finished = computed(() => this.ride().complete ?? this.completion() === 100);
  readonly completion = computed(() => Math.floor(this.ride().rows.length * 100 /
    this.ride().blocks.reduce((sum,b) => sum + b.seconds,0)));
  readonly intervals = computed(() => {
    let offset = 0;
    const r = this.ride();
    const resolved = activityRows(r);
    return r.blocks.map(b => {
      const rows = resolved.slice(offset, offset + b.seconds);
      offset += b.seconds;
      return { name:b.name, length:rows.length, ...analyse(rows) };
    }).filter(s => s.length);
  });
  readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('card');
  readonly message = signal('');
  readonly cardFormat = signal<'landscape' | 'story'>('landscape');
  readonly includeHr = signal(false);

  constructor() {
    effect(() => {
      const el = this.canvas().nativeElement;
      const story = this.cardFormat() === 'story';
      const W = 1080;
      const H = story ? 1920 : 680;
      if (el.width !== W) el.width = W;
      if (el.height !== H) el.height = H;
      const c = el.getContext('2d')!;
      const r = this.ride(), s = this.stats();
      const accent = getComputedStyle(el).getPropertyValue('--accent').trim() || '#c1fa69';
      const label = (text: string, x: number, y: number, size: number, color = '#f8fafc') => {
        c.fillStyle = color;
        c.font = '700 ' + size + 'px system-ui';
        c.fillText(text, x, y);
      };
      const bg = c.createLinearGradient(0, 0, W, H);
      bg.addColorStop(0, '#1b3133');
      bg.addColorStop(1, '#090d0f');
      c.fillStyle = bg;
      c.fillRect(0, 0, W, H);

      const pad = 64;
      const plotW = W - pad * 2;
      const plotTop = story ? 640 : 230;
      const plotH = story ? 560 : 210;
      const plotBottom = plotTop + plotH;

      label('RideOS  /  ' + r.mode.toUpperCase(), pad, story ? 140 : 77, story ? 40 : 34, accent);
      label(r.title || (this.finished() ? (this.openRide() ? 'Ride complete' : 'Workout complete') : 'Ride in progress'),
        pad, story ? 260 : 180, story ? 80 : 64);

      const total = Math.max(1, r.blocks.reduce((n, b) => n + b.seconds, 0));
      const rowMaxWatts = r.rows.reduce((m, row) => Math.max(m, row.watts ?? 0), 0);
      const peak = Math.max(1, rowMaxWatts, ...r.blocks.map(b => Math.max(b.target, b.endTarget ?? 0)));

      let t = 0;
      if (this.openRide()) {
        const resolved = activityRows(r);
        const metric = s.watts === null ? 'speed' : 'watts';
        const max = resolved.reduce((high, row) => Math.max(high, row[metric] ?? 0), 1);
        const bars = Math.min(100, r.rows.length || 1);
        const stepW = plotW / bars;
        for (let i = 0; i < bars; i++) {
          const n = resolved[Math.floor(i * r.rows.length / bars)]?.[metric];
          if (n === undefined) continue;
          c.fillStyle = accent;
          const bh = 8 + (plotH - 16) * n / max;
          c.fillRect(pad + stepW * i, plotBottom, Math.max(2, stepW - 2), -bh);
        }
      } else {
        for (const b of r.blocks) {
          const x = pad + plotW * t / total;
          const w = plotW * b.seconds / total;
          const height = (n: number) => 16 + n * (plotH - 28) / peak;
          c.fillStyle = b.effort ? accent + '55' : '#64bccd44';
          c.beginPath();
          c.moveTo(x, plotBottom);
          c.lineTo(x, plotBottom - height(b.target));
          c.lineTo(x + w, plotBottom - height(b.endTarget ?? b.target));
          c.lineTo(x + w, plotBottom);
          c.fill();
          t += b.seconds;
        }
        // Actual recorded power overlay line.
        if (r.rows.some(row => row.watts !== undefined)) {
          c.beginPath();
          c.strokeStyle = accent;
          c.lineWidth = story ? 6 : 4;
          let started = false;
          for (let i = 0; i < r.rows.length; i++) {
            const w = r.rows[i].watts;
            if (w === undefined) { started = false; continue; }
            const x = pad + plotW * (i / total);
            const y = plotBottom - (16 + w * (plotH - 28) / peak);
            if (!started) { c.moveTo(x, y); started = true; }
            else c.lineTo(x, y);
          }
          c.stroke();
        }
      }

      // Optional HR curve (hidden by default for privacy).
      if (this.includeHr() && r.rows.some(row => row.hr !== undefined)) {
        const maxHr = Math.max(120, s.maxHr ?? 180);
        const minHr = Math.max(40, r.rows.reduce((lo, row) => row.hr !== undefined ? Math.min(lo, row.hr) : lo, 220) - 5);
        const hrSpan = Math.max(1, maxHr - minHr);
        c.beginPath();
        c.strokeStyle = '#fb7185';
        c.lineWidth = story ? 5 : 3;
        let started = false;
        const denom = this.openRide() ? Math.max(1, r.rows.length) : total;
        for (let i = 0; i < r.rows.length; i++) {
          const hr = r.rows[i].hr;
          if (hr === undefined) { started = false; continue; }
          const x = pad + plotW * (i / denom);
          const y = plotBottom - 16 - ((hr - minHr) / hrSpan) * (plotH - 36);
          if (!started) { c.moveTo(x, y); started = true; }
          else c.lineTo(x, y);
        }
        c.stroke();
      }

      const showElev = s.elevationGainM !== null;
      const values = [
        Math.floor(r.rows.length / 60) + ':' + String(r.rows.length % 60).padStart(2, '0'),
        s.watts === null ? '—' : s.watts + ' W',
        this.openRide() ? (s.distance === null ? '—' : (s.distance / 1000).toFixed(2) + ' km') : (s.score === null ? '—' : s.score + '%'),
        showElev ? Math.round(s.elevationGainM!) + ' m' : (this.openRide() ? (r.laps === undefined ? String(s.cadence ?? '—') : String(r.laps)) : this.completion() + '%')
      ];
      const titles = ['ACTIVE TIME', 'AVG POWER', this.openRide() ? 'DISTANCE' : 'ACCURACY', showElev ? 'ELEVATION' : (this.openRide() ? (r.laps === undefined ? 'AVG RPM' : 'LOOPS') : 'DONE')];
      if (story) {
        titles.forEach((title, i) => {
          const col = i % 2;
          const rowIdx = Math.floor(i / 2);
          label(title, pad + col * 480, 1400 + rowIdx * 200, 30, accent);
          label(values[i], pad + col * 480, 1485 + rowIdx * 200, 82);
        });
        label('RideOS · Indoor Cycling', pad, 1840, 28, '#90a4ae');
      } else {
        titles.forEach((title, i) => {
          label(title, pad + i * 240, 536, 22, accent);
          label(values[i], pad + i * 240, 607, 46);
        });
        label('Power recorded · ' + (r.rows.length ? Math.round(100*(r.rows.length-s.missingPower)/r.rows.length)+'%' : '—'), pad, 652, 20, '#b6c8ce');
      }
    });
  }

  async download(type: 'route-tcx' | 'gpx' | 'virtual' | 'fit' | 'tcx' | 'png' | 'json', share = false) {
    this.message.set('');
    try {
      const r = this.ride();
      if (r.mode === 'Simulator' && type !== 'png') {
        this.message.set('Only hardware-recorded rides can be exported.');
        return;
      }
      const blob = type === 'png' ? await new Promise<Blob>((resolve,reject) =>
        this.canvas().nativeElement.toBlob(b => b ? resolve(b) : reject(), 'image/png')) :
        type === 'fit' || type === 'virtual' ? new Blob([fit(r, type === 'virtual' ? 'virtual' : 'indoor')], { type: 'application/octet-stream' }) :
        type === 'gpx' ? new Blob([routeGpx(r)], { type: 'application/gpx+xml' }) :
        type === 'tcx' || type === 'route-tcx' ? new Blob([tcx(r, type === 'route-tcx' ? 'virtual' : 'indoor')], { type: 'application/xml' }) :
        new Blob([JSON.stringify(r)], {type:'application/json'});
      await deliver(blob,'RideOS-' + r.mode + '-' + r.id.slice(0,8) + (type === 'virtual' ? '-virtual.fit' : type === 'route-tcx' ? '-route.tcx' : '.' + type), share);
    } catch { this.message.set('Could not save or share. Try again.'); }
  }
}
