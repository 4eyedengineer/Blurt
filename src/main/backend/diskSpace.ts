import { existsSync, statSync } from 'fs'
import { dirname } from 'path'
import { statfs } from 'fs/promises'
import { log } from '../log'

/** Free space that must remain after a download, so a download does not leave the drive at zero. */
export const FREE_SPACE_MARGIN_BYTES = 1024 ** 3

/** Free bytes on the volume holding `dir`; injectable so tests need not depend on the host's disk. */
export type FreeBytesFn = (dir: string) => Promise<number>

/**
 * What the user can write there: `bavail` (quota-aware), not `bfree`. Probes the nearest folder
 * that exists, since on a fresh install the download's own folder is not created yet.
 */
export const freeBytesOn: FreeBytesFn = async (dir) => {
  let probe = dir
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe)
  const stats = await statfs(probe)
  return stats.bavail * stats.bsize
}

const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`

/**
 * Refuses a download the destination volume cannot hold, before a byte is fetched: a 2.6 GB file
 * that fills the drive halfway fails minutes in, and leaves the drive full. `remainingBytes` is
 * what is still to fetch (the total less any `.part` already on disk); `FREE_SPACE_MARGIN_BYTES`
 * must be left over. Throws an ENOSPC error, so the same `isDiskFullFailure` wording applies as
 * for a drive that fills mid-write.
 *
 * A probe that itself fails (an unusual filesystem) lets the download go ahead: the mid-write
 * ENOSPC handling in `downloadFile` is still there.
 */
export async function assertFreeSpace(options: {
  dir: string
  remainingBytes: number
  freeBytes?: FreeBytesFn
}): Promise<void> {
  const { dir, remainingBytes, freeBytes = freeBytesOn } = options
  if (remainingBytes <= 0) return
  let free: number
  try {
    free = await freeBytes(dir)
  } catch (err) {
    log.warn(
      `disk: could not read free space for ${dir}, downloading anyway: ${err instanceof Error ? err.message : String(err)}`
    )
    return
  }
  const needed = remainingBytes + FREE_SPACE_MARGIN_BYTES
  if (free >= needed) return
  const message =
    `ENOSPC: not enough free space on the drive holding ${dir}: ` +
    `${gb(needed)} needed (${gb(remainingBytes)} to download plus ${gb(FREE_SPACE_MARGIN_BYTES)} spare), ${gb(free)} free`
  log.error(`disk: ${message}`)
  throw Object.assign(new Error(message), { code: 'ENOSPC' })
}

/** Bytes already on disk across `.part` files (0 for one that does not exist) - what a resumed download will not fetch again. */
export function partBytes(partPaths: string[]): number {
  return partPaths.reduce((sum, path) => sum + (existsSync(path) ? statSync(path).size : 0), 0)
}
