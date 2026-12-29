/**
 * Centralized application configuration.
 * Keeps external URLs, storage keys and sync limits in one place instead of scattering literals across services.
 */
export const APP_CONFIG = {
  githubRepo: 'SMARTSKA97/RideOS',
  githubReleasesUrl: 'https://github.com/SMARTSKA97/RideOS/releases',
  githubLatestReleaseApi: 'https://api.github.com/repos/SMARTSKA97/RideOS/releases/latest',
  intervalsApiBase: 'https://intervals.icu/api/v1',
  stravaUploadUrl: 'https://www.strava.com/upload/select',
  sync: {
    telemetryChunkSize: 500,
    maxRidesPerSync: 100
  },
  storageKeys: {
    preferences: 'rideos.preferences.v1',
    syncUrl: 'rideos.sync.url.v1',
    riderId: 'rideos.rider.id.v1',
    syncCursor: 'rideos.sync.cursor.v1',
    seenRelease: 'rideos.seenRelease'
  },
  secretsDb: {
    name: 'rideos-secrets',
    keyStore: 'keys',
    dataStore: 'secrets',
    masterKeyId: 'aes-gcm-master',
    intervalsRecordId: 'intervals-api-key',
    syncKeyRecordId: 'sync-api-key'
  }
} as const;
