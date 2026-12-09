/**
 * Pure policy: can this machine attempt a model, and what to tell the user. No Electron/DOM/Node
 * imports, so main (to gate downloads) and the renderer (Settings) compute identical numbers.
 */
import type { ModelCatalogEntry } from './models'
import type { HardwareProbeResult } from './hardware'

const GIB = 1024 ** 3

/** One copy of the model plus ~1 GiB of engine shader/weight caches that appear beside it. */
export function requiredDiskBytes(approxSizeBytes: number): number {
  return approxSizeBytes + GIB
}

/** The weights must be fully resident in RAM, even on the CPU fallback: model size plus 2 GiB headroom. */
export function requiredRamBytes(approxSizeBytes: number): number {
  return approxSizeBytes + 2 * GIB
}

export interface ModelRequirementsResult {
  /** Hard stops: download/run should not proceed while any exist. */
  blockers: string[]
  /** Non-blocking, e.g. "will run on CPU instead". */
  notes: string[]
}

function formatGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GB`
}

/**
 * Disk and RAM are hard blockers. VRAM never is (serve_gpu.py falls back to CPU): low VRAM is
 * only a note, and only when VRAM is known. Disk is skipped for an `installed` model, whose
 * space is already spent; RAM and VRAM still apply.
 */
export function checkModelRequirements(
  entry: ModelCatalogEntry,
  hardware: HardwareProbeResult,
  options: { installed?: boolean } = {}
): ModelRequirementsResult {
  const blockers: string[] = []
  const notes: string[] = []

  const neededDisk = requiredDiskBytes(entry.approxSizeBytes)
  if (
    !options.installed &&
    hardware.freeDiskBytes !== null &&
    hardware.freeDiskBytes < neededDisk
  ) {
    blockers.push(
      `Needs about ${formatGiB(neededDisk)} free; this drive has ${formatGiB(hardware.freeDiskBytes)}.`
    )
  }

  const neededRam = requiredRamBytes(entry.approxSizeBytes)
  if (hardware.totalRamBytes < neededRam) {
    blockers.push(
      `Needs about ${formatGiB(neededRam)} RAM; this machine has ${formatGiB(hardware.totalRamBytes)}.`
    )
  }

  const knownVramBytes = hardware.gpus
    .map((gpu) => gpu.dedicatedVramBytes)
    .filter((bytes): bytes is number => bytes !== null)
  if (knownVramBytes.length > 0) {
    const largestVram = Math.max(...knownVramBytes)
    if (largestVram < entry.approxSizeBytes) {
      notes.push(`Not enough GPU VRAM - will run on CPU instead, slower.`)
    }
  }
  // No VRAM determined: say nothing rather than guess.

  return { blockers, notes }
}
