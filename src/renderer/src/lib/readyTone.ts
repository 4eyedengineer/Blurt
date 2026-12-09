/**
 * The short "you can talk now" tone for the push-to-talk overlay. Opening the mic takes about a second, so the pill looks
 * ready before audio flows; play this only from the first PCM chunk (see useOverlayPushToTalk), never from the keypress.
 *
 * It lands inside the recorded audio, so it is a short 880Hz sine that the model won't transcribe. The gain ramps at both
 * ends keep it a tick: a hard edge is a broadband click that survives echo cancellation. Not deliberately quiet - a
 * quieter version was inaudible in practice.
 */

const FREQUENCY_HZ = 880
const DURATION_S = 0.11
const PEAK_GAIN = 0.22
/** Attack/release of the gain envelope - long enough to avoid a click, short enough to stay inside DURATION_S. */
const RAMP_S = 0.012

let context: AudioContext | null = null

/** Lazily created and then reused - constructing an AudioContext per beep would itself cost more than the beep lasts. */
function getContext(): AudioContext {
  if (!context || context.state === 'closed') context = new AudioContext()
  return context
}

/** Never throws or rejects: a failed beep must not take down a working dictation. */
export function playReadyTone(): void {
  void playToneAsync()
}

async function playToneAsync(): Promise<void> {
  try {
    const ctx = getContext()
    // Resume BEFORE scheduling, and wait: a suspended context's clock doesn't advance, so a 0.1s tone scheduled against
    // `currentTime` can be over before it starts. The overlay never gets a user gesture to resume the context implicitly.
    if (ctx.state === 'suspended') await ctx.resume()

    const now = ctx.currentTime
    const oscillator = ctx.createOscillator()
    const gain = ctx.createGain()

    oscillator.type = 'sine'
    oscillator.frequency.setValueAtTime(FREQUENCY_HZ, now)

    gain.gain.setValueAtTime(0, now)
    gain.gain.linearRampToValueAtTime(PEAK_GAIN, now + RAMP_S)
    gain.gain.setValueAtTime(PEAK_GAIN, now + DURATION_S - RAMP_S)
    gain.gain.linearRampToValueAtTime(0, now + DURATION_S)

    oscillator.connect(gain)
    gain.connect(ctx.destination)
    oscillator.start(now)
    oscillator.stop(now + DURATION_S)
    oscillator.onended = () => {
      oscillator.disconnect()
      gain.disconnect()
    }
  } catch {
    // See playReadyTone.
  }
}
