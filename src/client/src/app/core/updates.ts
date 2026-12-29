import { Injectable, signal } from '@angular/core';
import release from '../release.json';
import { APP_CONFIG } from './config';

const versionKey = (s: string) => /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(s)
  ? s.split('.').reduce((n, part) => n * 1000 + Number(part), 0) : -1;

@Injectable({providedIn:'root'})
export class Updates {
  readonly available = signal<{version:string; notes:string[]; link:string} | null>(null);
  readonly status = signal('Checking for updates…');
  readonly checking = signal(false);
  private readonly key = APP_CONFIG.storageKeys.seenRelease;

  seen() {
    try { return localStorage.getItem(this.key); } catch { return null; }
  }

  acknowledge() {
    try { localStorage.setItem(this.key, release.version); } catch { /* Private session. */ }
  }

  async check() {
    if (this.checking()) return;
    this.checking.set(true);
    this.status.set('Checking for updates…');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4500);
    try {
      const response = await fetch(APP_CONFIG.githubLatestReleaseApi,
        {signal: controller.signal, cache: 'no-store', credentials: 'omit'});
      if (!response.ok) throw Error();
      const data = await response.json();
      const version = String(data.tag_name).replace(/^v/, '');
      if (versionKey(version) < 0 || data.draft || data.prerelease) throw Error();
      if (versionKey(version) > versionKey(release.version)) {
        this.available.set({version, link: `${APP_CONFIG.githubReleasesUrl}/tag/${data.tag_name}`,
          notes: String(data.body ?? '').slice(0, 6000).split(/\r?\n/).map(n => n.replace(/^[-*#]+\s*/, '').trim()).filter(Boolean)});
        this.status.set('Update available');
      } else {
        this.available.set(null);
        this.status.set('Up to date');
      }
    } catch {
      this.status.set('Could not check GitHub. You can ride offline.');
    } finally {
      clearTimeout(timeout);
      this.checking.set(false);
    }
  }
}
