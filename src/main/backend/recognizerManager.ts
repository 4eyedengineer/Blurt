import { existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import { log } from '../log'
import { assertFreeSpace, partBytes, type FreeBytesFn } from './diskSpace'
import { downloadFile } from './downloadFile'

/**
 * The speech recogniser, downloaded and kept separately from the language model (`ModelManager`,
 * which follows this same pattern). These are several files fetched once and read off disk by
 * `resources/asr.py`, not the one `.litertlm` the engine serves.
 */

/**
 * NVIDIA Parakeet TDT 0.6B, converted to ONNX, int8. Runs on the GPU via DirectML; see
 * resources/asr.py for the accuracy and speed comparison behind choosing it. CC-BY-4.0
 * (attribution only, see NOTICE) and ungated, so the unauthenticated HuggingFace fetches below
 * work. English-only; `nemo-parakeet-tdt-0.6b-v3` is the multilingual sibling.
 */
export const RECOGNIZER_REPO = 'istupakov/parakeet-tdt-0.6b-v2-onnx'

/** Exactly the files onnx-asr needs to load this model from a local directory. The repo's fp32 weights (a 2.4 GB `.onnx.data`) would nearly quadruple the download. */
export const RECOGNIZER_FILES = [
  'encoder-model.int8.onnx',
  'decoder_joint-model.int8.onnx',
  'nemo128.onnx',
  'vocab.txt',
  'config.json'
]

/** What RECOGNIZER_FILES weighs on Hugging Face, in bytes - the denominator for the progress percentage (clamped at 100 if the repo ever grows). */
export const RECOGNIZER_APPROX_BYTES = 661_331_545

export interface RecognizerPaths {
  /** Directory holding RECOGNIZER_FILES - onnx-asr loads the model from here. */
  modelDir: string
}

export class RecognizerManager {
  private readonly dir: string
  private readonly freeBytes: FreeBytesFn | undefined
  /** In-flight download, so two callers (a rebuild and a retry, say) share one fetch instead of racing on the same .part file. */
  private inFlight: Promise<RecognizerPaths> | null = null
  /** Every caller waiting on `inFlight`, so each still hears its progress. */
  private readonly listeners = new Set<(percent: number) => void>()

  /** `freeBytes` replaces the real free-space probe; tests only. */
  constructor(userDataDir: string, freeBytes?: FreeBytesFn) {
    this.dir = join(userDataDir, 'recognizer')
    this.freeBytes = freeBytes
    mkdirSync(this.dir, { recursive: true })
  }

  getPaths(): RecognizerPaths {
    return { modelDir: this.dir }
  }

  /** Every file present. None is useful alone, so this is deliberately all-or-nothing. */
  isInstalled(): boolean {
    return RECOGNIZER_FILES.every((name) => existsSync(join(this.dir, name)))
  }

  /**
   * Returns the recogniser's paths, downloading first if absent. Called on every rebuild, so usually
   * an existence check; a fresh install fetches ~661 MB, which the caller reports as a startup step.
   * `onProgress` gets the whole percent (0-100) each time it changes.
   */
  async ensureDownloaded(onProgress?: (percent: number) => void): Promise<RecognizerPaths> {
    if (this.isInstalled()) return this.getPaths()
    if (onProgress) this.listeners.add(onProgress)
    this.inFlight ??= this.downloadAll().finally(() => {
      this.inFlight = null
    })
    try {
      return await this.inFlight
    } finally {
      if (onProgress) this.listeners.delete(onProgress)
    }
  }

  private async downloadAll(): Promise<RecognizerPaths> {
    log.info(`recognizer: downloading speech recognition model (${RECOGNIZER_FILES.length} files)`)
    try {
      // Every file is fetched afresh, less whatever `.part` an earlier attempt left to resume.
      await assertFreeSpace({
        dir: this.dir,
        remainingBytes:
          RECOGNIZER_APPROX_BYTES -
          partBytes(RECOGNIZER_FILES.map((name) => join(this.dir, `${name}.part`))),
        freeBytes: this.freeBytes
      })
      // Largest first, each file renamed into place only once complete, so a mid-way failure
      // cannot leave a partial install that the all-or-nothing isInstalled() would call finished.
      let finishedBytes = 0
      let lastPercent = -1
      for (const name of RECOGNIZER_FILES) {
        finishedBytes += await downloadFile({
          url: `https://huggingface.co/${RECOGNIZER_REPO}/resolve/main/${name}`,
          destination: join(this.dir, name),
          onProgress: (received) => {
            const percent = Math.min(
              100,
              Math.floor(((finishedBytes + received) / RECOGNIZER_APPROX_BYTES) * 100)
            )
            if (percent === lastPercent) return
            lastPercent = percent
            for (const listener of this.listeners) listener(percent)
          }
        })
      }
      log.info('recognizer: ready')
      return this.getPaths()
    } catch (err) {
      log.error(`recognizer: download failed: ${err instanceof Error ? err.message : String(err)}`)
      throw err
    }
  }
}
