import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync } from 'fs'
import { dirname, join } from 'path'
import { log } from '../log'

/**
 * Model files older Blurts left on disk and this one never reads. Two layouts, both Blurt's own:
 *
 * - Up to 1.4.7 kept each download at `<userData>/models/<id>.litertlm` and made the engine a
 *   byte-identical copy at `litert-lm-home/models/<alias>/model.litertlm`, so a model sat on disk
 *   twice. 1.4.8 moved the file into place on first launch; this does the same for an install that
 *   skipped it.
 * - Blurt used to offer Gemma 4 E4B (3.4 GB) and 12B (6.1 GB) beside E2B. Only E2B remains, and the
 *   other two are never loaded, but whatever an install had picked stayed in its engine directory.
 *
 * Only the exact paths named below are touched. `models/e2b` (the live model), the recogniser
 * folder, settings, history and logs are not.
 */

/** The ids of the files 1.4.7 and earlier downloaded to `<userData>/models/`. */
const LEGACY_DOWNLOAD_IDS = ['gemma-4-e2b', 'gemma-4-e4b', 'gemma-4-12b'] as const

/** The only one of them still in use - see `pruneLegacyModels`. */
const CURRENT_LEGACY_ID = 'gemma-4-e2b'

/** The engine directories (under `litert-lm-home/models/`) of the models Blurt no longer offers. */
const RETIRED_ENGINE_ALIASES = ['e4b', '12b'] as const

export interface LegacyModelPaths {
  userDataDir: string
  /** Where the engine reads the E2B model: `litert-lm-home/models/e2b/model.litertlm`. */
  engineFile: string
  /** The exact size of the model Blurt downloads, which decides whether a legacy E2B file is the same one. */
  modelBytes: number
}

/**
 * Deletes the retired models' engine directories and the old `<userData>/models/` downloads. One
 * step is moved rather than deleted: a legacy E2B download is renamed into the engine's place when
 * the engine has no model yet and the file is exactly `modelBytes` long (the size of the pinned
 * download), which saves fetching 2.6 GB again. Not hashed: size is the same evidence the download
 * itself is accepted on. A legacy E2B file of any other size, or one the engine already has a copy
 * of, is deleted.
 *
 * Runs at startup, is safe to run again, and never throws: each step logs its own failure (a file
 * a dying engine still holds open, say) and the rest carry on. Logs paths and sizes only.
 */
export function pruneLegacyModels(paths: LegacyModelPaths): void {
  const { userDataDir, engineFile, modelBytes } = paths
  const engineModelsDir = join(userDataDir, 'litert-lm-home', 'models')
  const legacyDir = join(userDataDir, 'models')

  const step = (what: string, action: () => void): void => {
    try {
      action()
    } catch (err) {
      log.error(
        `model: legacy cleanup: ${what} failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  for (const alias of RETIRED_ENGINE_ALIASES) {
    const dir = join(engineModelsDir, alias)
    step(`removing ${dir}`, () => {
      if (!existsSync(dir)) return
      rmSync(dir, { recursive: true, force: true })
      log.info(`model: legacy cleanup: removed retired model directory ${dir}`)
    })
  }

  for (const id of LEGACY_DOWNLOAD_IDS) {
    const file = join(legacyDir, `${id}.litertlm`)
    step(`handling ${file}`, () => {
      if (!existsSync(file)) return
      const size = statSync(file).size
      if (id === CURRENT_LEGACY_ID && !existsSync(engineFile) && size === modelBytes) {
        mkdirSync(dirname(engineFile), { recursive: true })
        renameSync(file, engineFile)
        log.info(`model: legacy cleanup: moved ${file} (${size} bytes) to ${engineFile}`)
        return
      }
      rmSync(file, { force: true })
      log.info(`model: legacy cleanup: deleted ${file} (${size} bytes)`)
    })

    const part = `${file}.part`
    step(`deleting ${part}`, () => {
      if (!existsSync(part)) return
      rmSync(part, { force: true })
      log.info(`model: legacy cleanup: deleted ${part}`)
    })
  }

  // Only the folder itself, and only once empty: anything else in it is not ours to remove.
  step(`removing ${legacyDir}`, () => {
    if (existsSync(legacyDir) && readdirSync(legacyDir).length === 0) {
      rmdirSync(legacyDir)
      log.info(`model: legacy cleanup: removed empty ${legacyDir}`)
    }
  })
}
