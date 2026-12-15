import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import { log } from '../log'
import type { FirstRunSetupCallbacks, FoundPython } from './firstRunSetup'
import { runSetupUntilDone, type SetupScreen } from './setupFlow'
import { venvPathsFor } from './venvResolver'

const venv = venvPathsFor('/runtime/venv', 'linux')
const python: FoundPython = { exe: '/usr/bin/python3', version: '3.12' }

/** A setup screen that records what it was asked to show and answers `waitForChoice` from `choices`. */
function fakeScreen(choices: Array<'retry' | 'close'>): { screen: SetupScreen; calls: string[] } {
  const calls: string[] = []
  const screen: SetupScreen = {
    setStepState: async (id, state) => void calls.push(`step:${id}:${state}`),
    appendLog: async (line) => void calls.push(`log:${line}`),
    showFatalError: async (message) => void calls.push(`fatal:${message}`),
    waitForChoice: async () => {
      calls.push('wait')
      return choices.shift() ?? 'close'
    },
    reset: async () => void calls.push('reset'),
    close: () => void calls.push('close-window')
  }
  return { screen, calls }
}

/** A `runFirstRunSetup` that fails at `failAt` for its first `failures` runs, then succeeds. */
function setupThatFails(
  failAt: 'python' | 'venv' | 'litert-lm',
  failures: number,
  message = 'pip exited with code 1'
): typeof import('./firstRunSetup').runFirstRunSetup {
  let runs = 0
  return async (_venv, callbacks: FirstRunSetupCallbacks) => {
    runs++
    for (const id of ['python', 'venv', 'litert-lm'] as const) {
      callbacks.onStepStart(id)
      if (id === failAt && runs <= failures) {
        callbacks.onStepFailed(id)
        throw new Error(message)
      }
      callbacks.onLine(`${id} ok`)
      callbacks.onStepDone(id)
    }
    return python
  }
}

describe('runSetupUntilDone', () => {
  beforeEach(() => vi.clearAllMocks())

  it('closes the screen and reports success when setup works the first time', async () => {
    const { screen, calls } = fakeScreen([])

    const ready = await runSetupUntilDone(venv, screen, setupThatFails('venv', 0))

    expect(ready).toBe(true)
    expect(calls).toContain('step:litert-lm:done')
    expect(calls[calls.length - 1]).toBe('close-window')
    expect(calls).not.toContain('wait')
  })

  it('marks the step that failed red, shows the reason, and waits for the user', async () => {
    const { screen, calls } = fakeScreen(['close'])

    await runSetupUntilDone(venv, screen, setupThatFails('litert-lm', 1))

    // Earlier steps finished; the failed one is marked, in that order, before the error is shown.
    expect(calls.slice(0, 7)).toEqual([
      'step:python:active',
      'log:python ok',
      'step:python:done',
      'step:venv:active',
      'log:venv ok',
      'step:venv:done',
      'step:litert-lm:active'
    ])
    expect(calls.indexOf('step:litert-lm:error')).toBeLessThan(
      calls.indexOf('fatal:pip exited with code 1')
    )
    expect(calls.indexOf('fatal:pip exited with code 1')).toBeLessThan(calls.indexOf('wait'))
  })

  it('quits (returns false) when the user closes the error screen', async () => {
    const { screen, calls } = fakeScreen(['close'])

    const ready = await runSetupUntilDone(venv, screen, setupThatFails('python', 1))

    expect(ready).toBe(false)
    expect(calls).not.toContain('reset')
    // It does not close the window itself: closing is what the user just did.
    expect(calls).not.toContain('close-window')
  })

  it('runs setup again on Try again, from a reset screen, and carries on to success', async () => {
    const { screen, calls } = fakeScreen(['retry'])
    const run = vi.fn(setupThatFails('litert-lm', 1))

    const ready = await runSetupUntilDone(venv, screen, run)

    expect(ready).toBe(true)
    expect(run).toHaveBeenCalledTimes(2)
    expect(calls.indexOf('reset')).toBeGreaterThan(calls.indexOf('wait'))
    expect(calls.indexOf('reset')).toBeLessThan(calls.lastIndexOf('step:python:active'))
    expect(calls[calls.length - 1]).toBe('close-window')
    expect(
      vi
        .mocked(log.info)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/first-run setup: trying again/)
  })

  it('offers Try again as often as setup keeps failing, until the user gives up', async () => {
    const { screen, calls } = fakeScreen(['retry', 'retry', 'close'])
    const run = vi.fn(setupThatFails('venv', 99, 'no network'))

    const ready = await runSetupUntilDone(venv, screen, run)

    expect(ready).toBe(false)
    expect(run).toHaveBeenCalledTimes(3)
    expect(calls.filter((c) => c === 'fatal:no network')).toHaveLength(3)
    expect(calls.filter((c) => c === 'reset')).toHaveLength(2)
  })

  it('logs each failure, and the setup log lines', async () => {
    const { screen } = fakeScreen(['close'])

    await runSetupUntilDone(venv, screen, setupThatFails('venv', 1, 'boom'))

    expect(vi.mocked(log.error).mock.calls.map((c) => String(c[0]))).toEqual([
      'runtime: first-run setup failed: boom'
    ])
    expect(vi.mocked(log.info).mock.calls.map((c) => String(c[0]))).toContain(
      'runtime-setup: python ok'
    )
  })
})
