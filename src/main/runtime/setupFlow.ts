import { runFirstRunSetup } from './firstRunSetup'
import type { VenvPaths } from './venvResolver'
import { log } from '../log'

/** What the first-run setup screen offers `runSetupUntilDone`; `SetupWindow` is the real one. */
export interface SetupScreen {
  setStepState(id: string, state: 'active' | 'done' | 'error'): Promise<void>
  appendLog(line: string): Promise<void>
  /** Shows the failure with its two ways out. */
  showFatalError(message: string): Promise<void>
  /** Which of them the user takes. Closing the window counts as 'close'. */
  waitForChoice(): Promise<'retry' | 'close'>
  /** Back to a screen that is setting up: every step pending, the failure hidden. */
  reset(): Promise<void>
  close(): void
}

/**
 * Runs first-run setup on `screen` until it succeeds or the user gives up. A failure marks the
 * step that failed, shows why, and waits: "Try again" runs the whole thing again over what the
 * failed run left (a network that was down, a Python installed since), "Close" ends it. Returns
 * whether the runtime is ready; on false the caller quits, as there is no app without one.
 * `run` is `runFirstRunSetup`, replaceable so the loop can be tested without a Python.
 */
export async function runSetupUntilDone(
  venv: VenvPaths,
  screen: SetupScreen,
  run: typeof runFirstRunSetup = runFirstRunSetup
): Promise<boolean> {
  for (;;) {
    try {
      await run(venv, {
        onStepStart: (id) => void screen.setStepState(id, 'active'),
        onStepDone: (id) => void screen.setStepState(id, 'done'),
        onStepFailed: (id) => void screen.setStepState(id, 'error'),
        onLine: (line) => {
          log.info(`runtime-setup: ${line}`)
          void screen.appendLog(line)
        }
      })
      log.info(`runtime: first-run setup complete (${venv.venvDir})`)
      screen.close()
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.error(`runtime: first-run setup failed: ${message}`)
      await screen.showFatalError(message)
      if ((await screen.waitForChoice()) === 'close') return false
      log.info('runtime: first-run setup: trying again')
      await screen.reset()
    }
  }
}
