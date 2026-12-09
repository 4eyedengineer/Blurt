import { rmSync } from 'fs'

export function teardown(): void {
  const dir = process.env.BLURT_TEST_TMP
  if (dir) rmSync(dir, { recursive: true, force: true })
}
