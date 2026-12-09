import type { DictationEntry } from '@shared/types'

/**
 * Whether the entry has a saved cleaned original that differs from what is shown, i.e. a revert has something to restore.
 * False for a legacy entry with no cleaned text: reverting to '' would blank the row.
 *
 * Its own module so it is unit-testable without rendering (historyEntry.test.ts) and HistoryScreen.tsx stays component-only for react-refresh.
 */
export function canRevertToCleaned(
  entry: Pick<DictationEntry, 'displayText' | 'cleanedText'>
): boolean {
  return entry.cleanedText !== '' && entry.displayText !== entry.cleanedText
}

/**
 * The best text an entry actually holds, for showing and copying. The raw transcript is the last resort: cleanup can fail
 * after transcription succeeds, leaving a full transcript with empty cleaned/display text, and the row would render blank
 * and copy nothing.
 */
export function bestText(
  entry: Pick<DictationEntry, 'displayText' | 'cleanedText' | 'rawTranscript'>
): string {
  return entry.displayText || entry.cleanedText || entry.rawTranscript
}
