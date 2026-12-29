import { Injectable, signal } from '@angular/core';
import { APP_CONFIG } from './config';

const { name: DB_NAME, keyStore: KEY_STORE, dataStore: DATA_STORE, masterKeyId: MASTER_KEY_ID, intervalsRecordId: INTERVALS_RECORD_ID, syncKeyRecordId: SYNC_KEY_RECORD_ID } = APP_CONFIG.secretsDb;

interface EncryptedRecord {
  id: string;
  iv: Uint8Array;
  cipher: ArrayBuffer;
  updatedAt: number;
}

export interface IntervalsCredentials {
  athleteId: string;
  apiKey: string;
}

function openSecretsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KEY_STORE)) db.createObjectStore(KEY_STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(DATA_STORE)) db.createObjectStore(DATA_STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Secrets database blocked'));
  });
}

async function getOrCreateMasterKey(db: IDBDatabase): Promise<CryptoKey> {
  const existing = await new Promise<CryptoKey | undefined>((resolve, reject) => {
    const tx = db.transaction(KEY_STORE, 'readonly');
    const req = tx.objectStore(KEY_STORE).get(MASTER_KEY_ID);
    tx.oncomplete = () => resolve((req.result as { key?: CryptoKey } | undefined)?.key);
    tx.onabort = () => reject(tx.error);
  });
  if (existing) return existing;

  // Non-extractable AES-GCM-256 key kept solely inside IndexedDB on this device.
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(KEY_STORE, 'readwrite');
    tx.objectStore(KEY_STORE).put({ id: MASTER_KEY_ID, key });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  return key;
}

/**
 * Local AES-GCM-256 encrypted credential vault for personal API keys & sync keys.
 * - Never writes plaintext secrets to localStorage or backup exports.
 * - Requires a secure context (HTTPS, localhost, or Capacitor Android WebView).
 */
@Injectable({ providedIn: 'root' })
export class SecretsVault {
  readonly available = typeof crypto !== 'undefined' && !!crypto.subtle;
  readonly hasIntervalsKey = signal(false);
  readonly hasSyncKey = signal(false);
  readonly athleteId = signal('');
  readonly status = signal('');

  constructor() {
    void this.refreshState();
  }

  async refreshState() {
    if (!this.available) return;
    try {
      const creds = await this.loadIntervalsKey();
      this.hasIntervalsKey.set(!!creds?.apiKey);
      this.athleteId.set(creds?.athleteId ?? '');
      this.hasSyncKey.set(!!(await this.loadSyncKey()));
    } catch {
      this.hasIntervalsKey.set(false);
      this.hasSyncKey.set(false);
    }
  }

  async saveIntervalsKey(athleteId: string, apiKey: string): Promise<boolean> {
    if (!this.available) {
      this.status.set('Requires HTTPS / app context');
      return false;
    }
    const cleanKey = apiKey.trim();
    const cleanAthlete = athleteId.trim();
    if (!cleanKey) {
      this.status.set('Enter API key');
      return false;
    }
    const ok = await this.encryptRecord(INTERVALS_RECORD_ID, JSON.stringify({ athleteId: cleanAthlete, apiKey: cleanKey }));
    if (ok) {
      this.hasIntervalsKey.set(true);
      this.athleteId.set(cleanAthlete);
      this.status.set('Encrypted & saved locally');
    } else {
      this.status.set('Could not encrypt on this device');
    }
    return ok;
  }

  async loadIntervalsKey(): Promise<IntervalsCredentials | null> {
    const raw = await this.decryptRecord(INTERVALS_RECORD_ID);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as IntervalsCredentials;
      return parsed?.apiKey ? parsed : null;
    } catch {
      return null;
    }
  }

  async clearIntervalsKey() {
    await this.deleteRecord(INTERVALS_RECORD_ID);
    this.hasIntervalsKey.set(false);
    this.athleteId.set('');
    this.status.set('Cleared');
  }

  async saveSyncKey(syncKey: string): Promise<boolean> {
    if (!this.available) return false;
    const clean = syncKey.trim();
    if (!clean) {
      await this.clearSyncKey();
      return true;
    }
    const ok = await this.encryptRecord(SYNC_KEY_RECORD_ID, clean);
    if (ok) this.hasSyncKey.set(true);
    return ok;
  }

  async loadSyncKey(): Promise<string | null> {
    const raw = await this.decryptRecord(SYNC_KEY_RECORD_ID);
    const clean = raw?.trim();
    return clean || null;
  }

  async clearSyncKey() {
    await this.deleteRecord(SYNC_KEY_RECORD_ID);
    this.hasSyncKey.set(false);
  }

  private async encryptRecord(id: string, plaintext: string): Promise<boolean> {
    let db: IDBDatabase | undefined;
    try {
      db = await openSecretsDb();
      const master = await getOrCreateMasterKey(db);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        master,
        new TextEncoder().encode(plaintext)
      );
      const record: EncryptedRecord = { id, iv, cipher, updatedAt: Date.now() };
      await new Promise<void>((resolve, reject) => {
        const tx = db!.transaction(DATA_STORE, 'readwrite');
        tx.objectStore(DATA_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      return true;
    } catch {
      return false;
    } finally {
      db?.close();
    }
  }

  private async decryptRecord(id: string): Promise<string | null> {
    if (!this.available) return null;
    let db: IDBDatabase | undefined;
    try {
      db = await openSecretsDb();
      const record = await new Promise<EncryptedRecord | undefined>((resolve, reject) => {
        const tx = db!.transaction(DATA_STORE, 'readonly');
        const req = tx.objectStore(DATA_STORE).get(id);
        tx.oncomplete = () => resolve(req.result as EncryptedRecord | undefined);
        tx.onabort = () => reject(tx.error);
      });
      if (!record) return null;
      const master = await getOrCreateMasterKey(db);
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: record.iv as BufferSource },
        master,
        record.cipher
      );
      return new TextDecoder().decode(plain);
    } catch {
      return null;
    } finally {
      db?.close();
    }
  }

  private async deleteRecord(id: string): Promise<void> {
    let db: IDBDatabase | undefined;
    try {
      db = await openSecretsDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db!.transaction(DATA_STORE, 'readwrite');
        tx.objectStore(DATA_STORE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } catch { /* Non-fatal. */ }
    finally { db?.close(); }
  }
}
