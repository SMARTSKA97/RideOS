let ctx: AudioContext | undefined;

/**
 * Plays a short subtle countdown tone (and gentle vibration on mobile)
 * for 3-2-1 interval transitions. Fails silently if blocked by autoplay policy.
 */
export function playCueBeep(final = false) {
  try {
    navigator.vibrate?.(final ? [60, 40, 60] : 35);
  } catch { /* Vibration unsupported. */ }

  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    ctx ??= new AudioCtx();
    if (ctx.state === 'suspended') void ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = final ? 960 : 640;
    gain.gain.value = 0.08;
    osc.connect(gain);
    gain.connect(ctx.destination);
    const now = ctx.currentTime;
    osc.start(now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + (final ? 0.22 : 0.11));
    osc.stop(now + (final ? 0.24 : 0.12));
  } catch { /* Audio blocked or unavailable. */ }
}
