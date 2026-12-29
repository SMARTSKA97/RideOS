import { ChangeDetectionStrategy, Component, input, signal } from '@angular/core';
import { type Activity } from '@workout/activity';
import { fit } from '@workout/formats';
import config from '../../core/integrations.json';

function base64(bytes: Uint8Array) {
  let result = '';
  for (let i = 0; i < bytes.length; i += 8192) result += String.fromCharCode(...bytes.subarray(i, i+8192));
  return btoa(result);
}

@Component({
  selector: 'ride-intervals',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <details class="my-3 rounded-2xl border border-line p-3">
      <summary class="cursor-pointer font-semibold text-accent">Upload to Intervals.icu</summary>
      @if (!configured) {
        <p>Online upload is not configured for this build. Export FIT and import it in Intervals.icu.</p>
      } @else if (!link()) {
        <p>This sends this ride’s FIT file, including any heart rate data, through the RideOS server to Intervals.icu.</p>
        <button [disabled]="sent()" (click)="prepare()">Connect for this ride</button>
      } @else {
        <p><a [href]="link()" target="_blank" rel="noopener noreferrer">Authorize on Intervals.icu ↗</a></p>
        <label>One-time value from the authorization page
          <input #code type="password" autocomplete="off" class="my-2 w-full rounded-xl bg-control p-3">
        </label>
        <button [disabled]="busy()" (click)="upload(code.value.trim()); code.value = ''">Send FIT</button>
      }
      <p role="status">{{message()}}</p>
    </details>
  `
})
export class Intervals {
  readonly ride = input.required<Activity>();
  readonly configured = /^https:\/\/[^/]+$|^http:\/\/localhost:\d+$/.test(config.apiOrigin);
  private readonly base = config.apiOrigin + '/api/v1/intervals';
  private state = '';
  private verifier = '';
  readonly link = signal('');
  readonly busy = signal(false);
  readonly sent = signal(false);
  readonly message = signal('');

  async prepare() {
    const id = this.ride().id;
    try {
      if (localStorage.getItem('rideos.upload.' + id)) {
        this.message.set('This activity was already sent.');
        this.sent.set(true);
        return;
      }
    } catch { /* Session-only duplicate guard. */ }
    if (!globalThis.isSecureContext) {
      this.message.set('Open RideOS on HTTPS or localhost to connect Intervals.icu.');
      return;
    }
    this.state = crypto.randomUUID();
    this.verifier = base64(crypto.getRandomValues(new Uint8Array(32))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(this.verifier));
    const challenge = base64(new Uint8Array(digest)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
    this.link.set(this.base + '/authorize?' + new URLSearchParams({challenge,state:this.state}));
    this.message.set('');
  }

  async upload(value: string) {
    const r = this.ride();
    if (this.busy() || this.sent() || !this.configured || r.mode === 'Simulator') return;
    if (!value.startsWith(this.state + '.')) {
      this.message.set('Use the value from this authorization session.');
      return;
    }
    this.busy.set(true);
    this.message.set('Sending ride…');
    try {
      const response = await fetch(this.base + '/upload', {
        method:'POST', headers:{'Content-Type':'application/json'}, redirect:'error',
        body:JSON.stringify({rideId:r.id, verifier:this.verifier, code:value.slice(this.state.length + 1), fit:base64(fit(r))})
      });
      if (response.status === 403) { this.message.set('Authorization expired or denied. Connect again.'); return; }
      if (!response.ok) throw Error();
      this.sent.set(true);
      this.message.set('Ride sent to Intervals.icu.');
      try { localStorage.setItem('rideos.upload.' + r.id, 'sent'); } catch { /* Already marked in memory. */ }
    } catch {
      this.message.set('Upload unconfirmed. Check Intervals.icu before trying again.');
    } finally {
      this.link.set('');
      this.verifier = '';
      this.busy.set(false);
    }
  }
}
