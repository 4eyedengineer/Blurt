import { existsSync, mkdtempSync, rmSync } from 'fs'
import { EventEmitter } from 'events'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

/** What the next child processes do: `probe` answers the Python probe, `exits` are the exit codes of the spawned commands in order (venv, pip upgrade, pip install). */
const plan = vi.hoisted(() => ({
  probe: { status: 0, stdout: '/usr/bin/python3\n3.12\n' } as { status: number; stdout?: string },
  exits: [] as number[],
  spawned: [] as string[]
}))

vi.mock('child_process', () => ({
  spawnSync: vi.fn(() => plan.probe),
  spawn: vi.fn((cmd: string, args: string[]) => {
    plan.spawned.push(`${cmd} ${args.join(' ')}`)
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter()
    })
    const code = plan.exits.shift() ?? 0
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('some output\n'))
      child.emit('close', code)
    })
    return child
  })
}))

import { NoPythonFoundError, runFirstRunSetup, type FirstRunSetupCallbacks } from './firstRunSetup'
import { RUNTIME_MARKER_FILENAME, venvPathsFor } from './venvResolver'

describe('runFirstRunSetup', () => {
  let dir: string
  let events: string[]
  let callbacks: FirstRunSetupCallbacks

  const venv = (): ReturnType<typeof venvPathsFor> => venvPathsFor(join(dir, 'venv'), 'linux')
  const marker = (): string => join(dir, 'venv', RUNTIME_MARKER_FILENAME)

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'blurt-setup-'))
    // The marker is written into the venv directory, which a real `python -m venv` would have made.
    plan.probe = { status: 0, stdout: '/usr/bin/python3\n3.12\n' }
    plan.exits = []
    plan.spawned = []
    events = []
    callbacks = {
      onStepStart: (id) => events.push(`start:${id}`),
      onStepDone: (id) => events.push(`done:${id}`),
      onStepFailed: (id) => events.push(`failed:${id}`),
      onLine: () => {}
    }
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('reports each step starting and finishing, and none failing, when everything works', async () => {
    const { mkdirSync } = await import('fs')
    mkdirSync(join(dir, 'venv'), { recursive: true })

    await runFirstRunSetup(venv(), callbacks)

    expect(events).toEqual([
      'start:python',
      'done:python',
      'start:venv',
      'done:venv',
      'start:litert-lm',
      'done:litert-lm'
    ])
    expect(existsSync(marker())).toBe(true)
  })

  // The screen showed a failed step as an unfinished one: nothing ever marked it.
  it('marks the Python step failed when none is found, and finishes no step', async () => {
    plan.probe = { status: 1 }

    await expect(runFirstRunSetup(venv(), callbacks)).rejects.toBeInstanceOf(NoPythonFoundError)

    expect(events).toEqual(['start:python', 'failed:python'])
    expect(plan.spawned).toEqual([])
  })

  it('marks the venv step failed when the environment cannot be created', async () => {
    plan.exits = [1]

    await expect(runFirstRunSetup(venv(), callbacks)).rejects.toThrow(/exited with code 1/)

    expect(events).toEqual(['start:python', 'done:python', 'start:venv', 'failed:venv'])
  })

  it('marks the install step failed when pip fails, and leaves no marker saying it worked', async () => {
    const { mkdirSync } = await import('fs')
    mkdirSync(join(dir, 'venv'), { recursive: true })
    plan.exits = [0, 0, 1] // venv, pip upgrade, pip install

    await expect(runFirstRunSetup(venv(), callbacks)).rejects.toThrow(/exited with code 1/)

    expect(events).toEqual([
      'start:python',
      'done:python',
      'start:venv',
      'done:venv',
      'start:litert-lm',
      'failed:litert-lm'
    ])
    expect(existsSync(marker())).toBe(false)
  })

  it('can be run again over what a failed run left, and then succeeds', async () => {
    const { mkdirSync } = await import('fs')
    mkdirSync(join(dir, 'venv'), { recursive: true })
    plan.exits = [0, 0, 1]
    await expect(runFirstRunSetup(venv(), callbacks)).rejects.toThrow()
    events.length = 0

    plan.exits = [] // the network is back
    await runFirstRunSetup(venv(), callbacks)

    expect(events.filter((e) => e.startsWith('failed'))).toEqual([])
    expect(events).toContain('done:litert-lm')
    expect(existsSync(marker())).toBe(true)
  })
})
