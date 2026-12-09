/**
 * Model catalog and download types shared by ModelManager and Settings. The `.litertlm`
 * filename is resolved from the HuggingFace API at download time (maintainers rename files);
 * only the repo and an approximate size are hardcoded.
 */
import type { ModelId } from './types'

export interface ModelCatalogEntry {
  id: ModelId
  label: string
  /** ungated HuggingFace repo id, e.g. "litert-community/gemma-4-E2B-it-litert-lm". */
  repo: string
  /**
   * Directory name under `models/` holding the file, and the exact `model` field sent on every
   * `/v1/chat/completions` request. Not our `ModelId`: the server doesn't know that.
   */
  alias: string
  /** Rough size for the pre-download hint. */
  approxSizeBytes: number
}

export const MODEL_CATALOG: ModelCatalogEntry[] = [
  {
    id: 'gemma-4-e2b',
    label: 'Gemma 4 E2B',
    repo: 'litert-community/gemma-4-E2B-it-litert-lm',
    alias: 'e2b',
    approxSizeBytes: 2_588_147_712
  },
  {
    id: 'gemma-4-e4b',
    label: 'Gemma 4 E4B',
    repo: 'litert-community/gemma-4-E4B-it-litert-lm',
    alias: 'e4b',
    approxSizeBytes: 3_659_530_240
  },
  {
    id: 'gemma-4-12b',
    label: 'Gemma 4 12B',
    repo: 'litert-community/gemma-4-12B-it-litert-lm',
    alias: '12b',
    approxSizeBytes: 6_547_589_312
  }
]

export function getCatalogEntry(id: ModelId): ModelCatalogEntry {
  const entry = MODEL_CATALOG.find((m) => m.id === id)
  if (!entry) throw new Error(`Unknown model id: ${id}`)
  return entry
}

export type ModelDownloadState =
  'idle' | 'resolving' | 'downloading' | 'done' | 'error' | 'cancelled'

export interface ModelDownloadProgress {
  modelId: ModelId
  state: ModelDownloadState
  /** Bytes received so far, including what an earlier attempt wrote when resuming. */
  receivedBytes: number
  /** Total bytes if known (the response's Content-Length). */
  totalBytes: number | null
  error?: string
  /** The precise text behind `error` when that is a short rewording; hover text, like `BackendStatus.detail`. */
  detail?: string
}

export interface InstalledModelInfo {
  modelId: ModelId
  filePath: string
  sizeBytes: number
}
