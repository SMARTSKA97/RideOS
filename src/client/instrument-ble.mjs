// Capacitor BLE 9 discards notification metadata. Keep the hook local to
// this locked dependency and fail visibly if an upgrade changes the bridge.
import { readFileSync, writeFileSync } from 'node:fs';
const root = new URL('./node_modules/@capacitor-community/bluetooth-le/', import.meta.url);
function instrument(path, before, after) {
  const file = new URL(path, root);
  const source = readFileSync(file, 'utf8');
  if (source.includes(after)) return;
  if (source.split(before).length !== 2) throw Error('Review BLE timestamp hook in ' + path);
  writeFileSync(file, source.replace(before, () => after));
}
instrument('android/src/main/java/com/capacitorjs/community/plugins/bluetoothle/BluetoothLe.kt',
  'notifyListeners(key, ret)',
  'ret.put("nativeReceivedAt", android.os.SystemClock.elapsedRealtime())\n                    notifyListeners(key, ret)');
instrument('dist/esm/bleClient.js',
  'callback(this.convertValue(event === null || event === void 0 ? void 0 : event.value));',
  'const data = this.convertValue(event?.value); if (data && Number.isFinite(event?.nativeReceivedAt)) data.nativeReceivedAt = event.nativeReceivedAt; callback(data);');
