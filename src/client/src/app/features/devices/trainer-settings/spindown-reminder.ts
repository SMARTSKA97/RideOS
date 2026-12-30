import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { spindownSchedule } from '@workout/trainer/trainer-profile';
import { TrainerPreferences } from '../../../core/trainer-preferences';
import { addDays, localDateKey, RideStore } from '../../../core/store';
import { RideSession } from '../../workouts/ride/ride-session';
import type { SpinTarget } from '@workout/trainer-adapter';

@Component({
  selector: 'ride-spindown-reminder',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:visibilitychange)': 'refresh()' },
  template: `
    @let p = prefs.value();
    @let plan = schedule();
    @if (p.trainerId && (!home() || plan.show || phase() === 'success')) {
      <section class="mb-4 rounded-2xl border border-line bg-panel p-4 text-sm">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <strong class="text-accent">{{plan.due ? 'Spindown due' : 'Trainer spindown'}}</strong>
          <span class="text-xs text-muted">{{p.trainerName}}</span>
        </div>
        <p class="my-2 text-xs text-muted">
          {{plan.last ? 'Last recorded ' + display(plan.last) : 'No spindown recorded yet'}}
          @if (plan.next && !plan.due) { · Next {{display(plan.next)}} }
          @if (plan.due && !plan.show) { · Snoozed until {{display(p.spindownSnoozeUntil!)}} }
        </p>
        @if (!home()) {
          <label class="flex items-center justify-between gap-2">Remind me
            <select #interval class="rounded-lg bg-control p-2" [value]="plan.days" (change)="changeInterval(+interval.value)">
              <option value="0">Off</option>
              <option value="7">Every week</option>
              <option value="14">Every 2 weeks</option>
              <option value="30">Every 30 days</option>
            </select>
          </label>
        }
        @if (supported()) {
          <button type="button" class="my-2 rounded-full bg-accent px-4 py-2 font-bold text-black disabled:opacity-50"
            [disabled]="blocked()" (click)="open(dialog)">Calibrate trainer</button>
          @if (blocked() && !control.calibrating()) {
            <p class="text-xs text-muted">Finish your ride and release trainer control before calibrating.</p>
          }
        } @else {
          <p class="text-xs text-muted">Connect a compatible trainer for guided spindown, or use the manufacturer’s app below.</p>
        }
        <dialog #dialog aria-label="Trainer spindown" class="m-auto w-80 rounded-2xl bg-panel p-5 text-inherit backdrop:bg-black/70"
          (cancel)="$event.preventDefault(); close(dialog)">
          <strong class="text-base">{{p.trainerName}} · Spindown</strong>
          <div class="my-4" aria-live="polite">
            @switch (phase()) {
              @case ('warm') { Warm up as recommended by your trainer manufacturer. When ready, start the test and follow the trainer’s speed cues. }
              @case ('starting') { Waiting for the trainer’s target speed… }
              @case ('running') {
                @if (target(); as t) {
                  @if (t.coast) { Stop pedalling. Let the wheel coast freely while the trainer calibrates. }
                  @else { Aim for {{t.low}}–{{t.high}} km/h. Stay in range until prompted to stop. }
                }
              }
              @case ('success') { Spindown complete. Your calibration date has been saved. }
              @case ('failed') { {{message()}} Stop pedalling and wait for the wheel to stop. Check the trainer before retrying. No date was saved. }
            }
          </div>
          @if (phase() === 'running' && target(); as t) {
            <div class="my-3 text-center text-3xl font-bold tabular-nums">{{speed()?.toFixed(1) ?? '—'}} km/h</div>
            <div class="relative mb-4 h-3 overflow-hidden rounded-full bg-control">
              <div class="h-full bg-accent motion-safe:transition-[width]" [style.width.%]="(speed() ?? 0) * 90 / t.high"></div>
              <div class="absolute inset-y-0 right-[10%] border-x-2 border-current" [style.left.%]="90*t.low/t.high"></div>
            </div>
            @if (speed() === undefined) { <p class="mb-2">Trainer speed unavailable</p> }
          }
          @if (phase() === 'warm') {
            <button type="button" class="rounded-full bg-accent px-4 py-2 font-bold text-black"
              [disabled]="blocked() || !supported()" (click)="start()">Start spindown</button>
          }
          @if (phase() === 'starting' || phase() === 'running') {
            <p class="mb-3 text-xs text-muted">If you cancel, stop pedalling and let the wheel come to a stop.</p>
          }
          <button type="button" class="rounded-full bg-control px-4 py-2" (click)="close(dialog)">
            {{phase() === 'success' || phase() === 'failed' ? 'Close' : 'Cancel'}}
          </button>
        </dialog>
        <details class="mt-2">
          <summary class="cursor-pointer font-semibold">How to calibrate &amp; log a spindown</summary>
          <p class="my-3 text-xs leading-relaxed">
            @if (plan.vanRysel) {
              For a Van Rysel D500 or D900, disconnect the trainer from RideOS, pair it in OneLap Fit and follow the calibration instructions.
              <a class="text-accent underline" href="https://support.decathlon.co.uk/van-rysel-d500-d900" target="_blank" rel="noopener noreferrer">Decathlon guide</a>
            } @else {
              Check your trainer’s manual first. Some trainers calibrate automatically. For a manual spindown, follow the instructions in the manufacturer’s app.
            }
            Return here after a successful calibration. Saving the date only sets your reminder.
          </p>
          <label class="block text-xs">Date completed
            <input #date type="date" required [max]="today()" [value]="today()" class="ml-2 rounded-lg bg-control p-2">
          </label>
          <button type="button" class="mt-3 rounded-full bg-accent px-4 py-2 text-xs font-bold text-black"
            (click)="record(date)">Save spindown date</button>
        </details>
        @if (home()) {
          <button type="button" class="mt-3 rounded-full bg-control px-4 py-2 text-xs" (click)="snooze()">Remind me tomorrow</button>
        } @else if (plan.last) {
          <button type="button" class="mt-3 text-xs text-muted underline" (click)="clear()">Clear saved date</button>
        }
      </section>
    }
  `
})
export class SpindownReminder {
  readonly prefs = inject(TrainerPreferences);
  readonly home = input(false);
  readonly today = signal(localDateKey());
  readonly schedule = computed(() => spindownSchedule(this.prefs.value(), this.today()));
  private readonly timer = setInterval(() => this.refresh(), 60000);

  private readonly session = inject(RideSession);
  private readonly store = inject(RideStore);
  readonly control = this.session.devices.control;
  readonly supported = computed(() => !!this.control.spindownTrainer() &&
    this.control.spindownTrainer() === this.prefs.value().trainerId);
  readonly blocked = computed(() => this.session.locked() || !!this.store.checkpoint() ||
    this.control.busy() || this.control.active() || this.control.calibrating());
  readonly phase = signal<'warm' | 'starting' | 'running' | 'success' | 'failed'>('warm');
  readonly target = signal<SpinTarget | null>(null);
  readonly message = signal('');
  readonly speed = computed(() => {
    const devices = this.session.devices;
    const trainer = devices.sources().find(s => s.id === this.control.spindownTrainer());
    if (trainer?.seen.speed === undefined || trainer.values.speed === undefined ||
        devices.now() - trainer.seen.speed > 3000) return undefined;
    return trainer.values.speed * 3.6;
  });
  private request?: AbortController;
  private openedId = '';

  open(dialog: HTMLDialogElement) {
    this.openedId = this.control.spindownTrainer();
    this.phase.set('warm');
    dialog.showModal();
  }

  async start() {
    if (!this.supported() || this.blocked() || this.openedId !== this.control.spindownTrainer()) return;
    const request = this.request = new AbortController();
    this.phase.set('starting');
    try {
      await this.control.calibrate(this.openedId, request.signal, target => {
        this.target.set(target);
        this.phase.set('running');
      });
      if (request.signal.aborted || this.openedId !== this.prefs.value().trainerId) return;
      this.phase.set('success');
      this.refresh();
      this.prefs.update({spindownDate: this.today(), spindownSnoozeUntil: undefined});
    } catch (error) {
      if (request.signal.aborted) return;
      this.message.set(error instanceof Error && /timed out|No control response/.test(error.message)
        ? 'The trainer took too long to respond.' : 'The trainer did not confirm calibration.');
      this.phase.set('failed');
    }
  }

  close(dialog: HTMLDialogElement) {
    this.request?.abort();
    dialog.close();
    this.phase.set('warm');
  }

  ngOnDestroy() { this.request?.abort(); clearInterval(this.timer); }
  refresh() { this.today.set(localDateKey()); }
  display(day: string) {
    return new Date(day + 'T12:00:00').toLocaleDateString(undefined, { dateStyle: 'medium' });
  }
  changeInterval(days: number) {
    if (days === 0 || days === 7 || days === 14 || days === 30) {
      this.prefs.update({ spindownDays: days, spindownSnoozeUntil: undefined });
    }
  }
  record(date: HTMLInputElement) {
    if (!date.reportValidity() || date.value > localDateKey()) return;
    this.prefs.update({ spindownDate: date.value, spindownSnoozeUntil: undefined });
  }
  clear() { this.prefs.update({ spindownDate: undefined, spindownSnoozeUntil: undefined }); }
  snooze() { this.prefs.update({ spindownSnoozeUntil: addDays(localDateKey(), 1) }); }
}
