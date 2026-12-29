import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

export async function deliver(blob: Blob, name: string, share = false) {
  if (Capacitor.isNativePlatform()) {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
    const { uri } = await Filesystem.writeFile({path: name, directory: Directory.Cache, data});
    await Share.share({ title: name, files: [uri], dialogTitle: 'Save or share your ride' });
    return;
  }
  if (share) {
    const files = [new File([blob], name, {type: blob.type})];
    if (navigator.canShare?.({files})) return navigator.share({files});
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
