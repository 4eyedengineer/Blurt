import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../../shared/types'

vi.mock('../log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { log } from '../log'
import { parseSettingsPatch } from './settingsPatch'

describe('parseSettingsPatch', () => {
  it('accepts every kind of patch the Settings screen sends', () => {
    const patches = [
      { inputDeviceId: 'abc' },
      { autoCopyOnCleanup: true },
      { runInBackground: false },
      { pushToTalk: { ...DEFAULT_SETTINGS.pushToTalk, key: 'F9' } },
      { pushToTalk: { ...DEFAULT_SETTINGS.pushToTalk, trailingSpace: false } }
    ]
    for (const patch of patches) expect(parseSettingsPatch(patch)).toEqual(patch)
  })

  it('accepts an empty patch', () => {
    expect(parseSettingsPatch({})).toEqual({})
  })

  it('rejects anything that is not an object', () => {
    for (const patch of [null, undefined, 'x', 3, ['modelId']]) {
      expect(() => parseSettingsPatch(patch)).toThrow(/object/)
    }
  })

  it('rejects an unknown key, and hotkey, which only updateHotkey may set', () => {
    expect(() => parseSettingsPatch({ backend: 'mock' })).toThrow(/unknown setting "backend"/)
    // There is one model and nothing to choose: a patch naming one is a bug in the caller.
    expect(() => parseSettingsPatch({ modelId: 'gemma-4-e2b' })).toThrow(
      /unknown setting "modelId"/
    )
    expect(() => parseSettingsPatch({ __proto__: { x: 1 }, toString: 'x' })).toThrow(/unknown/)
    expect(() => parseSettingsPatch({ hotkey: 'Ctrl+Q' })).toThrow(/updateHotkey/)
  })

  it('rejects values of the wrong type', () => {
    for (const patch of [
      { runInBackground: 'yes' },
      { autoCopyOnCleanup: 1 },
      { inputDeviceId: null },
      { customVocabulary: 'word' },
      { customVocabulary: ['ok', 5] },
      { pushToTalk: { ...DEFAULT_SETTINGS.pushToTalk, key: 'Escape' } },
      { pushToTalk: { ...DEFAULT_SETTINGS.pushToTalk, enabled: 'on' } }
    ]) {
      expect(() => parseSettingsPatch(patch)).toThrow()
    }
  })

  /**
   * The engine command, URL and port are not settings: Blurt always spawns its
   * own engine on a port it picks. A patch naming them is a bug in the caller,
   * and is refused like any other unknown key - the store is never touched.
   */
  it('rejects a sidecar patch - there are no engine settings to change', () => {
    for (const patch of [
      { sidecar: { mode: 'external', externalUrl: 'http://127.0.0.1:9379' } },
      { sidecar: { managedCommand: 'calc.exe', port: 9379 } },
      { sidecar: 'managed' }
    ]) {
      expect(() => parseSettingsPatch(patch)).toThrow(/unknown setting "sidecar"/)
    }
  })

  it('rejects a nested object that is missing a key, since the store replaces it whole', () => {
    expect(() => parseSettingsPatch({ pushToTalk: { enabled: true } })).toThrow(/pushToTalk/)
  })

  it('drops, and logs, a stale nested key an older settings.json left behind', () => {
    // The Settings screen spreads the stored section back into every edit, so
    // a key an older build wrote arrives here too.
    const result = parseSettingsPatch({
      pushToTalk: { ...DEFAULT_SETTINGS.pushToTalk, legacyKey: 'x', key: 'F9' }
    })
    expect(result.pushToTalk).toEqual({ ...DEFAULT_SETTINGS.pushToTalk, key: 'F9' })
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('pushToTalk.legacyKey'))
  })

  it('returns a copy, so the caller never stores the object the renderer sent', () => {
    const pushToTalk = { ...DEFAULT_SETTINGS.pushToTalk }
    const vocabulary = ['Blurt']
    const result = parseSettingsPatch({ pushToTalk, customVocabulary: vocabulary })
    expect(result.pushToTalk).not.toBe(pushToTalk)
    expect(result.customVocabulary).not.toBe(vocabulary)
  })
})
