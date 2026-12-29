import { inject, Injectable, signal } from '@angular/core';
import { RideStore } from './store';
import { SecretsVault } from './secrets';
import { Settings } from './settings';
import { APP_CONFIG } from './config';
import { fit } from '@workout/formats';
import { parseIntervalsEvents, type IntervalsEvent } from '@workout/intervals';

/**
 * End-to-end Intervals.icu upload queue worker using personal API key stored in SecretsVault.
 * - Uses external_id = RideOS ride UUID to aid deduplication.
 * - Pauses queue cleanly on HTTP 401/403 (revoked or invalid key).
 * - Keeps transient failures (network, 429, 5xx) queued with exponential backoff tracking.
 * - Never sends Simulator rides.
 */
@Injectable({ providedIn: 'root' })
export class IntervalsUploader {
  private readonly store = inject(RideStore);
  private readonly secrets = inject(SecretsVault);
  private readonly settings = inject(Settings);

  readonly busy = signal(false);
  readonly status = signal('');

  constructor() {
    // Automatically flush queued uploads when device regains connectivity.
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        if (this.secrets.hasIntervalsKey() && this.store.uploadQueue().some(q => q.status === 'queued')) {
          void this.flushQueue();
        }
      });
    }
  }

  async flushQueue(): Promise<{ sent: number; failed: number }> {
    if (this.busy()) return { sent: 0, failed: 0 };
    const creds = await this.secrets.loadIntervalsKey();
    if (!creds?.apiKey || !creds?.athleteId) {
      this.status.set('Save Athlete ID & API key first');
      return { sent: 0, failed: 0 };
    }

    const queued = this.store.uploadQueue().filter(q => q.status === 'queued');
    if (!queued.length) {
      this.status.set('Queue empty');
      return { sent: 0, failed: 0 };
    }

    this.busy.set(true);
    let sent = 0;
    let failed = 0;
    try {
      const authHeader = 'Basic ' + btoa('API_KEY:' + creds.apiKey);
      for (const item of queued) {
        const ride = this.store.history().find(r => r.id === item.rideId);
        if (!ride || ride.mode === 'Simulator' || !ride.rows.length) {
          await this.store.removeUploadItem(item.rideId);
          continue;
        }
        await this.store.updateUploadStatus(item.rideId, 'uploading');
        try {
          const fitBytes = fit(ride);
          const form = new FormData();
          form.append('file', new Blob([fitBytes], { type: 'application/octet-stream' }), `RideOS-${ride.id.slice(0, 8)}.fit`);
          form.append('external_id', ride.id);
          form.append('name', ride.title || 'RideOS Indoor Ride');

          const url = `${APP_CONFIG.intervalsApiBase}/athlete/${encodeURIComponent(creds.athleteId)}/activities`;
          const res = await fetch(url, {
            method: 'POST',
            headers: { Authorization: authHeader },
            body: form
          });

          if (res.ok) {
            await this.store.updateUploadStatus(item.rideId, 'sent');
            sent++;
          } else if (res.status === 401 || res.status === 403) {
            await this.store.updateUploadStatus(item.rideId, 'paused', 'Invalid or revoked API key');
            failed++;
            this.status.set('Key rejected — paused queue');
            break;
          } else {
            await this.store.updateUploadStatus(item.rideId, 'queued', `HTTP ${res.status}`);
            failed++;
          }
        } catch {
          await this.store.updateUploadStatus(item.rideId, 'queued', 'Network error');
          failed++;
        }
      }
      if (!this.status() || sent > 0) {
        this.status.set(failed ? `Sent ${sent}, ${failed} failed` : `Sent ${sent} ride${sent === 1 ? '' : 's'}`);
      }
    } finally {
      this.busy.set(false);
    }
    return { sent, failed };
  }

  /**
   * Download upcoming planned cycling workouts from Intervals.icu into the local calendar for offline riding.
   * Uses deterministic IDs (`intervals-<eventId>`) so re-importing never duplicates events.
   */
  async importPlannedWorkouts(days = 14): Promise<number> {
    if (this.busy()) return 0;
    const creds = await this.secrets.loadIntervalsKey();
    if (!creds?.apiKey || !creds?.athleteId) {
      this.status.set('Save Athlete ID & API key first');
      return 0;
    }

    this.busy.set(true);
    try {
      const start = new Date();
      const end = new Date(start.getTime() + days * 86400000);
      const iso = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const authHeader = 'Basic ' + btoa('API_KEY:' + creds.apiKey);
      const url = `${APP_CONFIG.intervalsApiBase}/athlete/${encodeURIComponent(creds.athleteId)}/events?oldest=${iso(start)}&newest=${iso(end)}&category=WORKOUT`;
      const res = await fetch(url, { headers: { Authorization: authHeader } });
      if (res.status === 401 || res.status === 403) {
        this.status.set('Key rejected');
        return 0;
      }
      if (!res.ok) {
        this.status.set(`Import failed (HTTP ${res.status})`);
        return 0;
      }
      const events = (await res.json()) as IntervalsEvent[];
      const drafts = parseIntervalsEvents(events, this.settings.value().ftp);
      for (const draft of drafts) {
        await this.store.upsertScheduled(draft);
      }
      this.status.set(drafts.length ? `Imported ${drafts.length} planned ride${drafts.length === 1 ? '' : 's'}` : 'No planned rides found');
      return drafts.length;
    } catch {
      this.status.set('Offline — could not fetch workouts');
      return 0;
    } finally {
      this.busy.set(false);
    }
  }
}
