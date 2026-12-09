import { useEffect, useState } from 'react'
import type { HardwareProbeResult } from '@shared/hardware'

/**
 * This machine's RAM/disk/GPU facts, re-probed on each mount (free disk changes). `null` while loading: Settings shows
 * no blockers yet rather than blocking, since the GPU probe can take seconds on Windows (see hardwareProbe.ts).
 */
export function useHardwareInfo(): HardwareProbeResult | null {
  const [hardware, setHardware] = useState<HardwareProbeResult | null>(null)

  useEffect(() => {
    let cancelled = false
    window.api.models.getHardware().then((result) => {
      if (!cancelled) setHardware(result)
    })
    return () => {
      cancelled = true
    }
  }, [])

  return hardware
}
