import { join } from 'path'
import { DEFAULT_PUSH_TO_TALK_SETTINGS, DEFAULT_SETTINGS, type Settings } from '../../shared/types'
import { JsonStore } from './jsonStore'

export class SettingsStore {
  private store: JsonStore<Settings>

  constructor(userDataDir: string) {
    this.store = new JsonStore<Settings>(join(userDataDir, 'settings.json'), DEFAULT_SETTINGS, {
      pretty: true
    })
  }

  get(): Settings {
    const stored = this.store.read()
    // JsonStore merges defaults one level deep, so a stored `pushToTalk` replaces its default
    // wholesale and keys added later would read undefined. Fill the gaps here (user values win,
    // disk untouched). Only keys `Settings` still has are read, so stale ones are ignored.
    const known = Object.fromEntries(
      (Object.keys(DEFAULT_SETTINGS) as Array<keyof Settings>).map((key) => [key, stored[key]])
    ) as unknown as Settings
    return {
      ...known,
      pushToTalk: { ...DEFAULT_PUSH_TO_TALK_SETTINGS, ...stored.pushToTalk }
    }
  }

  /** Throws if the new settings could not be written to disk; the stored settings are then unchanged. */
  update(patch: Partial<Settings>): Settings {
    // Via get(), so a write never persists a nested object missing defaults.
    const next = { ...this.get(), ...patch }
    this.store.write(next)
    return next
  }
}
