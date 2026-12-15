import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SettingsStore } from './settingsStore'
import { DEFAULT_SETTINGS } from '../../shared/types'

/**
 * JsonStore fills in missing defaults exactly one level deep
 * (`{...defaults, ...parsed}`), so a nested object present in settings.json
 * replaces its default wholesale rather than being merged into it.
 *
 * The consequence is a quiet one: every key added to `pushToTalk` after a
 * settings.json was written arrives as `undefined` for the
 * people who have been using Blurt longest, while reading correctly on a
 * fresh install. A new boolean is therefore off for them no matter what
 * DEFAULT_SETTINGS says, and its Settings toggle shows unchecked - which
 * looks exactly like a deliberate choice they made.
 */
describe('SettingsStore - defaults inside nested objects', () => {
  let dir: string
  let filePath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'settingsstore-test-'))
    filePath = join(dir, 'settings.json')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** Writes a settings.json shaped like one from before a nested key existed. */
  function writeSettings(value: unknown): void {
    writeFileSync(filePath, JSON.stringify(value), 'utf-8')
  }

  it('fills in a pushToTalk key the stored file predates', () => {
    writeSettings({ pushToTalk: { enabled: true, key: 'AltRight', autoPaste: true } })
    const settings = new SettingsStore(dir).get()
    expect(settings.pushToTalk.trailingSpace).toBe(DEFAULT_SETTINGS.pushToTalk.trailingSpace)
  })

  it('keeps every value the user actually set', () => {
    writeSettings({ pushToTalk: { enabled: false, key: 'F9', autoPaste: false } })
    const settings = new SettingsStore(dir).get()
    expect(settings.pushToTalk.enabled).toBe(false)
    expect(settings.pushToTalk.key).toBe('F9')
    expect(settings.pushToTalk.autoPaste).toBe(false)
  })

  /**
   * Blurt used to have engine settings (a command, a URL, a port). A
   * settings.json from then still carries them, and has to load as if they
   * were not there - with everything else the user set intact.
   */
  it('loads a settings.json that still has the removed sidecar settings', () => {
    writeSettings({
      modelId: 'gemma-4-e2b',
      runInBackground: false,
      sidecar: {
        mode: 'external',
        managedCommand: 'my-own-litert-lm serve --port {port}',
        externalUrl: 'http://127.0.0.1:9999',
        port: 8123
      }
    })

    const settings = new SettingsStore(dir).get()

    expect(settings.runInBackground).toBe(false)
    expect(settings.hotkey).toBe(DEFAULT_SETTINGS.hotkey)
    expect(settings).not.toHaveProperty('sidecar')
    expect(settings).not.toHaveProperty('modelId')
  })

  /**
   * Blurt used to let the user pick a model, and every settings.json from then
   * carries `"modelId": "gemma-4-e2b"`. There is one model now: the key loads
   * as if it were not there, and the next write drops it from the file.
   */
  it('ignores the removed modelId, and stops writing it back', () => {
    writeSettings({ modelId: 'gemma-4-e2b', runInBackground: false })
    const store = new SettingsStore(dir)

    expect(store.get()).not.toHaveProperty('modelId')
    expect(store.get().runInBackground).toBe(false)

    store.update({ autoCopyOnCleanup: true })
    const onDisk = JSON.parse(readFileSync(filePath, 'utf-8'))
    expect(onDisk).not.toHaveProperty('modelId')
    expect(onDisk.runInBackground).toBe(false)
    expect(onDisk.autoCopyOnCleanup).toBe(true)
  })

  it('leaves a fresh install on the defaults', () => {
    const settings = new SettingsStore(dir).get()
    expect(settings.pushToTalk).toEqual(DEFAULT_SETTINGS.pushToTalk)
    expect(settings).toEqual(DEFAULT_SETTINGS)
  })

  /**
   * update() reads through get(), so the filled-in defaults are what gets
   * written back - otherwise an unrelated settings change would persist the
   * incomplete nested object all over again.
   */
  it('persists the filled-in defaults on the next write', () => {
    writeSettings({ pushToTalk: { enabled: true, key: 'AltRight', autoPaste: true } })
    const store = new SettingsStore(dir)
    store.update({ runInBackground: false })
    const onDisk = JSON.parse(readFileSync(filePath, 'utf-8'))
    expect(onDisk.pushToTalk.trailingSpace).toBe(DEFAULT_SETTINGS.pushToTalk.trailingSpace)
    expect(onDisk.runInBackground).toBe(false)
  })
})

describe('SettingsStore - a write that fails', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'settingsstore-test-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('throws instead of reporting settings that were never saved', () => {
    // A regular file where userData should be, so the write cannot land.
    writeFileSync(join(dir, 'blocked'), 'not a directory', 'utf-8')
    const store = new SettingsStore(join(dir, 'blocked'))

    expect(() => store.update({ runInBackground: false })).toThrow()
    expect(store.get().runInBackground).toBe(DEFAULT_SETTINGS.runInBackground)
  })

  it('stays human-readable on disk', () => {
    new SettingsStore(dir).update({ runInBackground: false })
    expect(readFileSync(join(dir, 'settings.json'), 'utf-8')).toContain('\n  "runInBackground"')
  })
})
