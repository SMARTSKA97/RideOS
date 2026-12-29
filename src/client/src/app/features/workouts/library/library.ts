import { ChangeDetectionStrategy, Component, input, output, signal } from '@angular/core';
import { schedule, type Workout } from '@workout/ride';

type Template = { name: string; workout: Workout };

function openLibrary(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('rideos-templates', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('templates', { keyPath: 'name' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Database blocked'));
  });
}

@Component({
  selector: 'ride-library',
  templateUrl: './library.html',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class Library {
  readonly draft = input.required<Workout>();
  readonly valid = input.required<boolean>();
  readonly selected = output<Workout>();
  readonly templates = signal<Template[]>([]);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly deleting = signal('');

  ngOnInit() { void this.refresh(); }

  async save(input: HTMLInputElement) {
    const name = input.value.trim();
    if (!this.valid() || !name || name.length > 48) {
      this.message.set('Enter a name of up to 48 characters and check your intervals.');
      return;
    }
    const workout = this.draft();
    if (await this.refresh(store => store.add({ name, workout }))) {
      input.value = '';
      this.message.set('Saved on this device.');
    }
  }

  async remove(name: string) {
    if (await this.refresh(store => store.delete(name))) this.message.set('Removed from this device.');
    this.deleting.set('');
  }

  private async refresh(write?: (store: IDBObjectStore) => void) {
    if (this.busy()) return false;
    this.busy.set(true);
    this.message.set('');
    let db: IDBDatabase | undefined;
    try {
      db = await openLibrary();
      const tx = db.transaction('templates', write ? 'readwrite' : 'readonly');
      const store = tx.objectStore('templates');
      write?.(store);
      const list = store.getAll();
      const rows = await new Promise<Template[]>((resolve, reject) => {
        tx.oncomplete = () => resolve(list.result);
        tx.onabort = () => reject(tx.error);
      });
      const usable = rows.filter(row => {
        try { schedule(row.workout); return typeof row.name === 'string'; }
        catch { return false; }
      });
      this.templates.set(usable);
      return true;
    } catch (error) {
      this.message.set(error instanceof DOMException && error.name === 'ConstraintError'
        ? 'Name already used. Choose a different name.'
        : 'Local library unavailable. You can still apply this workout.');
      return false;
    } finally {
      db?.close();
      this.busy.set(false);
    }
  }
}
