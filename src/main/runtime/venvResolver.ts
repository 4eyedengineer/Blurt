import { existsSync, readFileSync } from 'fs'
// `join` is host-native: used only to read a real file. Path construction uses posix/win32 explicitly.
import { join, posix, win32 } from 'path'

/**
 * Everything pip-installed into the runtime venv, pinned, in install order.
 * Versions are bumped deliberately once verified on a real host, never by
 * `--upgrade`. The ONNX Runtime build is per-platform (`-directml` on Windows
 * puts the recogniser on any D3D12 GPU; the two packages conflict). Its pin
 * also sets the floors: Python >= 3.11 (`isPythonVersionOk`) and macOS 14+
 * (`minimumSystemVersion` in electron-builder.yml). macOS is arm64 only because
 * `litert-lm-api` ships no Intel wheel; pip's own failure text is the intended error.
 */
export function runtimePipSpecs(platform: NodeJS.Platform = process.platform): string[] {
  const onnxRuntime = platform === 'win32' ? 'onnxruntime-directml==1.24.4' : 'onnxruntime==1.24.4'
  return ['litert-lm==0.14.0', onnxRuntime, 'onnx-asr==0.12.0', 'numpy>=2.0']
}

/** Written into the venv once every spec installed cleanly; see isVenvHealthy. */
export const RUNTIME_MARKER_FILENAME = '.blurt-runtime'

/** Expected marker contents. Compared exactly, so spec order and platform (ONNX Runtime build) both matter. */
export function runtimeMarkerContents(platform: NodeJS.Platform = process.platform): string {
  return runtimePipSpecs(platform).join('\n')
}

// Locates the self-managed venv (win32 `%LOCALAPPDATA%\Blurt`, darwin Application Support) with no
// PATH lookups, independent of any dev venv. The posix layout also lets this run on plain Linux in tests.

export interface VenvPaths {
  venvDir: string
  pythonExe: string
  litertLmExe: string
}

/**
 * Windows vs posix venv layout. Uses `path.win32`/`path.posix` explicitly (not the
 * host-following `join`) so it is deterministic and testable from any host.
 */
export function venvPathsFor(venvDir: string, platform: NodeJS.Platform): VenvPaths {
  const join = platform === 'win32' ? win32.join : posix.join
  if (platform === 'win32') {
    return {
      venvDir,
      pythonExe: join(venvDir, 'Scripts', 'python.exe'),
      litertLmExe: join(venvDir, 'Scripts', 'litert-lm.exe')
    }
  }
  return {
    venvDir,
    pythonExe: join(venvDir, 'bin', 'python'),
    litertLmExe: join(venvDir, 'bin', 'litert-lm')
  }
}

/**
 * Whether this platform gets a self-managed venv (win32 and darwin only). Callers
 * must check it first; `getRuntimeBaseDir` throws on other platforms. Linux/WSL has
 * no standard base directory and uses a contributor-managed venv (`resolveDevPython`).
 */
export function isRuntimeManagedPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

/**
 * Interpreter for platforms without a managed venv (Linux/WSL, dev): `BLURT_PYTHON`, else
 * the repo's `.runtime/venv`. Not existence-checked; the sidecar reports a missing one at spawn.
 */
export function resolveDevPython(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.BLURT_PYTHON?.trim()
  if (override) return override
  return venvPathsFor(join(repoRoot, '.runtime', 'venv'), 'linux').pythonExe
}

/**
 * Base directory of the managed venv: `%LOCALAPPDATA%\Blurt` or `~/Library/Application Support/Blurt`.
 * Read from the environment, not `app.getPath` (which has no localAppData, and keeps this module
 * free of `electron`). Throws on a missing env var or unsupported platform.
 */
export function getRuntimeBaseDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA
    if (!localAppData) {
      throw new Error(
        "LOCALAPPDATA environment variable is not set - can't resolve the runtime venv location. This is expected only on Windows; the packaged app requires it."
      )
    }
    return win32.join(localAppData, 'Blurt')
  }
  if (platform === 'darwin') {
    const home = env.HOME
    if (!home) {
      throw new Error(
        "HOME environment variable is not set - can't resolve the runtime venv location. This is expected only on macOS; the packaged app requires it."
      )
    }
    return posix.join(home, 'Library', 'Application Support', 'Blurt')
  }
  throw new Error(
    `Unsupported platform '${platform}' - the self-managed runtime venv is only implemented for win32 and darwin (see isRuntimeManagedPlatform).`
  )
}

/**
 * Whether the venv is usable as-is. Existing executables aren't enough: an older
 * venv lacks newer packages, so the marker must match this build's spec list
 * exactly (absent, stale or half-written means re-provision; pip skips satisfied packages).
 */
export function isVenvHealthy(paths: VenvPaths): boolean {
  if (!existsSync(paths.pythonExe) || !existsSync(paths.litertLmExe)) return false
  try {
    const marker = readFileSync(join(paths.venvDir, RUNTIME_MARKER_FILENAME), 'utf-8')
    return marker.trim() === runtimeMarkerContents().trim()
  } catch {
    return false
  }
}
