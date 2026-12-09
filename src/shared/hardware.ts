/**
 * Hardware facts gathered by main/hardware/hardwareProbe.ts, in shared/ so the pure
 * `modelRequirements.ts` policy can use them from the renderer. Undeterminable fields are
 * `null`, never a guess.
 */

export interface GpuInfo {
  /** Adapter display name (registry DriverDesc). */
  name: string
  /**
   * Dedicated VRAM in bytes, from the registry's 64-bit `qwMemorySize` (not `AdapterRAM`, a
   * uint32 that overflows past 4 GiB). `null` means no dedicated VRAM value (e.g. integrated
   * graphics): not zero, and not "assume the worst".
   */
  dedicatedVramBytes: number | null
}

export interface HardwareProbeResult {
  /** Total system RAM in bytes, from os.totalmem(). Always known. */
  totalRamBytes: number
  /** Free bytes on the model directory's drive; `null` if statfs failed. */
  freeDiskBytes: number | null
  /** Detected adapters; `[]` off Windows or if the probe failed or timed out, never a guess. */
  gpus: GpuInfo[]
}
