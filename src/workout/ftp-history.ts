import type { Activity } from './activity';

export type FtpEntry = { effectiveMs: number; watts: number };

export function activityFtp(ride: Pick<Activity, 'ftpW' | 'start'>, history: readonly FtpEntry[], fallback: number) {
  if (ride.ftpW !== undefined) return ride.ftpW;
  let match: FtpEntry | undefined;
  for (const entry of history) {
    if (entry.effectiveMs <= ride.start && (!match || entry.effectiveMs >= match.effectiveMs)) match = entry;
  }
  return match?.watts ?? fallback;
}
