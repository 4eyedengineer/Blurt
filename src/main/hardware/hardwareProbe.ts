import { spawn } from 'child_process'
import { statfsSync } from 'fs'
import { totalmem } from 'os'
import type { GpuInfo, HardwareProbeResult } from '../../shared/hardware'
import { tailOfOutput } from '../backend/modelManager'
import { log } from '../log'

/** Gives up on a wedged PowerShell child so the probe can never hang startup or Settings. */
const GPU_PROBE_TIMEOUT_MS = 4000

/**
 * Prints one "<name> :: qwMemorySize=<value-or-empty>" line per display adapter, plain text
 * so parsing stays a regex. The registry is used because `Win32_VideoController.AdapterRAM`
 * is a uint32 and overflows past ~4 GiB.
 */
const GPU_REGISTRY_SCRIPT = `
$base = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}'
Get-ChildItem -Path $base -ErrorAction SilentlyContinue | ForEach-Object {
  $item = Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue
  if ($item -and $item.DriverDesc) {
    Write-Output "$($item.DriverDesc) :: qwMemorySize=$($item.'HardwareInformation.qwMemorySize')"
  }
}
`.trim()

/**
 * Parses GPU_REGISTRY_SCRIPT output (pure, for unit tests). A blank qwMemorySize (integrated
 * GPUs) is `null`, not 0. Lines that don't match are skipped rather than thrown on.
 */
export function parseGpuRegistryOutput(output: string): GpuInfo[] {
  const gpus: GpuInfo[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = line.match(/^(.*?)\s*::\s*qwMemorySize=(\d*)\s*$/)
    if (!match) continue
    const name = match[1].trim()
    if (!name) continue
    const rawBytes = match[2]
    gpus.push({ name, dedicatedVramBytes: rawBytes ? Number(rawBytes) : null })
  }
  return gpus
}

/**
 * Runs GPU_REGISTRY_SCRIPT. Never throws or hangs: any failure or timeout resolves to `[]`.
 * `windowsHide` stops the console child briefly stealing foreground focus.
 */
function probeGpusWindows(): Promise<GpuInfo[]> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (gpus: GpuInfo[]): void => {
      if (settled) return
      settled = true
      resolve(gpus)
    }

    let child
    try {
      child = spawn(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', GPU_REGISTRY_SCRIPT],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      )
    } catch (err) {
      log.warn(
        `hardware: gpu probe spawn threw: ${err instanceof Error ? err.message : String(err)}`
      )
      finish([])
      return
    }

    const timer = setTimeout(() => {
      log.warn(`hardware: gpu probe timed out after ${GPU_PROBE_TIMEOUT_MS}ms, killing`)
      child.kill()
      finish([])
    }, GPU_PROBE_TIMEOUT_MS)

    let stdout = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8')
    })
    // stderr must be drained: an unread pipe can block the child, and the reason would be lost.
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      log.warn(`hardware: gpu probe failed to run: ${err.message}`)
      finish([])
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      // Parse before looking at the exit code: PowerShell can exit 1 (CLIXML progress noise on
      // stderr) after printing every adapter correctly, so the exit code is only a logged hint.
      const gpus = parseGpuRegistryOutput(stdout)
      if (code !== 0) {
        // Tail, not head: a PowerShell failure puts the exception last (see tailOfOutput).
        const reason = stderr.trim() ? ` - ${tailOfOutput(stderr)}` : ' (no stderr output)'
        const outcome = gpus.length
          ? `using the ${gpus.length} adapter(s) it printed anyway`
          : 'and printed no usable adapter lines'
        log.warn(`hardware: gpu probe exited with code ${code} ${outcome}${reason}`)
      }
      finish(gpus)
    })
  })
}

/**
 * Gathers raw hardware facts (policy lives in modelRequirements.ts). Never throws:
 * disk and GPU failures each degrade to `null`/`[]` independently.
 */
export async function probeHardware(modelsDir: string): Promise<HardwareProbeResult> {
  const totalRamBytes = totalmem()

  let freeDiskBytes: number | null = null
  try {
    const stats = statfsSync(modelsDir)
    freeDiskBytes = stats.bavail * stats.bsize
  } catch (err) {
    log.warn(
      `hardware: statfs failed for ${modelsDir}: ${err instanceof Error ? err.message : String(err)}`
    )
  }

  const gpus = process.platform === 'win32' ? await probeGpusWindows() : []

  log.info(
    `hardware: totalRam=${totalRamBytes} freeDisk=${freeDiskBytes ?? 'unknown'} gpus=${JSON.stringify(gpus)}`
  )

  return { totalRamBytes, freeDiskBytes, gpus }
}
