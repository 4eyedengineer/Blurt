import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { NewDictationEntry } from '../../shared/types'
import { HistoryStore } from './historyStore'

const ENTRY: NewDictationEntry = {
  rawTranscript: 'um hello there',
  cleanedText: 'Hello there.',
  displayText: 'Hello there.',
  displayMode: 'none',
  wordCount: 2,
  durationMs: 1500,
  wpm: 80
}

describe('HistoryStore', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'historystore-test-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('saves and lists an entry, and persists it across instances', () => {
    const saved = new HistoryStore(dir).save(ENTRY)
    expect(new HistoryStore(dir).list()).toEqual([saved])
  })

  it('writes history.json compact, not pretty-printed', () => {
    // The whole file is rewritten after every dictation, so indentation is
    // pure overhead that grows with the history.
    new HistoryStore(dir).save(ENTRY)
    const raw = readFileSync(join(dir, 'history.json'), 'utf-8')
    expect(raw).not.toContain('\n')
    expect(JSON.parse(raw)).toHaveLength(1)
  })

  describe('when the file cannot be written', () => {
    let store: HistoryStore

    beforeEach(() => {
      // A regular file where userData should be, so every write fails.
      writeFileSync(join(dir, 'blocked'), 'not a directory', 'utf-8')
      store = new HistoryStore(join(dir, 'blocked'))
    })

    it('save throws rather than returning an entry that was never persisted', () => {
      expect(() => store.save(ENTRY)).toThrow()
      expect(store.list()).toEqual([])
    })

    it('remove throws rather than claiming a deletion that did not happen', () => {
      expect(() => store.remove('anything')).toThrow()
    })
  })
})
