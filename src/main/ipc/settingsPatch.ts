import { MODEL_CATALOG } from '../../shared/models'
import { PTT_KEY_OPTIONS, type PushToTalkSettings, type Settings } from '../../shared/types'
import { log } from '../log'

// Validates a `settings.update` patch (the renderer is not trusted; the store writes values as is).
// Returns a clean copy of known keys only and throws on anything else.

type Check = (value: unknown, path: string) => unknown

function reject(path: string, expected: string): never {
  throw new Error(`${path} must be ${expected}`)
}

const bool: Check = (value, path) =>
  typeof value === 'boolean' ? value : reject(path, 'a boolean')

const string: Check = (value, path) =>
  typeof value === 'string' ? value : reject(path, 'a string')

const oneOf =
  (allowed: readonly string[]): Check =>
  (value, path) =>
    typeof value === 'string' && allowed.includes(value)
      ? value
      : reject(path, `one of ${allowed.join(', ')}`)

const stringArray: Check = (value, path) =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? [...value]
    : reject(path, 'an array of strings')

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * A nested settings object that must carry every key (the store replaces it
 * wholesale). An unknown key is dropped and logged, not rejected: an older
 * settings.json may hold one and rejecting would block every edit to the section.
 */
const section =
  (shape: Record<string, Check>): Check =>
  (value, path) => {
    if (!isPlainObject(value)) return reject(path, 'an object')
    const clean: Record<string, unknown> = {}
    for (const [key, check] of Object.entries(shape)) {
      if (!(key in value)) reject(`${path}.${key}`, 'present')
      clean[key] = check(value[key], `${path}.${key}`)
    }
    for (const key of Object.keys(value)) {
      if (!(key in shape)) log.warn(`settings: dropping unknown key ${path}.${key}`)
    }
    return clean
  }

// `Record<keyof ...>` so a new field fails the typecheck until it is validated.
const PUSH_TO_TALK: Record<keyof PushToTalkSettings, Check> = {
  enabled: bool,
  key: oneOf(PTT_KEY_OPTIONS),
  autoPaste: bool,
  trailingSpace: bool
}

// `hotkey` is absent on purpose: `settings:updateHotkey` registers the accelerator first.
const FIELDS: Record<Exclude<keyof Settings, 'hotkey'>, Check> = {
  modelId: oneOf(MODEL_CATALOG.map((model) => model.id)),
  autoCopyOnCleanup: bool,
  customVocabulary: stringArray,
  runInBackground: bool,
  hasSeenTrayHint: bool,
  inputDeviceId: string,
  pushToTalk: section(PUSH_TO_TALK)
}

/** Throws a descriptive Error for an invalid patch; otherwise returns the clean copy to store. */
export function parseSettingsPatch(patch: unknown): Partial<Settings> {
  if (!isPlainObject(patch)) return reject('settings patch', 'an object')
  const clean: Record<string, unknown> = {}
  for (const key of Object.keys(patch)) {
    if (key === 'hotkey') {
      throw new Error('hotkey cannot be set here, use settings:updateHotkey')
    }
    if (!Object.hasOwn(FIELDS, key)) throw new Error(`unknown setting "${key}"`)
    clean[key] = FIELDS[key as keyof typeof FIELDS](patch[key], key)
  }
  return clean as Partial<Settings>
}
