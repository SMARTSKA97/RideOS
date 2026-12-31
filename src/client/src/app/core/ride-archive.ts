import { Injectable, effect, inject, signal } from '@angular/core';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { archiveChunks, archiveId, backupParts, rideDirectory } from '@workout/archive';
import { RideStore } from './store';
import { TrainerPreferences } from './trainer-preferences';

interface FolderStatus { enabled: boolean; key: string; slot: number }
const folder = registerPlugin<{
  status(): Promise<FolderStatus>;
  choose(): Promise<FolderStatus>;
  disconnect(): Promise<void>;
  write(chunk: {path: string; first: boolean; last: boolean; text: string}): Promise<void>;
}>('RideArchive');

@Injectable({providedIn: 'root'})
export class RideArchive {
  readonly android = Capacitor.getPlatform() === 'android';
  readonly enabled = signal(false);
  readonly busy = signal(false);
  readonly message = signal('');
  private readonly store = inject(RideStore);
  private readonly trainer = inject(TrainerPreferences);
  private fingerprints = new WeakMap<object, string>();
  private cacheKey = 'rideos.archive.hashes.v1';
  private hashes: Record<string,string> = {};
  private async fingerprint(value: object) {
    const previous = this.fingerprints.get(value);
    if (previous) return previous;
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
    const result = Array.from(digest, b => b.toString(16).padStart(2,'0')).join('');
    this.fingerprints.set(value,result);
    return result;
  }

  private invalidate() {
    this.hashes = {};
    this.fingerprints = new WeakMap();
    try { localStorage.removeItem(this.cacheKey); } catch { /* Cache is optional. */ }
  }
  private pending = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor() {
    if (!this.android) return;
    try { this.hashes = JSON.parse(localStorage.getItem(this.cacheKey) || '{}') ?? {}; } catch { /* Rebuild copies. */ }
    void folder.status().then(state => this.enabled.set(state.enabled)).catch(() => this.message.set('Folder unavailable'));
    effect(cleanup => {
      if (!this.enabled() || !this.store.ready()) return;
      this.store.history();
      this.store.routes();
      this.store.templates();
      this.store.scheduled();
      this.trainer.value();
      this.timer = setTimeout(() => void this.sync(), 1200);
      cleanup(() => clearTimeout(this.timer));
    });
  }

  async connect() {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      await folder.choose();
      this.invalidate();
      this.pending = this.enabled();
      this.enabled.set(true);
      this.message.set('RideOS folder linked');
    } catch (e) { this.error(e); }
    finally { this.busy.set(false); }
    if (this.pending) await this.sync();
  }

  async disconnect() {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      await folder.disconnect();
      this.enabled.set(false);
      this.pending = false;
      this.message.set('Folder disconnected. Existing copies kept.');
    } catch (e) { this.error(e); }
    finally { this.busy.set(false); }
  }

  private error(e: unknown) {
    this.message.set(e instanceof Error ? e.message : 'Could not update RideOS folder.');
  }

  private async write(path: string, parts: Iterable<string>) {
    let first = true;
    for (const chunk of archiveChunks(parts)) {
      await folder.write({path,first,...chunk});
      first = false;
    }
  }

  async sync(force = false) {
    if (!this.enabled() || !this.store.ready()) return;
    if (this.busy()) { this.pending = true; return; }
    if (this.store.storageWarning()) {
      this.message.set('Local storage error. Automatic backup paused.');
      return;
    }
    if (force) this.invalidate();
    this.busy.set(true);
    this.message.set('Saving to RideOS…');
    try {
      do {
        this.pending = false;
        const state = await folder.status();
        if (!state.enabled) throw Error('Choose your RideOS folder again.');
        const sections = {
          history: this.store.history(), routes: this.store.routes(),
          scheduled: this.store.scheduled(), templates: this.store.templates()
        };
        const next: Record<string,string> = {};
        const prefs = this.trainer.value();
        if (prefs.trainerName || prefs.trainerId) {
          const {trainerId, autoControlOptIn, ...preferences} = prefs;
          next['trainer.json'] = await this.fingerprint(preferences);
          if (next['trainer.json'] !== this.hashes['trainer.json']) {
            await this.write('trainer.json', [JSON.stringify(preferences,null,2)]);
          }
        }
        for (const ride of sections.history) {
          const dir = rideDirectory(ride.id,ride.start);
          next[dir] = await this.fingerprint(ride);
          if (next[dir] === this.hashes[dir]) continue;
          await this.write(dir+'/ride.json',[JSON.stringify(ride)]);
          if (ride.trainerDiagnostics) {
            await this.write(dir+'/trainer.json',[JSON.stringify({rideId:ride.id,...ride.trainerDiagnostics})]);
          }

        }
        for (const route of sections.routes) {
          const path = 'Routes/'+archiveId(route.id)+'.json';
          next[path] = await this.fingerprint(route);
          if (next[path] !== this.hashes[path]) await this.write(path,[JSON.stringify(route)]);
        }
        // Rotate only when library content changes. Reopening or pairing a trainer
        // must not evict the last distinct backup.
        const {'trainer.json': trainerHash, ...records} = next;
        if (Object.values(sections).some(items => items.length)) {
          next['library'] = await this.fingerprint({records, scheduled: sections.scheduled, templates: sections.templates});
          if (next['library'] !== this.hashes['library']) {
            await this.write('Backups/RideOS-' + state.key + '-' + state.slot + '.json',
              backupParts(sections, new Date().toISOString()));
          }
        }
        this.hashes = next;
        try { localStorage.setItem(this.cacheKey,JSON.stringify(next)); } catch { /* Retry on restart. */ }
        this.message.set('RideOS · ' + sections.history.length + ' rides · ' + sections.routes.length +
          ' routes · ' + new Date().toLocaleTimeString());
      } while (this.pending);
    } catch (e) { this.error(e); }
    finally { this.busy.set(false); }
  }
}
