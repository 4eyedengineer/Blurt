import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import { log } from '../log'
import { pruneLegacyModels } from './legacyModels'

/** The size a legacy E2B download must have to be moved rather than deleted - small here so no test writes gigabytes. */
const MODEL_BYTES = 12
const GOOD = 'x'.repeat(MODEL_BYTES)

describe('pruneLegacyModels', () => {
  let userData: string
  let engineModels: string
  let engineFile: string
  let legacyDir: string

  const prune = (): void =>
    pruneLegacyModels({ userDataDir: userData, engineFile, modelBytes: MODEL_BYTES })
  const write = (path: string, contents = 'data'): void => {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, contents)
  }
  const logged = (fn: typeof log.info | typeof log.error): string =>
    vi
      .mocked(fn)
      .mock.calls.map((c) => String(c[0]))
      .join('\n')

  beforeEach(() => {
    vi.clearAllMocks()
    userData = mkdtempSync(join(tmpdir(), 'blurt-legacy-'))
    engineModels = join(userData, 'litert-lm-home', 'models')
    engineFile = join(engineModels, 'e2b', 'model.litertlm')
    legacyDir = join(userData, 'models')
  })
  afterEach(() => rmSync(userData, { recursive: true, force: true }))

  describe('the models Blurt no longer offers', () => {
    it('removes the E4B and 12B engine directories, caches and all', () => {
      write(join(engineModels, 'e4b', 'model.litertlm'))
      write(join(engineModels, 'e4b', 'cache', 'xnnpack.bin'))
      write(join(engineModels, '12b', 'model.litertlm'))

      prune()

      expect(existsSync(join(engineModels, 'e4b'))).toBe(false)
      expect(existsSync(join(engineModels, '12b'))).toBe(false)
      expect(logged(log.info)).toMatch(/removed retired model directory .*e4b/)
      expect(logged(log.info)).toMatch(/removed retired model directory .*12b/)
    })

    it('never touches the live model, whatever else is there', () => {
      write(engineFile, 'the live model, any size')
      write(join(engineModels, 'e2b', 'cache', 'kernels.bin'), 'cache')
      write(join(engineModels, 'e4b', 'model.litertlm'))

      prune()

      expect(readFileSync(engineFile, 'utf8')).toBe('the live model, any size')
      expect(readFileSync(join(engineModels, 'e2b', 'cache', 'kernels.bin'), 'utf8')).toBe('cache')
    })

    it('removes only the two it knows, not a directory it has never heard of', () => {
      write(join(engineModels, 'e4b', 'model.litertlm'))
      write(join(engineModels, 'something-else', 'model.litertlm'))

      prune()

      expect(readdirSync(engineModels).sort()).toEqual(['something-else'])
    })
  })

  describe('downloads left in <userData>/models by 1.4.7 and earlier', () => {
    it('deletes the retired models and their half-finished .part files', () => {
      write(join(legacyDir, 'gemma-4-e4b.litertlm'), 'x'.repeat(40))
      write(join(legacyDir, 'gemma-4-12b.litertlm'), 'x'.repeat(40))
      write(join(legacyDir, 'gemma-4-12b.litertlm.part'), 'x'.repeat(10))
      write(join(legacyDir, 'gemma-4-e2b.litertlm.part'), 'x'.repeat(10))

      prune()

      // Nothing was left in it, so the folder itself goes too.
      expect(existsSync(legacyDir)).toBe(false)
    })

    it('moves a complete E2B download into the engine when the engine has no model, instead of deleting it', () => {
      write(join(legacyDir, 'gemma-4-e2b.litertlm'), GOOD)
      write(join(legacyDir, 'gemma-4-e4b.litertlm'), 'x'.repeat(40))

      prune()

      expect(readFileSync(engineFile, 'utf8')).toBe(GOOD)
      expect(existsSync(join(legacyDir, 'gemma-4-e2b.litertlm'))).toBe(false)
      expect(existsSync(legacyDir)).toBe(false)
      expect(logged(log.info)).toMatch(
        /moved .*gemma-4-e2b\.litertlm \(12 bytes\) to .*model\.litertlm/
      )
    })

    it('deletes an E2B download that is not the size of the one Blurt downloads', () => {
      write(join(legacyDir, 'gemma-4-e2b.litertlm'), GOOD + 'more')

      prune()

      expect(existsSync(engineFile)).toBe(false)
      expect(existsSync(legacyDir)).toBe(false)
    })

    it('deletes a truncated E2B download rather than installing it', () => {
      write(join(legacyDir, 'gemma-4-e2b.litertlm'), GOOD.slice(0, 5))

      prune()

      expect(existsSync(engineFile)).toBe(false)
    })

    it('deletes the duplicate, and leaves the engine copy alone, when the engine already has one', () => {
      write(engineFile, 'engine copy')
      write(join(legacyDir, 'gemma-4-e2b.litertlm'), GOOD)

      prune()

      expect(readFileSync(engineFile, 'utf8')).toBe('engine copy')
      expect(existsSync(join(legacyDir, 'gemma-4-e2b.litertlm'))).toBe(false)
    })

    it('leaves the folder, and anything unknown in it, when it holds more than Blurt put there', () => {
      write(join(legacyDir, 'gemma-4-e4b.litertlm'), 'x'.repeat(40))
      write(join(legacyDir, 'notes.txt'), 'mine')

      prune()

      expect(readdirSync(legacyDir)).toEqual(['notes.txt'])
      expect(readFileSync(join(legacyDir, 'notes.txt'), 'utf8')).toBe('mine')
    })
  })

  it('leaves everything that is not a model alone', () => {
    write(join(userData, 'recognizer', 'encoder-model.int8.onnx'), 'asr')
    write(join(userData, 'settings.json'), '{}')
    write(join(userData, 'history.json'), '[]')
    write(join(userData, 'logs', 'main.log'), 'log')
    write(join(userData, 'debug', 'audio.wav'), 'wav')
    write(join(engineModels, 'e4b', 'model.litertlm'))
    write(join(legacyDir, 'gemma-4-12b.litertlm'))

    prune()

    expect(readFileSync(join(userData, 'recognizer', 'encoder-model.int8.onnx'), 'utf8')).toBe(
      'asr'
    )
    expect(readFileSync(join(userData, 'settings.json'), 'utf8')).toBe('{}')
    expect(readFileSync(join(userData, 'history.json'), 'utf8')).toBe('[]')
    expect(readFileSync(join(userData, 'logs', 'main.log'), 'utf8')).toBe('log')
    expect(readFileSync(join(userData, 'debug', 'audio.wav'), 'utf8')).toBe('wav')
  })

  it('does nothing, quietly, on an install with nothing to prune - every launch', () => {
    write(engineFile, 'live')

    prune()
    prune()

    expect(readFileSync(engineFile, 'utf8')).toBe('live')
    expect(log.info).not.toHaveBeenCalled()
    expect(log.error).not.toHaveBeenCalled()
  })

  it('does not stop at a step that fails, and does not throw', () => {
    // A directory where a file is expected: removing it without `recursive` fails.
    mkdirSync(join(legacyDir, 'gemma-4-e4b.litertlm'), { recursive: true })
    write(join(engineModels, '12b', 'model.litertlm'))
    write(join(legacyDir, 'gemma-4-e2b.litertlm'), GOOD)

    expect(prune).not.toThrow()

    expect(logged(log.error)).toMatch(/legacy cleanup: handling .*gemma-4-e4b\.litertlm failed/)
    // The steps around it still ran.
    expect(existsSync(join(engineModels, '12b'))).toBe(false)
    expect(readFileSync(engineFile, 'utf8')).toBe(GOOD)
  })

  it('logs paths and sizes only', () => {
    write(join(legacyDir, 'gemma-4-e4b.litertlm'), 'SECRET-CONTENTS')

    prune()

    expect(logged(log.info)).not.toContain('SECRET-CONTENTS')
  })
})
