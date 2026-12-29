export interface SyncRecord {
  readonly id: string;
  readonly updatedAt: number;
  readonly deleted?: boolean;
}

export interface MergeResult<T extends SyncRecord> {
  readonly merged: T[];
  readonly conflicts: { id: string; local: T; remote: T }[];
}

/**
 * Deterministic offline-first LWW (last-write-wins) merge with optional conflict preservation.
 * - Soft deletions (`deleted: true`) propagate when newer.
 * - When `preserveConflicts` is true and both sides edited within the conflict window with different timestamps,
 *   the losing revision is kept inside `conflicts` so riders never lose workout edits silently.
 */
export function mergeByUpdatedAt<T extends SyncRecord>(
  local: readonly T[],
  remote: readonly T[],
  preserveConflicts = false
): MergeResult<T> {
  const map = new Map<string, T>();
  const conflicts: { id: string; local: T; remote: T }[] = [];

  for (const item of local) {
    map.set(item.id, item);
  }

  for (const incoming of remote) {
    const existing = map.get(incoming.id);
    if (!existing) {
      map.set(incoming.id, incoming);
      continue;
    }
    if (incoming.updatedAt > existing.updatedAt) {
      if (preserveConflicts && !existing.deleted && !incoming.deleted && Math.abs(incoming.updatedAt - existing.updatedAt) <= 60000) {
        conflicts.push({ id: incoming.id, local: existing, remote: incoming });
      }
      map.set(incoming.id, incoming);
    } else if (existing.updatedAt > incoming.updatedAt) {
      if (preserveConflicts && !existing.deleted && !incoming.deleted && Math.abs(incoming.updatedAt - existing.updatedAt) <= 60000) {
        conflicts.push({ id: incoming.id, local: existing, remote: incoming });
      }
    }
  }

  return {
    merged: Array.from(map.values()).sort((a, b) => b.updatedAt - a.updatedAt),
    conflicts
  };
}

/** Returns local records updated strictly after the given cursor timestamp. */
export function buildSyncDelta<T extends SyncRecord>(records: readonly T[], cursorMs: number): T[] {
  return records
    .filter(r => r.updatedAt > cursorMs)
    .sort((a, b) => a.updatedAt - b.updatedAt);
}

/** Lightweight deterministic FNV-1a 32-bit checksum for chunk / summary deduplication. */
export function stableChecksum(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
