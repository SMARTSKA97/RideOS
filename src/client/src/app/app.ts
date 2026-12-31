import { ChangeDetectionStrategy, Component, computed, ElementRef, inject, signal, viewChild } from '@angular/core';
import { Settings, accents } from './core/settings';
import { APP_CONFIG } from './core/config';
import { Navigation } from './core/navigation';
import { RideArchive } from './core/ride-archive';
import { RideStore } from './core/store';
import { SecretsVault } from './core/secrets';
import { IntervalsUploader } from './core/intervals-uploader';
import { SyncClient } from './core/sync';
import { SettingsPanel } from './features/settings/settings';
import { ReleaseNotesPanel } from './features/settings/release-notes';
import { RideSession } from './features/workouts/ride/ride-session';
import { ConnectPage } from './features/devices/connect-page';
import { HomePage } from './features/home/home';
import { WorkoutsPage } from './features/workouts/workouts-page';
import { CreatePage } from './features/create/create-page';
import { HistoryPage } from './features/history/history-page';
import { ActiveRidePage } from './features/workouts/ride/active-ride';
import { Updates } from './core/updates';
import { deliver } from './features/review/files';
import { cogganZones } from '@workout/ftp';
import integrations from './core/integrations.json';
import release from './release.json';

@Component({
  selector: 'ride-app',
  imports: [ConnectPage, HomePage, WorkoutsPage, CreatePage, HistoryPage, ActiveRidePage, SettingsPanel, ReleaseNotesPanel],
  providers: [RideSession],
  host: {
    '[style.--accent]': 'colors[prefs().accent]',
    '[class.black]': 'prefs().black',
    '[class.calm]': 'prefs().calm'
  },
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class App {
  readonly updates = inject(Updates);
  readonly session = inject(RideSession);
  readonly settings = inject(Settings);
  readonly store = inject(RideStore);
  readonly archive = inject(RideArchive);
  readonly secrets = inject(SecretsVault);
  readonly uploader = inject(IntervalsUploader);
  readonly sync = inject(SyncClient);
  readonly nav = inject(Navigation);
  readonly showApiKey = signal(false);

  readonly about = viewChild.required<ElementRef<HTMLDialogElement>>('about');
  readonly profileMenuOpen = signal(false);
  readonly backupStatus = signal('');

  readonly prefs = this.settings.value;
  readonly colors = accents;
  readonly release = release;
  readonly config = APP_CONFIG;
  readonly roadmap = Object.entries(release.roadmap);
  readonly zones = computed(() => cogganZones(this.prefs().ftp));
  readonly intervalsConfigured = !!integrations.apiOrigin;

  readonly wheelPresets = [
    { label: '700×23c', mm: 2096 },
    { label: '700×25c', mm: 2105 },
    { label: '700×28c', mm: 2136 },
    { label: '700×32c', mm: 2155 },
    { label: '29" MTB', mm: 2298 }
  ];

  readonly deviceCount = computed(() => this.session.devices.sources().length);

  readonly showChrome = computed(() => {
    const p = this.nav.page();
    return p !== 'connect' && p !== 'ride';
  });

  readonly bottomTabs = [
    { id: 'home' as const, label: 'Home' },
    { id: 'workouts' as const, label: 'Workouts' },
    { id: 'create' as const, label: 'Create' },
    { id: 'history' as const, label: 'History' }
  ];

  async ngAfterViewInit() {
    if (this.prefs().autoSkipConnect && this.prefs().lastTrainerId && this.nav.page() === 'connect') {
      this.nav.go('home');
    }
    const seen = this.updates.seen();
    let upgrading = !!seen && seen !== release.version;
    if (!seen) {
      try { upgrading = !!localStorage.getItem('rideos.preferences.v1'); } catch { /* Private session. */ }
      if (!upgrading) this.updates.acknowledge();
    }
    if (upgrading) this.about().nativeElement.showModal();
    await this.updates.check();
    if (!upgrading && this.updates.available() && !document.querySelector('dialog[open]') && !this.session.started() &&
        document.visibilityState === 'visible' && !this.session.devices.busy()) {
      this.about().nativeElement.showModal();
    }
  }

  openProfile(dialog: HTMLDialogElement) {
    this.profileMenuOpen.set(false);
    this.backupStatus.set('');
    dialog.showModal();
  }

  openSettings(dialog: HTMLDialogElement) {
    this.profileMenuOpen.set(false);
    dialog.showModal();
  }

  openUpdates() {
    this.profileMenuOpen.set(false);
    this.about().nativeElement.showModal();
  }

  setProfileName(raw: string) {
    const clean = raw.trim().slice(0, 32);
    if (clean) this.settings.update({ username: clean });
  }

  setProfileFtp(raw: number) {
    if (Number.isInteger(raw) && raw >= 30 && raw <= 800) {
      this.settings.update({ ftp: raw });
    }
  }

  setWheel(mm: number) {
    if (Number.isInteger(mm) && mm >= 500 && mm <= 3000) {
      this.settings.update({ wheelMm: mm });
    }
  }

  async exportBackup() {
    const blob = new Blob([this.store.exportBackupJson()], { type: 'application/json' });
    await deliver(blob, `RideOS-backup-${new Date().toISOString().slice(0, 10)}.json`);
    this.backupStatus.set('Backup saved');
  }

  async importBackup(file?: File) {
    if (!file) return;
    try {
      const count = await this.store.importBackupJson(await file.text());
      this.backupStatus.set(`Restored ${count} items`);
    } catch (err) {
      this.backupStatus.set(err instanceof Error ? err.message : 'Invalid backup');
    }
  }

  async saveApiKey(athleteInput: HTMLInputElement, keyInput: HTMLInputElement) {
    const ok = await this.secrets.saveIntervalsKey(athleteInput.value, keyInput.value);
    if (ok) {
      keyInput.value = '';
      this.showApiKey.set(false);
    }
  }
}
