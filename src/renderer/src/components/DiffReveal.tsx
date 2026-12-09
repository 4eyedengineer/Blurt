import { useEffect, useState } from 'react'
import type { DiffToken } from '../lib/wordDiff'
import './DiffReveal.css'

export interface DiffRevealProps {
  tokens: DiffToken[]
  /** Tighter single-line styling + a shorter settle transition, for the push-to-talk overlay pill. */
  compact?: boolean
}

/** Delay before the CSS "settling" class is added, so the browser paints the initial (unfaded) state first. */
const SETTLE_START_DELAY_MS = 60

/**
 * Inline word-diff shown briefly after a cleanup or voice-edit: removed words strike through and fade, changed words'
 * highlight fades, then the gaps close so it ends reading like the final text. All CSS (see DiffReveal.css), started by one
 * class toggle after mount; the parent must unmount it once the sequence has had time to finish.
 */
export function DiffReveal({ tokens, compact = false }: DiffRevealProps): React.JSX.Element {
  const [settling, setSettling] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => setSettling(true), SETTLE_START_DELAY_MS)
    return () => clearTimeout(timer)
  }, [])

  const className = [
    'diff-reveal',
    compact && 'diff-reveal--compact',
    settling && 'diff-reveal--settling'
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <span className={className}>
      {tokens.map((token, index) => {
        switch (token.op) {
          case 'equal':
            return <span key={index}>{token.after ?? token.before} </span>
          case 'delete':
            return (
              <span key={index} className="diff-reveal__delete">
                {token.before}{' '}
              </span>
            )
          case 'insert':
            return (
              <span key={index} className="diff-reveal__insert">
                {token.after}{' '}
              </span>
            )
          case 'replace':
            return (
              <span key={index}>
                {/* The separator lives inside the deleted span so it collapses with its word - see DiffReveal.css. */}
                <span className="diff-reveal__delete">{token.before} </span>
                <span className="diff-reveal__insert">{token.after}</span>{' '}
              </span>
            )
          default:
            return null
        }
      })}
    </span>
  )
}
