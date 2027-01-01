import { ChangeDetectionStrategy, Component, HostListener, input, signal } from '@angular/core';
import type { Activity } from '@workout/activity';
import { fit } from '@workout/formats';
import config from '../../core/integrations.json';

@Component({
  selector: 'ride-strava',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="my-3 text-sm">
      @if (activityId()) {
        <a class="block rounded-xl bg-control p-3 text-center text-accent" target="_blank" rel="noopener"
          [href]="'https://www.strava.com/activities/' + activityId()">View on Strava ↗</a>
      } @else if (configured) {
        <p>RideOS requests activity read access to check indoor status after upload.</p>
        <button class="w-full rounded-xl border-none bg-[#bf3900] py-3 font-bold text-white"
          type="button" [disabled]="busy() || pending()" (click)="connect()">Upload to Strava</button>
        @if (state() && !busy()) {
          <p class="my-2">Authorize in Strava. If this screen does not update, paste the one-time receipt below.</p>
          <input #receipt type="password" autocomplete="off" class="w-full" aria-label="Strava receipt"
            placeholder="One-time receipt" (input)="value.set(receipt.value.trim())">
          <p class="my-2 text-xs text-muted">Indoor FIT excludes route coordinates. Strava privacy settings apply.</p>
          <button type="button" class="w-full rounded-xl bg-accent py-3 text-black" [disabled]="!valid()"
            (click)="upload()">Send this workout</button>
        }
      } @else {
        <details class="rounded-xl bg-control p-3"><summary>Strava · Setup needed</summary>
          <p class="mt-2">Direct uploads require a RideOS server configured for Strava. You can still save FIT under Export and share.</p>
          <a href="https://www.strava.com/upload/select" target="_blank" rel="noopener" class="text-accent">Open Strava file upload ↗</a>
        </details>
      }
      @if (message()) { <p role="status" class="mt-2">{{message()}}</p> }
    </div>`
})
export class Strava {
  readonly ride = input.required<Activity>();
  readonly configured = /^https:\/\/[^/]+$|^http:\/\/localhost:\d+$/.test(config.apiOrigin);
  private readonly base = config.apiOrigin + '/api/v1/strava';
  private popup: Window | null = null;
  private selected = '';
  readonly state = signal('');
  readonly value = signal('');
  readonly message = signal('');
  readonly busy = signal(false);
  readonly pending = signal(false);
  readonly activityId = signal<number | null>(null);

  connect() {
    if (!this.configured || this.busy() || this.ride().mode === 'Simulator') return;
    if (!this.ride().events.length) {
      this.message.set('This import has no timer events. RideOS cannot create a FIT file for Strava.');
      return;
    }
    this.selected = this.ride().id;
    try {
      const previous = localStorage.getItem('rideos.strava.' + this.selected);
      if (previous && Number(previous) > 0) { this.activityId.set(Number(previous)); return; }
    } catch { /* Private browsing may disable storage. */ }
    this.message.set('');
    this.value.set('');
    if (!globalThis.isSecureContext) {
      this.message.set('Open RideOS over HTTPS or localhost to authorize Strava.');
      return;
    }
    this.state.set(crypto.randomUUID());
    this.popup = window.open(this.base + '/authorize?state=' + this.state(), '_blank');
  }

  @HostListener('window:message', ['$event'])
  receive(event: MessageEvent) {
    if (!this.popup || event.source !== this.popup || event.origin !== config.apiOrigin ||
        !Array.isArray(event.data) || event.data[0] !== this.state() || typeof event.data[1] !== 'string') return;
    this.value.set(event.data[1]);
    this.popup.close();
  }

  valid() {
    return this.selected === this.ride().id && !!this.state() &&
      /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(this.value());
  }

  async upload() {
    const ride = this.ride();
    if (!this.valid() || !this.configured || this.busy() || ride.mode === 'Simulator' || !ride.rows.length) return;
    let bytes: Uint8Array;
    try {
      bytes = fit(ride);
    } catch {
      this.message.set('Could not prepare the FIT file. Nothing was sent.');
      return;
    }
    if (bytes.length > 2500000) {
      this.message.set('This file exceeds the server limit. Save FIT under Export and share.');
      return;
    }
    this.busy.set(true);
    this.message.set('Sending FIT and checking Strava processing…');
    try {

      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
      const res = await fetch(this.base + '/upload', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
        body: JSON.stringify({ rideId: ride.id, state: this.state(), receipt: this.value(), fit: btoa(binary) })
      });
      if (res.status === 403) { this.message.set('Receipt expired or invalid. Authorize again.'); return; }
      if (res.status === 202) {
        this.pending.set(true);
        this.message.set('Strava is processing this workout. Check Strava before trying again.');
        return;
      }
      if (!res.ok) throw Error();
      const { activity, indoor } = await res.json();
      if (!Number.isSafeInteger(activity) || activity <= 0) throw Error();
      this.activityId.set(activity);
      this.message.set(indoor === true ? 'Uploaded and verified as indoor or virtual.' :
        indoor === false ? 'Warning: Strava shows an outdoor activity. Mark it Indoor before sharing.' :
        'Uploaded. Check indoor status on Strava before sharing.');
      try { localStorage.setItem('rideos.strava.' + ride.id, String(activity)); } catch { /* Session only. */ }
    } catch {
      this.message.set('Upload unconfirmed. Check Strava for this workout before retrying.');
    } finally {
      this.state.set('');
      this.value.set('');
      this.busy.set(false);
    }
  }
}
