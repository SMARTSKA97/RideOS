import { ChangeDetectionStrategy, Component, inject, output } from '@angular/core';
import { Updates } from '../../core/updates';
import { APP_CONFIG } from '../../core/config';
import release from '../../release.json';

@Component({
  selector: 'ride-release-notes',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <button type="button" class="close float-right" (click)="close()">Close</button>
    <small>INSTALLED · v{{release.version}}</small>
    @if (updates.available(); as latest) {
      <h2>Update to v{{latest.version}}</h2>
      @for (line of latest.notes; track $index) { <p>{{line}}</p> }
      <a class="block rounded-2xl bg-accent p-3 text-center font-semibold text-black no-underline"
         [href]="latest.link" target="_blank" rel="noopener">View release &amp; download APK ↗</a>
    }
    <p role="status">{{updates.status()}}</p>
    <button type="button" (click)="updates.check()" [disabled]="updates.checking()">Check again</button>
    <h2 class="mt-5">What’s new in v{{release.version}}</h2>
    <ul class="mt-1.5 list-disc space-y-1 pl-5 text-sm text-muted">
      @for (note of release.notes; track note) {<li>{{note}}</li>}
    </ul>
    @if (release.fixes.length) {
      <h2 class="mt-4">Fixes &amp; improvements</h2>
      <ul class="mt-1.5 list-disc space-y-1 pl-5 text-sm text-muted">
        @for (fix of release.fixes; track fix) {<li>{{fix}}</li>}
      </ul>
    }
    <h2 class="mt-5">Roadmap</h2>
    <div class="mt-1.5 space-y-1 text-sm text-muted">
      @for (item of roadmap; track item[0]) {<p><b class="text-inherit">{{item[0]}}</b> · {{item[1]}}</p>}
    </div>
    @if (history.length) {
      <details class="mt-5 rounded-2xl border border-line bg-bg/50 p-3">
        <summary class="cursor-pointer text-sm font-semibold">Previous releases ({{history.length}})</summary>
        <div class="mt-3 max-h-64 space-y-3 overflow-auto pr-1">
          @for (entry of history; track entry.version) {
            <div class="border-b border-line pb-2.5 last:border-b-0 last:pb-0">
              <div class="flex items-baseline justify-between gap-2">
                <b class="text-sm tabular-nums">v{{entry.version}}</b>
                @if (entry.title) { <span class="text-xs text-muted">{{entry.title}}</span> }
              </div>
              <ul class="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted">
                @for (note of entry.notes; track note) {<li>{{note}}</li>}
              </ul>
            </div>
          }
        </div>
      </details>
    }
    <a class="mt-4 inline-block text-sm font-semibold text-accent no-underline" target="_blank" rel="noopener"
       [href]="config.githubReleasesUrl">View all releases on GitHub ↗</a>
  `
})
export class ReleaseNotesPanel {
  readonly updates = inject(Updates);
  readonly release = release;
  readonly history = release.history as readonly { version: string; title?: string; notes: string[] }[];
  readonly config = APP_CONFIG;
  readonly roadmap = Object.entries(release.roadmap);
  readonly closed = output<void>();

  close() {
    this.updates.acknowledge();
    this.closed.emit();
  }
}
