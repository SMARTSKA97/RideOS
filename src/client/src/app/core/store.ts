import { localId } from './local-id';
import { computed, Injectable, signal } from '@angular/core';
import type { Activity } from '@workout/activity';
import type { Route } from '@workout/course';
import type { Workout } from '@workout/ride';

export interface ScheduledWorkout {
  id: string;
  /** Local ISO date YYYY-MM-DD */
  date: string;
  title: string;
  workout: Workout;
  category?: string;
}

export interface StoredTemplate {
  name: string;
  workout: Workout;
  createdAt: number;
}

export interface StoredRoute {
  id: string;
  name: string;
  route: Route;
  createdAt: number;
}

export interface UploadQueueItem {
  rideId: string;
  provider: 'intervals';
  status: 'queued' | 'uploading' | 'sent' | 'paused';
  attempts: number;
  lastError?: string;
  updatedAt: number;
}

export interface RideCheckpoint {
  id: 'active';
  activity: Activity;
  elapsedSeconds: number;
  savedAt: number;
}

export function localDateKey(ms = Date.now()): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function addDays(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, m - 1, d + days);
  return localDateKey(dt.getTime());
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('rideos-data', 5);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('history')) {
        db.createObjectStore('history', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('scheduled')) {
        db.createObjectStore('scheduled', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('templates')) {
        db.createObjectStore('templates', { keyPath: 'name' });
      }
      if (!db.objectStoreNames.contains('upload_queue')) {
        db.createObjectStore('upload_queue', { keyPath: 'rideId' });
      }
      if (!db.objectStoreNames.contains('routes')) {
        db.createObjectStore('routes', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('checkpoints')) {
        db.createObjectStore('checkpoints', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('checkpoint_packets')) {
        db.createObjectStore('checkpoint_packets', { keyPath: ['rideId', 'sequence'] });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Database blocked'));
  });
}

@Injectable({ providedIn: 'root' })
export class RideStore {
  readonly history = signal<Activity[]>([]);
  readonly scheduled = signal<ScheduledWorkout[]>([]);
  readonly templates = signal<StoredTemplate[]>([]);
  readonly routes = signal<StoredRoute[]>([]);
  readonly uploadQueue = signal<UploadQueueItem[]>([]);
  readonly checkpoint = signal<RideCheckpoint | null>(null);
  readonly ready = signal(false);

  readonly todayKey = computed(() => localDateKey());
  readonly todayWorkouts = computed(() => {
    const today = localDateKey();
    return this.scheduled().filter(item => item.date === today);
  });
  readonly upcomingWorkouts = computed(() => {
    const today = localDateKey();
    return this.scheduled()
      .filter(item => item.date >= today)
      .sort((a, b) => a.date.localeCompare(b.date));
  });
  readonly completedDates = computed(() => new Set(this.history().map(r => localDateKey(r.start))));
  readonly scheduledDates = computed(() => new Set(this.scheduled().map(s => s.date)));

  /** Consecutive-day ride streak ending today or yesterday. */
  readonly streak = computed(() => {
    const dates = this.completedDates();
    if (!dates.size) return 0;
    let cursor = localDateKey();
    if (!dates.has(cursor)) {
      cursor = addDays(cursor, -1);
      if (!dates.has(cursor)) return 0;
    }
    let count = 0;
    while (dates.has(cursor)) {
      count++;
      cursor = addDays(cursor, -1);
    }
    return count;
  });

  readonly storageWarning = signal(false);
  readonly totalRides = computed(() => this.history().length);

  constructor() {
    void this.loadAll();
  }

  async loadAll() {
    let db: IDBDatabase | undefined;
    try {
      db = await openDb();
      const tx = db.transaction(['history', 'scheduled', 'templates', 'routes', 'upload_queue', 'checkpoints'], 'readonly');
      const hReq = tx.objectStore('history').getAll();
      const sReq = tx.objectStore('scheduled').getAll();
      const tReq = tx.objectStore('templates').getAll();
      const rReq = tx.objectStore('routes').getAll();
      const qReq = tx.objectStore('upload_queue').getAll();
      const cReq = tx.objectStore('checkpoints').get('active');
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      this.history.set((hReq.result as Activity[]).sort((a, b) => b.start - a.start));
      this.scheduled.set((sReq.result as ScheduledWorkout[]).sort((a, b) => a.date.localeCompare(b.date)));
      this.templates.set((tReq.result as StoredTemplate[]).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)));
      this.routes.set((rReq.result as StoredRoute[]).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)));
      this.uploadQueue.set((qReq.result as UploadQueueItem[]).sort((a, b) => b.updatedAt - a.updatedAt));
      this.checkpoint.set((cReq.result as RideCheckpoint | undefined) ?? null);
    } catch {
      this.storageWarning.set(true);
    } finally {
      db?.close();
      this.ready.set(true);
    }
  }

  async saveRide(activity: Activity) {
    if (!activity.rows.length) return;
    this.history.update(list => [activity, ...list.filter(item => item.id !== activity.id)].sort((a, b) => b.start - a.start));
    await this.put('history', activity);
  }

  /** Keep the last recoverable snapshot if history cannot be committed. */
  async finalizeRide(activity: Activity): Promise<boolean> {
    if (!activity.rows.length) return false;
    this.history.update(list => [activity, ...list.filter(item => item.id !== activity.id)].sort((a, b) => b.start - a.start));
    let db: IDBDatabase | undefined;
    try {
      db = await openDb();
      const tx = db.transaction(['history', 'checkpoints'], 'readwrite');
      tx.objectStore('history').put(activity);
      const checkpoints = tx.objectStore('checkpoints');
      const current = checkpoints.get('active');
      current.onsuccess = () => {
        if (current.result?.activity?.id === activity.id) checkpoints.delete('active');
      };
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      if (this.checkpoint()?.activity.id === activity.id) this.checkpoint.set(null);
      return true;
    } catch {
      this.storageWarning.set(true);
      return false;
    } finally { db?.close(); }
  }

  async deleteRide(id: string) {
    this.history.update(list => list.filter(item => item.id !== id));
    await this.del('history', id);
  }

  async scheduleWorkout(item: Omit<ScheduledWorkout, 'id'>) {
    const record: ScheduledWorkout = { ...item, id: localId() };
    this.scheduled.update(list => [...list, record].sort((a, b) => a.date.localeCompare(b.date)));
    await this.put('scheduled', record);
    return record;
  }

  async upsertScheduled(record: ScheduledWorkout) {
    this.scheduled.update(list => [...list.filter(item => item.id !== record.id), record].sort((a, b) => a.date.localeCompare(b.date)));
    await this.put('scheduled', record);
    return record;
  }

  async removeScheduled(id: string) {
    this.scheduled.update(list => list.filter(item => item.id !== id));
    await this.del('scheduled', id);
  }

  async saveTemplate(name: string, workout: Workout) {
    const clean = name.trim().slice(0, 48);
    if (!clean) return false;
    const record: StoredTemplate = { name: clean, workout, createdAt: Date.now() };
    this.templates.update(list => [record, ...list.filter(t => t.name !== clean)]);
    await this.put('templates', record);
    return true;
  }

  async removeTemplate(name: string) {
    this.templates.update(list => list.filter(t => t.name !== name));
    await this.del('templates', name);
  }

  async enqueueUpload(rideId: string, provider: 'intervals' = 'intervals') {
    const existing = this.uploadQueue().find(q => q.rideId === rideId);
    const item: UploadQueueItem = {
      rideId,
      provider,
      status: 'queued',
      attempts: existing?.attempts ?? 0,
      updatedAt: Date.now()
    };
    this.uploadQueue.update(list => [item, ...list.filter(q => q.rideId !== rideId)]);
    await this.put('upload_queue', item);
    return item;
  }

  async updateUploadStatus(rideId: string, status: UploadQueueItem['status'], lastError?: string) {
    const existing = this.uploadQueue().find(q => q.rideId === rideId);
    if (!existing) return;
    const updated: UploadQueueItem = {
      ...existing,
      status,
      attempts: status === 'uploading' ? existing.attempts + 1 : existing.attempts,
      lastError,
      updatedAt: Date.now()
    };
    this.uploadQueue.update(list => [updated, ...list.filter(q => q.rideId !== rideId)]);
    await this.put('upload_queue', updated);
  }

  async saveRoute(name: string, route: Route) {
    const record: StoredRoute = {
      id: localId(),
      name: name.trim().slice(0, 64) || 'Route',
      route,
      createdAt: Date.now()
    };
    this.routes.update(list => [record, ...list]);
    await this.put('routes', record);
    return record;
  }

  async removeRoute(id: string) {
    this.routes.update(list => list.filter(r => r.id !== id));
    await this.del('routes', id);
  }

  async removeUploadItem(rideId: string) {
    this.uploadQueue.update(list => list.filter(q => q.rideId !== rideId));
    await this.del('upload_queue', rideId);
  }

  async saveCheckpoint(activity: Activity, elapsedSeconds: number) {
    if (!activity.rows.length) return;
    const cp: RideCheckpoint = { id: 'active', activity, elapsedSeconds, savedAt: Date.now() };
    this.checkpoint.set(cp);
    await this.put('checkpoints', cp);
  }

  /** Phase 1 (v0.16.0): Append only new raw packets incrementally alongside the checkpoint header. */
  async appendCheckpoint(activity: Activity, elapsedSeconds: number, newPackets: Activity['packets']) {
    if (!activity.rows.length && !newPackets.length) return;
    const cp: RideCheckpoint = { id: 'active', activity, elapsedSeconds, savedAt: Date.now() };
    this.checkpoint.set(cp);
    let db: IDBDatabase | undefined;
    try {
      db = await openDb();
      const tx = db.transaction(['checkpoints', 'checkpoint_packets'], 'readwrite');
      tx.objectStore('checkpoints').put(cp);
      const pktStore = tx.objectStore('checkpoint_packets');
      for (const p of newPackets) {
        pktStore.put({ ...p, rideId: activity.id });
      }
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } catch { this.storageWarning.set(true); }
    finally { db?.close(); }
  }

  async clearCheckpoint() {
    this.checkpoint.set(null);
    let db: IDBDatabase | undefined;
    try {
      db = await openDb();
      const tx = db.transaction(['checkpoints', 'checkpoint_packets'], 'readwrite');
      tx.objectStore('checkpoints').delete('active');
      tx.objectStore('checkpoint_packets').clear();
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } catch { this.storageWarning.set(true); }
    finally { db?.close(); }
  }

  exportBackupJson(): string {
    return JSON.stringify({
      schema: 'rideos-backup-v1',
      exportedAt: new Date().toISOString(),
      history: this.history(),
      scheduled: this.scheduled(),
      templates: this.templates(),
      routes: this.routes()
    });
  }

  /** Phase 1 (v0.16.0): Validate all sections upfront and restore inside one atomic transaction. */
  async importBackupJson(raw: string): Promise<number> {
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.schema !== 'rideos-backup-v1') throw Error('Invalid RideOS backup file.');

    const historyItems: Activity[] = [];
    const scheduledItems: ScheduledWorkout[] = [];
    const templateItems: StoredTemplate[] = [];
    const routeItems: StoredRoute[] = [];

    if (parsed.history !== undefined) {
      if (!Array.isArray(parsed.history)) throw Error('Backup history must be an array.');
      for (const r of parsed.history as Activity[]) {
        if (!r || typeof r.id !== 'string' || !Array.isArray(r.rows) || !Array.isArray(r.blocks)) {
          throw Error('Malformed ride record in backup.');
        }
        historyItems.push(r);
      }
    }
    if (parsed.scheduled !== undefined) {
      if (!Array.isArray(parsed.scheduled)) throw Error('Backup schedule must be an array.');
      for (const s of parsed.scheduled as ScheduledWorkout[]) {
        if (!s || typeof s.id !== 'string' || typeof s.date !== 'string' || typeof s.title !== 'string' || !s.workout) {
          throw Error('Malformed scheduled workout in backup.');
        }
        scheduledItems.push(s);
      }
    }
    if (parsed.templates !== undefined) {
      if (!Array.isArray(parsed.templates)) throw Error('Backup templates must be an array.');
      for (const t of parsed.templates as StoredTemplate[]) {
        if (!t || typeof t.name !== 'string' || !t.workout) {
          throw Error('Malformed template in backup.');
        }
        templateItems.push(t);
      }
    }
    if (parsed.routes !== undefined) {
      if (!Array.isArray(parsed.routes)) throw Error('Backup routes must be an array.');
      for (const rt of parsed.routes as StoredRoute[]) {
        if (!rt || typeof rt.id !== 'string' || !rt.route || !Array.isArray(rt.route.points)) {
          throw Error('Malformed route in backup.');
        }
        routeItems.push(rt);
      }
    }

    const total = historyItems.length + scheduledItems.length + templateItems.length + routeItems.length;
    if (!total) return 0;

    let db: IDBDatabase | undefined;
    try {
      db = await openDb();
      const tx = db.transaction(['history', 'scheduled', 'templates', 'routes'], 'readwrite');
      const hStore = tx.objectStore('history');
      const sStore = tx.objectStore('scheduled');
      const tStore = tx.objectStore('templates');
      const rStore = tx.objectStore('routes');
      for (const r of historyItems) hStore.put(r);
      for (const s of scheduledItems) sStore.put(s);
      for (const t of templateItems) tStore.put(t);
      for (const rt of routeItems) rStore.put(rt);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('Backup restore aborted.'));
      });
    } finally {
      db?.close();
    }
    await this.loadAll();
    return total;
  }

  private async put(storeName: string, value: unknown) {
    let db: IDBDatabase | undefined;
    try {
      db = await openDb();
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } catch { this.storageWarning.set(true); }
    finally { db?.close(); }
  }

  private async del(storeName: string, key: IDBValidKey) {
    let db: IDBDatabase | undefined;
    try {
      db = await openDb();
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } catch { this.storageWarning.set(true); }
    finally { db?.close(); }
  }
}
