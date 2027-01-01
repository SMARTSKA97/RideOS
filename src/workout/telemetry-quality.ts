import type { Packet } from './sensors';

export function inspectPowerPackets(packets: readonly Packet[]) {
  let previous: Packet | undefined;
  let rollovers = 0, duplicateCounters = 0, counterSkips = 0;
  let nativeSamples = 0, maxBridgeDelayChangeMs = 0;
  const gaps: { at: number; ms: number; nativeMs?: number }[] = [];
  for (const packet of packets) {
    if (packet.values.watts === undefined) continue;
    if (packet.nativeReceivedAt !== undefined) nativeSamples++;
    if (previous && previous.source === packet.source) {
      const ms = packet.activeMs - previous.activeMs;
      const elapsed = packet.elapsedMs - previous.elapsedMs;
      if (Math.abs(elapsed - ms) <= 2 && ms >= 0) {
        const nativeMs = packet.nativeReceivedAt !== undefined && previous.nativeReceivedAt !== undefined
          ? packet.nativeReceivedAt - previous.nativeReceivedAt : undefined;
        if (nativeMs !== undefined && nativeMs >= 0) maxBridgeDelayChangeMs = Math.max(maxBridgeDelayChangeMs, Math.abs(elapsed - nativeMs));
        if (ms > 2000) gaps.push({ at: previous.elapsedMs, ms, nativeMs });
        const a = previous.deviceEventCount, b = packet.deviceEventCount;
        if (a !== undefined && b !== undefined) {
          const delta = (b - a + 256) % 256;
          if (!delta) duplicateCounters++;
          if (delta > 1 && delta < 128) counterSkips += delta - 1;
          if (b < a && delta < 128) rollovers++;
        }
      }
    }
    previous = packet;
  }
  return { gaps, nativeSamples, maxBridgeDelayChangeMs, rollovers, duplicateCounters, counterSkips };
}
