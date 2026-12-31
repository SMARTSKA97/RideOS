/** Use stable IDs rather than user-entered route names as file paths. */
export function archiveId(id: string) {
  if (/^[a-zA-Z0-9-]{1,100}$/.test(id)) return id;
  return '_' + Array.from(new TextEncoder().encode(id), b => b.toString(16).padStart(2,'0')).join('');
}

export function rideDirectory(id: string, start: number) {
  const day = new Date(start).toISOString().slice(0,10);
  return 'Historical rides/' + day.slice(0,4) + '/' + day + '-' + archiveId(id);
}

/** Limit bridge messages without splitting a UTF-16 surrogate pair. */
export function* archiveChunks(parts: Iterable<string>) {
  const size = 128 * 1024;
  let pending = '';
  for (const part of parts) {
    pending += part;
    while (pending.length > size) {
      const code = pending.charCodeAt(size-1);
      const end = code >= 0xd800 && code <= 0xdbff ? size-1 : size;
      yield {text: pending.slice(0,end), last: false};
      pending = pending.slice(end);
    }
  }
  yield {text: pending, last: true};
}

export function* backupParts(sections: Record<string, readonly unknown[]>, exportedAt: string) {
  yield '{"schema":"rideos-backup-v1","exportedAt":' + JSON.stringify(exportedAt);
  for (const [name, items] of Object.entries(sections)) {
    yield ',' + JSON.stringify(name) + ':[';
    for (let i=0; i<items.length; i++) {
      if (i) yield ',';
      yield JSON.stringify(items[i]);
    }
    yield ']';
  }
  yield '}';
}
