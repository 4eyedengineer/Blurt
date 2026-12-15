import { useLayoutEffect, useRef } from 'react'
import { useOverlayPushToTalk } from './useOverlayPushToTalk'
import { pasteBadge } from './overlayState'
import { DiffReveal } from '../components/DiffReveal'
import './OverlayApp.css'

/** Boosted the same way MicLevelMeter boosts its bar - raw RMS reads very small even for healthy speech. */
function levelPercent(level: number): number {
  return Math.max(4, Math.min(100, level * 100 * 5))
}

interface TeleprompterProps {
  /** Changes whenever new content streams in - re-pins the scroll position to the bottom line. */
  updateKey: string
  children: React.ReactNode
}

/**
 * Fixed 3-line "teleprompter" viewport, bottom-anchored in pure CSS (`flex-direction: column-reverse`, see OverlayApp.css) so
 * the newest line is always visible. Pinning `scrollTop` on a smooth-scroll container undershot by several pixels in Chromium
 * and clipped the newest line.
 *
 * Only the line-wrap shift is animated, as a FLIP: when the DOM grows, nudge the block down by the height delta with
 * transitions off, then release on the next frame so it eases up to its CSS-anchored position.
 */
function Teleprompter({ updateKey, children }: TeleprompterProps): React.JSX.Element {
  const textRef = useRef<HTMLDivElement>(null)
  const prevHeightRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    const el = textRef.current
    if (!el) return
    const prevHeight = prevHeightRef.current
    const newHeight = el.scrollHeight
    if (prevHeight !== null && newHeight > prevHeight) {
      const delta = newHeight - prevHeight
      el.style.transition = 'none'
      el.style.transform = `translateY(${delta}px)`
      void el.offsetHeight // flush so the pre-growth-looking position paints before animating away from it
      requestAnimationFrame(() => {
        el.style.transition = ''
        el.style.transform = ''
      })
    }
    prevHeightRef.current = newHeight
  }, [updateKey])

  return (
    <div className="overlay-app__transcript">
      <div className="overlay-app__transcript-text" ref={textRef}>
        {children}
      </div>
    </div>
  )
}

/** The push-to-talk pill in the always-on-top overlay window (see src/main/overlay.ts, `#overlay` route in main.tsx). Presentation only; useOverlayPushToTalk drives it. */
export function OverlayApp(): React.JSX.Element {
  const {
    phase,
    live,
    liveText,
    finalText,
    diffTokens,
    micLevel,
    copied,
    pasted,
    pasteMessage,
    cleanupFailed,
    incomplete,
    errorMessage
  } = useOverlayPushToTalk()

  if (phase === 'idle') {
    return <div className="overlay-app overlay-app--hidden" />
  }

  const badge = pasteBadge({ copied, pasted, pasteMessage, cleanupFailed, incomplete })
  // Grey and still until the microphone is capturing (when the ready tone plays), then red and pulsing.
  const dotState =
    phase !== 'recording' ? '' : live ? ' overlay-app__dot--pulse' : ' overlay-app__dot--waiting'

  return (
    <div className="overlay-app" role="status">
      <span className={`overlay-app__dot${dotState}`} />

      <div className="overlay-app__body">
        {phase === 'recording' && (
          <>
            <div className="overlay-app__level-track" aria-hidden="true">
              <div
                className="overlay-app__level-fill"
                style={{ width: `${levelPercent(micLevel)}%` }}
              />
            </div>
            <Teleprompter updateKey={liveText}>
              {liveText || (live ? 'Listening…' : 'Opening mic…')}
            </Teleprompter>
          </>
        )}

        {phase === 'cleaning' && <div className="overlay-app__status">Cleaning up…</div>}

        {phase === 'error' && (
          <div className="overlay-app__status overlay-app__status--error">{errorMessage}</div>
        )}

        {phase === 'revealing' && (
          <Teleprompter updateKey={finalText}>
            <DiffReveal tokens={diffTokens} compact />
          </Teleprompter>
        )}

        {phase === 'done' && (
          <>
            <Teleprompter updateKey={finalText}>{finalText || '(empty)'}</Teleprompter>
            <div
              className={
                badge.isError
                  ? 'overlay-app__badge overlay-app__badge--error'
                  : 'overlay-app__badge'
              }
            >
              {badge.text}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
