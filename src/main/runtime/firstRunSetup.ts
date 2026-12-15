import { spawn, spawnSync } from 'child_process'
import { writeFileSync } from 'fs'
import { join } from 'path'
import {
  RUNTIME_MARKER_FILENAME,
  runtimeMarkerContents,
  runtimePipSpecs,
  type VenvPaths
} from './venvResolver'
import { log } from '../log'

// First-run bootstrap: find Python 3.11+, create the venv, pip install the pinned specs.
// It never auto-installs Python; without one it throws `NoPythonFoundError` for the error screen.

export interface PythonCandidate {
  cmd: string
  args: string[]
}

/**
 * Deterministic probe order, first hit wins. Windows tries the `py` launcher
 * before bare `python` (which may be the Store alias stub). macOS probes absolute
 * Homebrew/python.org paths before bare names, because a bare `python3` can resolve
 * to the Xcode CLT stub, which pops a blocking install dialog (and never ships 3.11+).
 * `/usr/bin/python3` is therefore deliberately never listed; bare names stay a last resort.
 */
export function pythonCandidatesFor(platform: NodeJS.Platform): PythonCandidate[] {
  if (platform === 'win32') {
    return [
      { cmd: 'py', args: ['-3.12'] },
      { cmd: 'py', args: ['-3'] },
      { cmd: 'python', args: [] }
    ]
  }
  if (platform === 'darwin') {
    return [
      { cmd: '/opt/homebrew/bin/python3.12', args: [] },
      { cmd: '/opt/homebrew/bin/python3.11', args: [] },
      { cmd: '/opt/homebrew/bin/python3', args: [] },
      { cmd: '/Library/Frameworks/Python.framework/Versions/3.12/bin/python3', args: [] },
      { cmd: '/Library/Frameworks/Python.framework/Versions/3.11/bin/python3', args: [] },
      { cmd: 'python3', args: [] },
      { cmd: 'python', args: [] }
    ]
  }
  // Generic posix fallback, kept so this logic stays unit-testable on Linux (never used there in the app).
  return [
    { cmd: 'python3', args: [] },
    { cmd: 'python', args: [] }
  ]
}

const PROBE_SCRIPT = 'import sys; print(sys.executable); print("%d.%d" % sys.version_info[:2])'

export interface FoundPython {
  exe: string
  version: string
}

/** Oldest Python 3 minor the runtime can use: set by the ONNX Runtime pin's `Requires-Python`, so a 3.10 is rejected before pip fails. */
const MIN_PYTHON_MINOR = 11

/** True for "3.11", "3.12", ... - false for anything older or a malformed version string. */
export function isPythonVersionOk(version: string): boolean {
  const match = version.match(/^(\d+)\.(\d+)$/)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major === 3 && minor >= MIN_PYTHON_MINOR
}

/**
 * Probe timeout. `spawnSync` blocks the main process during startup, and the macOS
 * CLT stub can sit on a modal dialog forever, so a probe must be bounded.
 */
const PYTHON_PROBE_TIMEOUT_MS = 5000

/** Runs a candidate to learn its real `sys.executable` and version; null on any failure, including timeout. */
export function probePython(candidate: PythonCandidate): FoundPython | null {
  try {
    const result = spawnSync(candidate.cmd, [...candidate.args, '-c', PROBE_SCRIPT], {
      encoding: 'utf-8',
      windowsHide: true,
      timeout: PYTHON_PROBE_TIMEOUT_MS
    })
    // Logged separately: "hung" and "not installed" are different problems for whoever reads main.log.
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
      log.warn(
        `runtime: python probe "${candidate.cmd}" timed out after ${PYTHON_PROBE_TIMEOUT_MS}ms and was killed - treating as unusable`
      )
      return null
    }
    if (result.error || result.status !== 0 || !result.stdout) return null
    const lines = result.stdout.trim().split(/\r?\n/)
    const exe = lines[0]?.trim()
    const version = lines[1]?.trim()
    if (!exe || !version || !isPythonVersionOk(version)) return null
    return { exe, version }
  } catch {
    return null
  }
}

/** First candidate (in `pythonCandidatesFor` order) that is Python 3.11+, or null. */
function findPython(platform: NodeJS.Platform = process.platform): FoundPython | null {
  for (const candidate of pythonCandidatesFor(platform)) {
    const found = probePython(candidate)
    if (found) return found
  }
  return null
}

/**
 * User-facing copy for `NoPythonFoundError`, shown on the setup error screen. The darwin text
 * names the Xcode CLT stub because running `python3` in Terminal triggers its install dialog.
 * Non-darwin platforms get the Windows copy (only win32 and darwin reach this in practice).
 */
export function noPythonFoundMessage(platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return (
      'No Python 3.11+ installation was found. Install it with Homebrew ' +
      '("brew install python@3.12") or a python.org installer for macOS, then ' +
      "relaunch Blurt. (macOS's built-in /usr/bin/python3 is just an Xcode " +
      'Command Line Tools stub, not a full interpreter, so it does not count.)'
    )
  }
  return 'No Python 3.11+ installation was found. Install Python 3.11+ from python.org (check "Add python.exe to PATH"), then relaunch Blurt.'
}

/** Thrown by `runFirstRunSetup` when no Python 3.11+ is found; its message is shown verbatim (see `noPythonFoundMessage`). */
export class NoPythonFoundError extends Error {
  constructor(platform: NodeJS.Platform = process.platform) {
    super(noPythonFoundMessage(platform))
    this.name = 'NoPythonFoundError'
  }
}

export type SetupLogFn = (line: string) => void

/** Spawns `cmd args`, streaming whole stdout/stderr lines (buffered across chunks) to `onLine`; rejects on a non-zero exit. */
function streamSpawn(cmd: string, args: string[], onLine: SetupLogFn): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true })
    let tail = ''
    const handleChunk = (chunk: Buffer): void => {
      const combined = tail + chunk.toString('utf-8')
      const lines = combined.split('\n')
      tail = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '')
        if (line.trim().length > 0) onLine(line)
      }
    }
    child.stdout?.on('data', handleChunk)
    child.stderr?.on('data', handleChunk)
    child.on('error', (err) => reject(err))
    child.on('close', (code) => {
      if (tail.trim().length > 0) onLine(tail)
      if (code === 0) resolve()
      else reject(new Error(`'${cmd} ${args.join(' ')}' exited with code ${code}`))
    })
  })
}

export interface SetupStepDef {
  id: 'python' | 'venv' | 'litert-lm'
  label: string
}

/** Ordered steps shown on the setup screen. */
export const SETUP_STEPS: SetupStepDef[] = [
  { id: 'python', label: 'Finding Python 3.11+' },
  { id: 'venv', label: 'Creating virtual environment' },
  { id: 'litert-lm', label: 'Installing speech engine' }
]

export interface FirstRunSetupCallbacks {
  onStepStart: (stepId: SetupStepDef['id']) => void
  onStepDone: (stepId: SetupStepDef['id']) => void
  /** The step that was running when setup threw; the error itself is the rejection. Never called for a step that finished. */
  onStepFailed: (stepId: SetupStepDef['id']) => void
  onLine: SetupLogFn
}

/** Runs one step, reporting its start and how it ended; a failure is reported, then rethrown. */
async function runStep<T>(
  id: SetupStepDef['id'],
  callbacks: FirstRunSetupCallbacks,
  step: () => T | Promise<T>
): Promise<T> {
  callbacks.onStepStart(id)
  try {
    const result = await step()
    callbacks.onStepDone(id)
    return result
  } catch (err) {
    callbacks.onStepFailed(id)
    throw err
  }
}

/**
 * Runs every step in order, with no per-step skip logic, so it can be run again over what a failed
 * run left behind (the setup screen's "Try again"). Only called when `isVenvHealthy` is false.
 */
export async function runFirstRunSetup(
  venv: VenvPaths,
  callbacks: FirstRunSetupCallbacks
): Promise<FoundPython> {
  const python = await runStep('python', callbacks, () => {
    const found = findPython()
    if (!found) throw new NoPythonFoundError()
    callbacks.onLine(`Using ${found.exe} (Python ${found.version})`)
    return found
  })

  await runStep('venv', callbacks, async () => {
    callbacks.onLine(`Creating virtual environment at ${venv.venvDir}`)
    await streamSpawn(python.exe, ['-m', 'venv', venv.venvDir], callbacks.onLine)
  })

  await runStep('litert-lm', callbacks, async () => {
    callbacks.onLine('Upgrading pip...')
    await streamSpawn(
      venv.pythonExe,
      ['-m', 'pip', 'install', '--quiet', '--upgrade', 'pip'],
      callbacks.onLine
    )
    // One pip call so the resolver sees the whole set and the marker implies they installed together.
    const specs = runtimePipSpecs()
    callbacks.onLine(`Installing ${specs.join(', ')}...`)
    await streamSpawn(
      venv.pythonExe,
      ['-m', 'pip', 'install', '--quiet', ...specs],
      callbacks.onLine
    )
    // Written last, only on success: writing it earlier would let a half-installed venv look complete.
    writeFileSync(join(venv.venvDir, RUNTIME_MARKER_FILENAME), runtimeMarkerContents(), 'utf-8')
  })

  return python
}
