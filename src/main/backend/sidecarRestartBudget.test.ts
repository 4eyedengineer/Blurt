import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const children: Array<EventEmitter & { pid: number; kill: () => boolean }> = []

vi.mock('child_process', () => ({
  spawn: vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      pid: 1000 + children.length,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: (): boolean => {
        child.emit('exit', null, 'SIGTERM')
        return true
      }
    })
    children.push(child)
    // What serve_gpu.py prints once it is bound and its engine is up.
    queueMicrotask(() => {
      child.stdout.emit(
        'data',
        Buffer.from(`BLURT_PORT=${20000 + children.length}\nBLURT_EFFECTIVE_BACKEND=gpu\n`)
      )
    })
    return child
  }),
  spawnSync: vi.fn()
}))
vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import { log } from '../log'
import { Sidecar } from './sidecar'

const MINUTE = 60_000

/**
 * The restart budget exists to stop a crash loop. It was never given back,
 * so an app left in the tray for days spent its three restarts on three
 * unrelated blips and then reported "giving up" for good. These drive a
 * Sidecar over fake children and fake time: what is under test is the
 * bookkeeping, not process management.
 */
describe('Sidecar restart budget', () => {
  let sidecar: Sidecar
  let fatal: Error[]

  beforeEach(() => {
    vi.useFakeTimers()
    children.length = 0
    vi.mocked(log.info).mockClear()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true }))
    )
    sidecar = new Sidecar({
      // Both only need to exist on disk; the children here are fakes.
      pythonPath: process.execPath,
      scriptPath: process.execPath,
      readyPollIntervalMs: 10,
      readyTimeoutMs: 5000
    })
    fatal = []
    sidecar.on('fatal', (err: Error) => fatal.push(err))
  })

  afterEach(() => {
    sidecar.stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** Starts the sidecar and lets its first poll see the child's announcement. */
  async function startSidecar(): Promise<void> {
    const started = sidecar.start()
    await vi.advanceTimersByTimeAsync(10)
    await started
  }

  /** Kills the live child the way a crash does, then lets the backoff pass and the replacement come up. */
  async function crashAndRecover(backoffMs: number): Promise<void> {
    children[children.length - 1].emit('exit', 1, null)
    await vi.advanceTimersByTimeAsync(backoffMs)
    await vi.advanceTimersByTimeAsync(20)
  }

  function budgetRestoredLines(): string[] {
    return vi
      .mocked(log.info)
      .mock.calls.map((c) => String(c[0]))
      .filter((l) => l.includes('restart budget restored'))
  }

  it('restores the budget, with a log line, once a restarted child has stayed ready for 10 minutes', async () => {
    await startSidecar()
    await crashAndRecover(1000) // attempt 1/3
    expect(sidecar.getState()).toBe('ready')
    expect(budgetRestoredLines()).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(10 * MINUTE)

    expect(budgetRestoredLines()).toHaveLength(1)
    expect(budgetRestoredLines()[0]).toMatch(/was 1\/3 used/)

    // A full three restarts are available again. Without the reset this
    // would be the fourth crash and the sidecar would give up on it.
    await crashAndRecover(1000) // 1/3
    await crashAndRecover(2000) // 2/3
    await crashAndRecover(4000) // 3/3
    expect(sidecar.getState()).toBe('ready')
    expect(fatal).toHaveLength(0)
  })

  it('still gives up when crashes keep coming before a restarted child has run for 10 minutes', async () => {
    await startSidecar()
    await crashAndRecover(1000) // 1/3
    await vi.advanceTimersByTimeAsync(9 * MINUTE)
    await crashAndRecover(2000) // 2/3
    await vi.advanceTimersByTimeAsync(9 * MINUTE)
    await crashAndRecover(4000) // 3/3
    await vi.advanceTimersByTimeAsync(9 * MINUTE)

    children[children.length - 1].emit('exit', 1, null) // the fourth

    expect(fatal).toHaveLength(1)
    expect(sidecar.getState()).toBe('error')
    expect(budgetRestoredLines()).toHaveLength(0)
  })

  it('measures an unbroken stretch: a crash cancels the pending restore', async () => {
    await startSidecar()
    await crashAndRecover(1000) // 1/3, ready again
    await vi.advanceTimersByTimeAsync(6 * MINUTE)
    await crashAndRecover(2000) // 2/3, ready again - the clock starts over
    await vi.advanceTimersByTimeAsync(6 * MINUTE)
    // Twelve minutes since the first recovery, but never ten in a row.
    expect(budgetRestoredLines()).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(4 * MINUTE)
    expect(budgetRestoredLines()).toHaveLength(1)
    expect(budgetRestoredLines()[0]).toMatch(/was 2\/3 used/)
  })

  it('has nothing to restore, and logs nothing, when no restart was ever spent', async () => {
    await startSidecar()
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    expect(budgetRestoredLines()).toHaveLength(0)
  })

  it('does not restore anything once stopped', async () => {
    await startSidecar()
    await crashAndRecover(1000)

    sidecar.stop()
    await vi.advanceTimersByTimeAsync(20 * MINUTE)

    expect(budgetRestoredLines()).toHaveLength(0)
  })
})
