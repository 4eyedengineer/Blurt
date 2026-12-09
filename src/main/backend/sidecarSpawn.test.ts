import { EventEmitter } from 'events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type FakeChild = EventEmitter & {
  pid: number
  stdout: EventEmitter
  stderr: EventEmitter
  kill: () => boolean
}

const children: FakeChild[] = []
/** What the next children do on spawn - false leaves a child that never says anything. */
const behaviour = { announce: true }

vi.mock('child_process', () => ({
  spawn: vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      pid: 2000 + children.length,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: (): boolean => {
        child.emit('exit', null, 'SIGTERM')
        return true
      }
    }) as FakeChild
    children.push(child)
    // What serve_gpu.py prints once it is bound and its engine is up. A
    // distinct port per child, as `--port 0` gives.
    if (behaviour.announce) announce(child, 20000 + children.length)
    return child
  }),
  spawnSync: vi.fn()
}))
vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

function announce(child: FakeChild, port: number): void {
  queueMicrotask(() => {
    child.stdout.emit('data', Buffer.from(`BLURT_PORT=${port}\nBLURT_EFFECTIVE_BACKEND=gpu\n`))
  })
}

import { spawn } from 'child_process'
import { Sidecar, type SidecarOptions } from './sidecar'

// Both only need to exist on disk; nothing here runs them.
const PYTHON = process.execPath
const WRAPPER = process.execPath

function makeSidecar(extra: Partial<SidecarOptions> = {}): Sidecar {
  return new Sidecar({
    pythonPath: PYTHON,
    scriptPath: WRAPPER,
    env: { LITERT_LM_DIR: '/litert-lm' },
    readyPollIntervalMs: 5,
    readyTimeoutMs: 400,
    ...extra
  })
}

const fetched: string[] = []

beforeEach(() => {
  children.length = 0
  fetched.length = 0
  behaviour.announce = true
  vi.mocked(spawn).mockClear()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      fetched.push(url)
      return { ok: true }
    })
  )
})

describe('Sidecar spawn', () => {
  it('runs the wrapper with the runtime interpreter, directly, on port 0', async () => {
    const sidecar = makeSidecar()
    await sidecar.start()

    expect(spawn).toHaveBeenCalledTimes(1)
    const [command, args, options] = vi.mocked(spawn).mock.calls[0]
    expect(command).toBe(PYTHON)
    expect(args).toEqual([WRAPPER, 'serve', '--host', '127.0.0.1', '--port', '0', '--verbose'])
    // Argv, never a shell line.
    expect(options).not.toHaveProperty('shell')
    expect(options?.env).toMatchObject({
      LITERT_LM_DIR: '/litert-lm',
      BLURT_PARENT_PID: String(process.pid)
    })
    sidecar.stop()
  })

  it('takes the port the child reports, and is ready only once it has', async () => {
    const sidecar = makeSidecar()
    await sidecar.start()

    expect(sidecar.getBaseUrl()).toBe('http://127.0.0.1:20001')
    // Readiness was judged against that port, not a guessed one.
    expect(fetched.every((url) => url === 'http://127.0.0.1:20001/v1/models')).toBe(true)
    expect(sidecar.getState()).toBe('ready')
    sidecar.stop()
  })

  it('is not ready while the child has not said where it is listening', async () => {
    behaviour.announce = false
    const sidecar = makeSidecar({ readyTimeoutMs: 100 })

    await expect(sidecar.start()).rejects.toThrow(/never reported its port/)

    expect(sidecar.getBaseUrl()).toBeNull()
    expect(fetched).toEqual([]) // nothing was polled at an address nobody announced
    sidecar.stop()
  })
})

/**
 * Every spawn is a new process on a port of its own. The backend asks the
 * sidecar for its address on every request, so what matters is that the
 * address follows the child - and is never the dead one's.
 */
describe('Sidecar fresh port per spawn', () => {
  it('moves to the new port after a crash restart, and has none in between', async () => {
    vi.useFakeTimers()
    try {
      const sidecar = makeSidecar({ readyTimeoutMs: 60_000 })
      const started = sidecar.start()
      await vi.advanceTimersByTimeAsync(10) // one poll: the port has been announced by now
      await started
      expect(sidecar.getBaseUrl()).toBe('http://127.0.0.1:20001')

      children[0].emit('exit', 1, null) // a crash of a child that had been serving
      expect(sidecar.getBaseUrl()).toBeNull()

      await vi.advanceTimersByTimeAsync(1000) // the first backoff
      await vi.advanceTimersByTimeAsync(20) // one poll: the new child has announced itself

      expect(sidecar.getState()).toBe('ready')
      expect(sidecar.getBaseUrl()).toBe('http://127.0.0.1:20002')
      const portArgs = vi.mocked(spawn).mock.calls.map(([, args]) => args?.slice(-3))
      expect(portArgs).toEqual([
        ['--port', '0', '--verbose'],
        ['--port', '0', '--verbose']
      ])
      sidecar.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('moves to the new port when the one-shot CPU retry respawns a child that died before ready', async () => {
    behaviour.announce = false
    const sidecar = makeSidecar({ readyTimeoutMs: 2000 })
    const started = sidecar.start()
    await vi.waitFor(() => expect(children).toHaveLength(1))
    children[0].emit('exit', 7, null) // died before saying anything

    await vi.waitFor(() => expect(children).toHaveLength(2))
    announce(children[1], 31337)
    await started

    expect(sidecar.getBaseUrl()).toBe('http://127.0.0.1:31337')
    expect(vi.mocked(spawn).mock.calls[1][2]?.env).toMatchObject({
      LITERT_LM_SERVE_BACKEND: 'cpu'
    })
    sidecar.stop()
  })

  it('does not let a straggling line from a dead child hand its freed port to the next one', async () => {
    const sidecar = makeSidecar()
    await sidecar.start()
    children[0].emit('exit', 1, null)
    expect(sidecar.getBaseUrl()).toBeNull()

    children[0].stdout.emit('data', Buffer.from('BLURT_PORT=20001\n'))

    expect(sidecar.getBaseUrl()).toBeNull()
    sidecar.stop()
  })

  it('forgets the address when stopped', async () => {
    const sidecar = makeSidecar()
    await sidecar.start()
    sidecar.stop()
    expect(sidecar.getBaseUrl()).toBeNull()
  })
})
