import { app } from 'electron'
import { is } from '@electron-toolkit/utils'
import { computeServeGpuScriptPath } from './gpuWrapperPathCore'

/**
 * Absolute path to `resources/serve_gpu.py`, the `litert-lm serve` wrapper, for `Sidecar.spawnChild`
 * (logic in `gpuWrapperPathCore.ts`). Dev: `<repo>/resources/serve_gpu.py`. Packaged: it ships via
 * electron-builder `extraResources` (see electron-builder.yml), not `asarUnpack`, so it sits beside
 * `app.asar` in `process.resourcesPath`.
 */
export function resolveServeGpuScriptPath(): string {
  return computeServeGpuScriptPath({
    isDev: is.dev,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath
  })
}
