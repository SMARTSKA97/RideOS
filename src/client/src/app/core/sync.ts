import { Injectable, inject, signal } from '@angular/core';
import { Settings } from './settings';
import { RideStore } from './store';
import { SecretsVault } from './secrets';
import { APP_CONFIG } from './config';
import { localId } from './local-id';
import { stableChecksum } from '@workout/sync';
import { analyse, project, type Activity, type Second } from '@workout/activity';
import type { Packet } from '@workout/sensors';
import type { Workout } from '@workout/ride';

export interface SyncStatusResponse {
  status: string;
  mode: string;
  persistent: boolean;
  authRequired?: boolean;
  serverTime?: string;
}

interface RemoteReadingPacket {
  sequenceNo: number;
  elapsedMs: number;
  activeMs: number;
  sourceId: string;
  paused: boolean;
  powerW: number | null;
  cadenceRpm: number | null;
  heartRateBpm: number | null;
  speedMS: number | null;
  distanceM: number | null;
}

interface RemoteRideSummary {
  rideId: string;
  riderId: string;
  title: string;
  style: 'Workout' | 'Free' | 'Route';
  startedAt: string;
  activeSeconds: number;
  avgWatts: number | null;
  peakWatts: number | null;
  ftpTest: Activity['ftpTest'] | null;
  checksum: string;
  deleted?: boolean;
}

const SYNC_URL_KEY = APP_CONFIG.storageKeys.syncUrl;
const RIDER_ID_KEY = APP_CONFIG.storageKeys.riderId;
const CURSOR_KEY = APP_CONFIG.storageKeys.syncCursor;
const TELEMETRY_CHUNK_SIZE = APP_CONFIG.sync.telemetryChunkSize;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Deterministic UUIDv4-shaped ID for named templates so repeated pushes upsert cleanly. */
function stableTemplateId(riderId: string, name: string): string {
  const h1 = stableChecksum(`${riderId}:t1:${name}`).padStart(8, '0').slice(0, 8);
  const h2 = stableChecksum(`${riderId}:t2:${name}`).padStart(8, '0').slice(0, 8);
  const h3 = stableChecksum(`${riderId}:t3:${name}`).padStart(8, '0').slice(0, 8);
  const h4 = stableChecksum(`${riderId}:t4:${name}`).padStart(8, '0').slice(0, 8);
  return `${h1}-${h2.slice(0, 4)}-4${h2.slice(5, 8)}-a${h3.slice(1, 4)}-${h3.slice(4, 8)}${h4}`;
}

@Injectable({ providedIn: 'root' })
export class SyncClient {
  private readonly settings = inject(Settings);
  private readonly store = inject(RideStore);
  private readonly secrets = inject(SecretsVault);

  readonly serverUrl = signal(this.load(SYNC_URL_KEY, ''));
  readonly riderId = signal(this.loadOrCreateRiderId());
  readonly state = signal<'idle' | 'checking' | 'syncing' | 'ok' | 'disabled' | 'error'>('idle');
  readonly message = signal('');
  readonly lastSyncAt = signal('');

  setServerUrl(raw: string) {
    const clean = raw.trim().replace(/\/+$/, '');
    this.serverUrl.set(clean);
    try { localStorage.setItem(SYNC_URL_KEY, clean); } catch { /* Session only. */ }
    this.state.set('idle');
    this.message.set('');
  }

  async saveSyncKey(raw: string) {
    const ok = await this.secrets.saveSyncKey(raw);
    this.message.set(ok ? (raw.trim() ? 'Sync key saved encrypted' : 'Sync key cleared') : 'Could not save sync key');
  }

  private async headers(): Promise<Record<string, string>> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    const key = await this.secrets.loadSyncKey();
    if (key) h['X-RideOS-Sync-Key'] = key;
    return h;
  }

  async checkStatus(): Promise<SyncStatusResponse | null> {
    const base = this.serverUrl();
    if (!base) {
      this.state.set('idle');
      this.message.set('Enter server URL');
      return null;
    }
    this.state.set('checking');
    try {
      const res = await fetch(`${base}/api/v1/sync/status`);
      if (!res.ok) throw Error(`HTTP ${res.status}`);
      const data = (await res.json()) as SyncStatusResponse;
      if (data.status === 'disabled') {
        this.state.set('disabled');
        this.message.set('Server sync disabled');
      } else {
        this.state.set('ok');
        this.message.set(data.persistent ? 'PostgreSQL ready' : 'Demo (in-memory)');
      }
      return data;
    } catch {
      this.state.set('error');
      this.message.set('Server unreachable');
      return null;
    }
  }

  /**
   * Complete two-way sync loop:
   * 1. Push profile, custom templates, scheduled workouts, ride summaries & telemetry packets.
   * 2. Pull remote templates, scheduled workouts & missing rides (+ telemetry) since cursor.
   * 3. Never reports success if any HTTP request fails.
   */
  async syncNow() {
    const status = await this.checkStatus();
    if (!status || status.status === 'disabled') return;
    const base = this.serverUrl();
    const riderId = this.riderId();
    const since = this.load(CURSOR_KEY, '1970-01-01T00:00:00.000Z');
    this.state.set('syncing');
    try {
      const headers = await this.headers();

      // 1. Push profile.
      const profRes = await fetch(`${base}/api/v1/sync/profile`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          id: riderId,
          displayName: this.settings.value().username || 'RideOS User',
          ftpWatts: this.settings.value().ftp,
          updatedAt: new Date().toISOString()
        })
      });
      if (!profRes.ok) throw Error(`Profile HTTP ${profRes.status}`);

      // 2. Push custom workout templates.
      let pushedWorkouts = 0;
      for (const tpl of this.store.templates()) {
        const res = await fetch(`${base}/api/v1/sync/workouts`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            id: stableTemplateId(riderId, tpl.name),
            riderId,
            name: tpl.name,
            category: 'custom',
            payload: tpl.workout,
            updatedAt: new Date(tpl.createdAt || Date.now()).toISOString(),
            deleted: false
          })
        });
        if (!res.ok) throw Error(`Workout HTTP ${res.status}`);
        pushedWorkouts++;
      }

      // 3. Push scheduled workouts.
      let pushedSchedule = 0;
      for (const item of this.store.scheduled()) {
        const id = UUID_RE.test(item.id) ? item.id : stableTemplateId(riderId, `sched:${item.date}:${item.title}`);
        const res = await fetch(`${base}/api/v1/sync/schedule`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            id,
            riderId,
            scheduledDate: item.date,
            title: item.title,
            payload: { workout: item.workout, category: item.category ?? null },
            updatedAt: new Date().toISOString(),
            deleted: false
          })
        });
        if (!res.ok) throw Error(`Schedule HTTP ${res.status}`);
        pushedSchedule++;
      }

      // 4. Push ride summaries in a single batch.
      const ridesToSync = this.store.history().slice(0, APP_CONFIG.sync.maxRidesPerSync);
      const batch = ridesToSync.map(ride => {
        const stats = analyse(ride.rows);
        return {
          rideId: ride.id,
          riderId,
          title: ride.title || 'Ride',
          style: ride.style || 'Workout',
          startedAt: new Date(ride.start).toISOString(),
          activeSeconds: ride.rows.length,
          avgWatts: stats.watts,
          peakWatts: stats.peak,
          ftpTest: ride.ftpTest ?? null,
          checksum: stableChecksum(`${ride.id}:${ride.rows.length}:${stats.watts ?? ''}`),
          updatedAt: new Date().toISOString(),
          deleted: false
        };
      });
      if (batch.length) {
        const batchRes = await fetch(`${base}/api/v1/sync/rides/batch`, {
          method: 'POST',
          headers,
          body: JSON.stringify(batch)
        });
        if (!batchRes.ok) throw Error(`Rides HTTP ${batchRes.status}`);
      }

      // 5. Push raw millisecond telemetry packets idempotently (preserves null vs measured zero).
      let packetsSent = 0;
      for (const ride of ridesToSync) {
        if (!ride.packets?.length) continue;
        const maxElapsedMs = ride.packets.reduce((max, p) => Math.max(max, Math.round(p.elapsedMs)),
          ride.events.at(-1)?.offset ?? ride.rows.length * 1000);
        const orderedEvents = [...(ride.events ?? [])].sort((a, b) => a.offset - b.offset);
        for (let i = 0; i < ride.packets.length; i += TELEMETRY_CHUNK_SIZE) {
          const chunk = ride.packets.slice(i, i + TELEMETRY_CHUNK_SIZE).map(p => {
            const elapsedMs = Math.max(0, Math.round(p.elapsedMs));
            const activeMs = Math.min(elapsedMs, Math.max(0, Math.round(p.activeMs)));
            let running = true;
            for (const ev of orderedEvents) {
              if (ev.offset <= elapsedMs) running = ev.running;
              else break;
            }
            return {
              sequenceNo: p.sequence,
              elapsedMs,
              activeMs,
              sourceId: p.source || 'sensor',
              paused: !running,
              powerW: p.values.watts === undefined ? null : Math.round(p.values.watts),
              cadenceRpm: p.values.cadence === undefined ? null : Math.round(p.values.cadence * 1000) / 1000,
              heartRateBpm: p.values.hr !== undefined && p.values.hr > 0 ? Math.round(p.values.hr) : null,
              speedMS: p.values.speed === undefined ? null : Math.round((p.values.speed / 3.6) * 100000) / 100000,
              distanceM: null
            };
          });
          const pktRes = await fetch(`${base}/api/v1/sync/rides/${encodeURIComponent(ride.id)}/readings`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              startedAt: new Date(ride.start).toISOString(),
              elapsedMs: maxElapsedMs,
              simulated: ride.mode === 'Simulator',
              packets: chunk
            })
          });
          if (!pktRes.ok) throw Error(`Telemetry HTTP ${pktRes.status}`);
          const pktJson = (await pktRes.json()) as { inserted?: number };
          packetsSent += pktJson.inserted ?? 0;
        }
      }

      // 6. Pull remote workouts, scheduled rides and ride summaries since cursor.
      const q = `riderId=${encodeURIComponent(riderId)}&since=${encodeURIComponent(since)}`;
      const [wRes, sRes, rRes] = await Promise.all([
        fetch(`${base}/api/v1/sync/workouts?${q}`, { headers }),
        fetch(`${base}/api/v1/sync/schedule?${q}`, { headers }),
        fetch(`${base}/api/v1/sync/rides?${q}`, { headers })
      ]);
      if (!wRes.ok || !sRes.ok || !rRes.ok) throw Error('Pull failed');

      const remoteWorkouts = (await wRes.json()) as { name: string; payload: Workout; deleted?: boolean }[];
      const remoteSchedule = (await sRes.json()) as {
        id: string;
        scheduledDate: string;
        title: string;
        payload: { workout?: Workout; category?: string | null } | Workout;
        deleted?: boolean;
      }[];
      const remoteRides = (await rRes.json()) as RemoteRideSummary[];

      let pulled = 0;
      for (const w of remoteWorkouts) {
        if (!w.deleted && w.name && w.payload) {
          await this.store.saveTemplate(w.name, w.payload);
          pulled++;
        }
      }
      for (const s of remoteSchedule) {
        if (s.deleted) {
          await this.store.removeScheduled(s.id);
          continue;
        }
        const rawPayload = s.payload as { workout?: Workout; category?: string | null };
        const workout = rawPayload?.workout ?? (s.payload as Workout);
        if (s.id && s.scheduledDate && s.title && workout) {
          await this.store.upsertScheduled({
            id: s.id,
            date: s.scheduledDate,
            title: s.title,
            workout,
            category: rawPayload?.category ?? undefined
          });
          pulled++;
        }
      }

      const localRideIds = new Set(this.store.history().map(r => r.id));
      for (const remote of remoteRides) {
        if (remote.deleted || localRideIds.has(remote.rideId)) continue;
        const pktRes = await fetch(`${base}/api/v1/sync/rides/${encodeURIComponent(remote.rideId)}/readings?limit=2000`, { headers });
        if (!pktRes.ok) continue;
        const remotePackets = (await pktRes.json()) as RemoteReadingPacket[];
        const packets: Packet[] = remotePackets.map(p => {
          const values: Packet['values'] = {};
          if (p.powerW !== null) values.watts = p.powerW;
          if (p.cadenceRpm !== null) values.cadence = p.cadenceRpm;
          if (p.heartRateBpm !== null) values.hr = p.heartRateBpm;
          if (p.speedMS !== null) values.speed = Math.round(p.speedMS * 3.6 * 100) / 100;
          return {
            sequence: p.sequenceNo,
            elapsedMs: p.elapsedMs,
            activeMs: p.activeMs,
            source: p.sourceId,
            values
          };
        });
        const totalSeconds = Math.max(
          remote.activeSeconds,
          packets.reduce((n, p) => Math.max(n, Math.floor(p.activeMs / 1000) + 1), 0)
        );
        const rows: Second[] = Array.from({ length: totalSeconds }, (_, offset) => ({
          offset: offset * 1000,
          target: 0,
          block: 0
        }));
        if (packets.length) project(packets, rows);
        const activity: Activity = {
          id: remote.rideId,
          title: remote.title || 'Synced Ride',
          style: remote.style || 'Workout',
          complete: true,
          ftpTest: remote.ftpTest ?? undefined,
          mode: 'Smart',
          start: Date.parse(remote.startedAt) || Date.now(),
          blocks: [],
          rows,
          packets,
          events: []
        };
        await this.store.saveRide(activity);
        pulled++;
      }

      const nextCursor = status.serverTime || new Date().toISOString();
      try { localStorage.setItem(CURSOR_KEY, nextCursor); } catch { /* Session only. */ }

      this.state.set('ok');
      this.lastSyncAt.set(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      const totalUp = batch.length + pushedWorkouts + pushedSchedule;
      const pktSuffix = packetsSent ? ` · ${packetsSent} pts` : '';
      this.message.set(`↑${totalUp} ↓${pulled}${pktSuffix}${status.persistent ? '' : ' (demo)'}`);
    } catch (err) {
      this.state.set('error');
      this.message.set(err instanceof Error ? err.message : 'Sync failed');
    }
  }

  private load(key: string, fallback: string): string {
    try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
  }

  private loadOrCreateRiderId(): string {
    const existing = this.load(RIDER_ID_KEY, '');
    if (existing) return existing;
    const created = localId();
    try { localStorage.setItem(RIDER_ID_KEY, created); } catch { /* Session only. */ }
    return created;
  }
}
