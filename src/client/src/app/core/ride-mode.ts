import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

interface RideModeNative {
  setKeepScreenOn(options: { enabled: boolean }): Promise<void>;
  startService(options: { title: string; body: string; paused: boolean }): Promise<void>;
  updateNotification(options: { title: string; body: string; paused: boolean }): Promise<void>;
  showAlert(options: { title: string; body: string }): Promise<void>;
  stopService(): Promise<void>;
  addListener(event: 'rideCommand', cb: (data: { command: 'toggle_pause' | 'stop' }) => void): Promise<PluginListenerHandle>;
}

const RideMode = registerPlugin<RideModeNative>('RideMode');

/** Keeps screen awake natively on Android (FLAG_KEEP_SCREEN_ON) and via Wake Lock on web. */
export async function setScreenAwake(enabled: boolean) {
  if (!Capacitor.isNativePlatform()) return;
  await RideMode.setKeepScreenOn({ enabled }).catch(() => {});
}

export async function startRideNotification(title: string, body: string, paused = false) {
  if (!Capacitor.isNativePlatform()) return;
  await RideMode.startService({ title, body, paused }).catch(() => {});
}

export async function updateRideNotification(title: string, body: string, paused = false) {
  if (!Capacitor.isNativePlatform()) return;
  await RideMode.updateNotification({ title, body, paused }).catch(() => {});
}

export async function showRideAlert(title: string, body: string) {
  if (!Capacitor.isNativePlatform()) return;
  await RideMode.showAlert({ title, body }).catch(() => {});
}

export async function stopRideNotification() {
  if (!Capacitor.isNativePlatform()) return;
  await RideMode.stopService().catch(() => {});
}

export async function listenRideCommands(cb: (command: 'toggle_pause' | 'stop') => void): Promise<PluginListenerHandle | null> {
  if (!Capacitor.isNativePlatform()) return null;
  try {
    return await RideMode.addListener('rideCommand', data => cb(data.command));
  } catch {
    return null;
  }
}
