/**
 * Pure path logic for `resolveServeGpuScriptPath`, split out of `gpuWrapperPath.ts` because importing
 * `electron` at module scope breaks under vitest. See `gpuWrapperPath.ts` for the dev/packaged cases.
 */

/**
 * Joins path segments onto `base` using `base`'s own separator style, not the host OS's (so not
 * `path.join`): deterministic on any host, e.g. a Windows-style `resourcesPath` under a Linux test runner.
 */
function joinPreservingStyle(base: string, ...segments: string[]): string {
  const sep = base.includes('\\') ? '\\' : '/'
  const trimmedBase = base.endsWith('\\') || base.endsWith('/') ? base.slice(0, -1) : base
  return [trimmedBase, ...segments].join(sep)
}

export function computeServeGpuScriptPath(opts: {
  isDev: boolean
  appPath: string
  resourcesPath: string
}): string {
  if (opts.isDev) return joinPreservingStyle(opts.appPath, 'resources', 'serve_gpu.py')
  return joinPreservingStyle(opts.resourcesPath, 'serve_gpu.py')
}
