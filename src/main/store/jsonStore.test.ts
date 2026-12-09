import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Lets a test make the rename step fail the way Windows does; everything else is real.
const renameFault = vi.hoisted(() => ({
  fail: null as null | (() => NodeJS.ErrnoException | null)
}))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      const err = renameFault.fail?.()
      if (err) throw err
      return actual.renameSync(from, to)
    }
  }
})
vi.mock('../log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { describeWriteFailure, JsonStore } from './jsonStore'
import { log } from '../log'

interface Demo {
  name: string
  count: number
}

const DEFAULT: Demo = { name: 'default', count: 0 }

describe('describeWriteFailure', () => {
  const errno = (code: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`${code}: whatever Node says`), { code })

  it.each(['EPERM', 'EACCES', 'EBUSY'])('calls %s a locked or read-only file', (code) => {
    expect(describeWriteFailure(errno(code))).toBe('the file is locked or read-only.')
  })

  it('calls ENOSPC a full disk', () => {
    expect(describeWriteFailure(errno('ENOSPC'))).toBe('the disk is full.')
  })

  it('names any other error by its code', () => {
    expect(describeWriteFailure(errno('EIO'))).toBe('EIO.')
  })

  it('has a generic phrase for an error with no code', () => {
    expect(describeWriteFailure(new TypeError('Converting circular structure to JSON'))).toBe(
      'an unexpected error.'
    )
    expect(describeWriteFailure('not even an Error')).toBe('an unexpected error.')
    expect(describeWriteFailure(null)).toBe('an unexpected error.')
  })
})

describe('JsonStore', () => {
  let dir: string
  let filePath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'jsonstore-test-'))
    filePath = join(dir, 'settings.json')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    renameFault.fail = null
    vi.restoreAllMocks()
  })

  it('returns the default value when the file does not exist', () => {
    const store = new JsonStore<Demo>(filePath, DEFAULT)
    expect(store.read()).toEqual(DEFAULT)
  })

  it('leaves no temp file behind after a successful write', () => {
    // write() goes via `<path>.tmp` + rename so a reader can never catch the
    // real file truncated (see its doc comment). The temp file is an
    // implementation detail of that and must not survive into userData, where
    // it would sit unread forever next to the file it was a draft of.
    //
    // Worth being clear about what this does NOT show: the atomicity itself
    // is not observable from here, since demonstrating it would mean killing
    // the process mid-write. This and the test below cover the invariants
    // that are checkable - no debris, and a readable file at every point a
    // test can look - and both would also have passed against the previous
    // non-atomic implementation.
    const store = new JsonStore<Demo>(filePath, DEFAULT)
    store.write({ name: 'a', count: 1 })
    store.write({ name: 'b', count: 2 })
    expect(readdirSync(dir)).toEqual(['settings.json'])
    expect(JSON.parse(readFileSync(filePath, 'utf-8'))).toEqual({ name: 'b', count: 2 })
  })

  it('keeps the previous file, and no temp file, when a write cannot be serialized', () => {
    const store = new JsonStore<Demo>(filePath, DEFAULT)
    store.write({ name: 'survivor', count: 7 })

    // A circular value makes JSON.stringify throw inside write(), standing in
    // for any mid-write failure. What matters is that the file already on
    // disk is still the last thing that wrote successfully rather than an
    // empty or half-written one - and that the caller is told.
    const circular = { name: 'bad', count: 0 } as Demo & { self?: unknown }
    circular.self = circular
    expect(() => store.write(circular)).toThrow()

    expect(JSON.parse(readFileSync(filePath, 'utf-8'))).toEqual({ name: 'survivor', count: 7 })
    expect(readdirSync(dir)).toEqual(['settings.json'])
  })

  it('does not adopt a value in memory that failed to reach disk', () => {
    const store = new JsonStore<Demo>(filePath, DEFAULT)
    store.write({ name: 'survivor', count: 7 })

    const circular = { name: 'bad', count: 0 } as Demo & { self?: unknown }
    circular.self = circular
    expect(() => store.write(circular)).toThrow()

    // read() must keep showing what is really persisted, not the failed write.
    expect(store.read()).toEqual({ name: 'survivor', count: 7 })
  })

  it('throws, and keeps returning the default, when the file cannot be created at all', () => {
    // A regular file where the parent directory should be: mkdir fails, as a
    // rename failing with EPERM would on Windows.
    writeFileSync(join(dir, 'blocked'), 'not a directory', 'utf-8')
    const store = new JsonStore<Demo>(join(dir, 'blocked', 'settings.json'), DEFAULT)

    expect(() => store.write({ name: 'lost', count: 1 })).toThrow()
    expect(store.read()).toEqual(DEFAULT)
  })

  it('writes compact JSON by default and indented JSON when asked', () => {
    const compact = join(dir, 'compact.json')
    new JsonStore<Demo>(compact, DEFAULT).write({ name: 'a', count: 1 })
    expect(readFileSync(compact, 'utf-8')).toBe('{"name":"a","count":1}')

    const pretty = join(dir, 'pretty.json')
    new JsonStore<Demo>(pretty, DEFAULT, { pretty: true }).write({ name: 'a', count: 1 })
    expect(readFileSync(pretty, 'utf-8')).toBe('{\n  "name": "a",\n  "count": 1\n}')
  })

  it('reads and merges plain UTF-8 JSON with no BOM', () => {
    writeFileSync(filePath, JSON.stringify({ name: 'hello' }), 'utf-8')
    const store = new JsonStore<Demo>(filePath, DEFAULT)
    expect(store.read()).toEqual({ name: 'hello', count: 0 })
  })

  it('strips a leading UTF-8 BOM before parsing (PowerShell 5.1 -Encoding UTF8 default)', () => {
    const bom = '﻿'
    writeFileSync(filePath, bom + JSON.stringify({ name: 'from-powershell' }), 'utf-8')
    const store = new JsonStore<Demo>(filePath, DEFAULT)
    expect(store.read()).toEqual({ name: 'from-powershell', count: 0 })
    // The file itself is left alone - only the in-memory read is BOM-tolerant.
    expect(readdirSync(dir)).toEqual(['settings.json'])
  })

  it('quarantines an invalid file and falls back to defaults, without repeating on the next read', () => {
    writeFileSync(filePath, '﻿{ "b"...garbage not json', 'utf-8')
    const store = new JsonStore<Demo>(filePath, DEFAULT)

    expect(store.read()).toEqual(DEFAULT)

    const entries = readdirSync(dir)
    const quarantined = entries.find((e) => e.startsWith('settings.json.invalid-'))
    expect(quarantined).toBeDefined()
    expect(entries).not.toContain('settings.json')

    // The bad content is preserved verbatim under the quarantined name.
    const preserved = readFileSync(join(dir, quarantined!), 'utf-8')
    expect(preserved).toContain('garbage not json')

    // Cached in-memory value keeps returning defaults without re-touching disk.
    expect(store.read()).toEqual(DEFAULT)
  })

  it('a fresh JsonStore after quarantine sees no file and uses defaults cleanly', () => {
    writeFileSync(filePath, 'not json at all', 'utf-8')
    new JsonStore<Demo>(filePath, DEFAULT).read()

    const entries = readdirSync(dir)
    expect(entries).not.toContain('settings.json')

    const freshStore = new JsonStore<Demo>(filePath, DEFAULT)
    expect(freshStore.read()).toEqual(DEFAULT)
  })

  it('write() persists values that read() (in a new instance) can read back, BOM-free', () => {
    const store = new JsonStore<Demo>(filePath, DEFAULT)
    store.write({ name: 'saved', count: 5 })

    const raw = readFileSync(filePath, 'utf-8')
    expect(raw.charCodeAt(0)).not.toBe(0xfeff)

    const reread = new JsonStore<Demo>(filePath, DEFAULT)
    expect(reread.read()).toEqual({ name: 'saved', count: 5 })
  })

  describe('when the rename is refused', () => {
    const errno = (code: string): NodeJS.ErrnoException =>
      Object.assign(new Error(`${code}: operation not permitted, rename`), { code })

    beforeEach(() => {
      vi.mocked(log.warn).mockClear()
      vi.mocked(log.error).mockClear()
      // The pauses between attempts are real waits; none are needed to see them requested.
      vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    })

    it('retries a transient EPERM and lands the write, logging each retry at warn', () => {
      const store = new JsonStore<Demo>(filePath, DEFAULT)
      let failures = 2
      renameFault.fail = () => (failures-- > 0 ? errno('EPERM') : null)

      store.write({ name: 'kept', count: 3 })

      expect(JSON.parse(readFileSync(filePath, 'utf-8'))).toEqual({ name: 'kept', count: 3 })
      expect(store.read()).toEqual({ name: 'kept', count: 3 })
      expect(readdirSync(dir)).toEqual(['settings.json'])
      expect(log.warn).toHaveBeenCalledTimes(2)
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('EPERM'))
      expect(Atomics.wait).toHaveBeenCalledTimes(2)
      expect(log.error).not.toHaveBeenCalled()
    })

    it('gives up after a few attempts, throws, logs the failure at error and leaves no temp file', () => {
      const store = new JsonStore<Demo>(filePath, DEFAULT)
      store.write({ name: 'survivor', count: 7 })
      vi.mocked(log.warn).mockClear()
      renameFault.fail = () => errno('EBUSY')

      expect(() => store.write({ name: 'lost', count: 1 })).toThrow(
        'the file is locked or read-only.'
      )

      expect(log.warn).toHaveBeenCalledTimes(3)
      expect(log.error).toHaveBeenCalledTimes(1)
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('EBUSY'))
      expect(JSON.parse(readFileSync(filePath, 'utf-8'))).toEqual({ name: 'survivor', count: 7 })
      expect(readdirSync(dir)).toEqual(['settings.json'])
      expect(store.read()).toEqual({ name: 'survivor', count: 7 })
    })

    it('does not retry a failure that waiting cannot fix', () => {
      const store = new JsonStore<Demo>(filePath, DEFAULT)
      renameFault.fail = () => errno('ENOSPC')

      expect(() => store.write({ name: 'lost', count: 1 })).toThrow('the disk is full.')

      expect(Atomics.wait).not.toHaveBeenCalled()
      expect(log.warn).not.toHaveBeenCalled()
      expect(log.error).toHaveBeenCalledTimes(1)
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('ENOSPC'))
    })

    it('throws a short sentence, not the raw filesystem error, and logs the raw one in full', () => {
      const store = new JsonStore<Demo>(filePath, DEFAULT)
      const raw = Object.assign(
        new Error(`EPERM: operation not permitted, rename '${filePath}.tmp' -> '${filePath}'`),
        { code: 'EPERM' }
      )
      renameFault.fail = () => raw

      let thrown: Error | undefined
      try {
        store.write({ name: 'lost', count: 1 })
      } catch (err) {
        thrown = err as Error
      }

      // This is what the renderer shows after "Could not save: ": one line, no path.
      expect(thrown?.message).toBe('the file is locked or read-only.')
      expect(thrown?.message).not.toContain(dir)
      expect(thrown?.cause).toBe(raw)
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining(raw.message))
    })
  })
})
