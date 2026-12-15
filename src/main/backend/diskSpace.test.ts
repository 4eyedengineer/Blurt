import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import { log } from '../log'
import { assertFreeSpace, FREE_SPACE_MARGIN_BYTES, freeBytesOn, partBytes } from './diskSpace'
import { isDiskFullFailure } from './sidecar'

const GB = 1024 ** 3

describe('assertFreeSpace', () => {
  beforeEach(() => vi.clearAllMocks())

  it('lets a download through when the drive holds it and the margin', async () => {
    await expect(
      assertFreeSpace({
        dir: '/d',
        remainingBytes: 2 * GB,
        freeBytes: async () => 2 * GB + FREE_SPACE_MARGIN_BYTES
      })
    ).resolves.toBeUndefined()
  })

  it('refuses one byte short of the remaining bytes plus the 1 GB margin', async () => {
    expect(FREE_SPACE_MARGIN_BYTES).toBe(GB)
    await expect(
      assertFreeSpace({
        dir: '/d',
        remainingBytes: 2 * GB,
        freeBytes: async () => 2 * GB + FREE_SPACE_MARGIN_BYTES - 1
      })
    ).rejects.toThrow(/not enough free space/)
  })

  // The status line is chosen by isDiskFullFailure; this error has to be one it knows.
  it('fails with an error the disk-full detection recognises, and says why in the log', async () => {
    const failure = assertFreeSpace({
      dir: '/d',
      remainingBytes: 3 * GB,
      freeBytes: async () => 1 * GB
    })

    await expect(failure).rejects.toSatisfy((err: NodeJS.ErrnoException) => {
      return isDiskFullFailure(err.message) && err.code === 'ENOSPC'
    })
    await expect(failure).rejects.toThrow(/\d\.\d GB needed .* \d\.\d GB free/)
    expect(
      vi
        .mocked(log.error)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/disk: ENOSPC/)
  })

  it('has nothing to check when nothing is left to download', async () => {
    const freeBytes = vi.fn(async () => 0)

    await assertFreeSpace({ dir: '/d', remainingBytes: 0, freeBytes })

    expect(freeBytes).not.toHaveBeenCalled()
  })

  it('asks about the directory it was given', async () => {
    const freeBytes = vi.fn(async () => 10 * GB)

    await assertFreeSpace({ dir: '/the/models/e2b', remainingBytes: 1, freeBytes })

    expect(freeBytes).toHaveBeenCalledWith('/the/models/e2b')
  })

  it('goes ahead, and says so, when the free space cannot be read', async () => {
    await assertFreeSpace({
      dir: '/d',
      remainingBytes: 100 * GB,
      freeBytes: async () => {
        throw new Error('statfs not supported here')
      }
    })

    expect(
      vi
        .mocked(log.warn)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/could not read free space.*statfs not supported here/)
  })
})

describe('freeBytesOn', () => {
  it('reads the real free space of a directory with fs.statfs', async () => {
    const free = await freeBytesOn(tmpdir())

    expect(free).toBeGreaterThan(0)
    expect(Number.isFinite(free)).toBe(true)
  })

  it('measures a folder that does not exist yet by its nearest existing parent', async () => {
    // A fresh install checks space before the download creates its folder.
    const free = await freeBytesOn(
      join(tmpdir(), 'blurt-not-created', 'litert-lm-home', 'models', 'e2b')
    )

    expect(free).toBeGreaterThan(0)
  })
})

describe('partBytes', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'blurt-partbytes-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('adds up the .part files that exist, and ignores the ones that do not', () => {
    writeFileSync(join(dir, 'a.part'), 'x'.repeat(10))
    writeFileSync(join(dir, 'b.part'), 'x'.repeat(5))

    expect(partBytes([join(dir, 'a.part'), join(dir, 'b.part'), join(dir, 'missing.part')])).toBe(
      15
    )
    expect(partBytes([])).toBe(0)
  })
})
