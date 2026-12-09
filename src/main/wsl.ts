import { readFileSync } from 'fs'

/** Pure check on an already-read /proc/version string - see detectWSL. */
export function isWSLVersionString(versionString: string): boolean {
  return /microsoft/i.test(versionString)
}

/** Detects WSL, so Settings can explain why push-to-talk only reaches X11/WSLg windows there. */
export function detectWSL(
  platform: NodeJS.Platform,
  readProcVersion: () => string = () => readFileSync('/proc/version', 'utf8')
): boolean {
  if (platform !== 'linux') return false
  try {
    return isWSLVersionString(readProcVersion())
  } catch {
    return false
  }
}

export function detectWSLReal(): boolean {
  return detectWSL(process.platform)
}
