import { describe, expect, it, vi } from 'vitest'

/**
 * `registerModelManagerIpc` reaches for the real `ipcMain` singleton at
 * module scope, which does not exist outside a running Electron app. Mocked
 * here the same way overlayController.test.ts mocks `clipboard`, with
 * `handle` recording each channel's handler so a test can invoke one directly
 * and observe what it resolves (or rejects) with - which is the whole point
 * below, since "what does the renderer's `invoke` see" is exactly what these
 * tests are about.
 */
const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  BrowserWindow: class {},
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown): void => {
      handlers.set(channel, handler)
    }
  }
}))

vi.mock('../log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import { IPC } from '../../shared/ipc-channels'
import { log } from '../log'
import type { ModelManager } from '../backend/modelManager'
import { registerModelManagerIpc } from './modelManagerIpc'

/** Minimal ModelManager stand-in: only the members the IPC handlers actually touch. */
function fakeModelManager(
  remove: () => Promise<void>,
  download: (modelId: string) => Promise<void> = async () => {}
): ModelManager {
  return {
    listInstalled: () => [],
    getAllProgress: () => [],
    getModelsDir: () => '/tmp/blurt-test-models',
    cancelDownload: () => {},
    download,
    remove,
    on: () => {}
  } as unknown as ModelManager
}

function invokeRemove(): Promise<unknown> {
  const handler = handlers.get(IPC.models.remove)
  if (!handler) throw new Error('remove handler was never registered')
  return Promise.resolve(handler({}, 'gemma-4-e2b'))
}

describe('models:download IPC', () => {
  it('starts the download for the model it was asked for, and nothing else', () => {
    const download = vi.fn(async (): Promise<void> => {})
    registerModelManagerIpc(
      fakeModelManager(async () => {}, download),
      () => null
    )

    const handler = handlers.get(IPC.models.download)
    if (!handler) throw new Error('download handler was never registered')
    handler({}, 'gemma-4-e2b')

    expect(download).toHaveBeenCalledExactlyOnceWith('gemma-4-e2b')
  })
})

describe('models:remove IPC', () => {
  it('waits for the deletion to finish before rebuilding the backend', async () => {
    // `remove()` is async - it retries while the engine's file handle
    // closes - and this used to be called without `await`, so the rebuild
    // raced the retry loop instead of following it.
    const order: string[] = []
    const modelManager = fakeModelManager(async () => {
      order.push('remove:start')
      await new Promise((resolve) => setTimeout(resolve, 10))
      order.push('remove:end')
    })
    const backend = {
      releaseModelFiles: async (): Promise<void> => {
        order.push('release')
      },
      rebuild: async (): Promise<void> => {
        order.push('rebuild')
      }
    }

    registerModelManagerIpc(modelManager, () => null, backend)
    await invokeRemove()

    expect(order).toEqual(['release', 'remove:start', 'remove:end', 'rebuild'])
  })

  it('waits for the engine to be released before deleting anything', async () => {
    // The release resolves once the engine's children have exited, which is
    // when Windows lets go of the model files. Not awaited, `remove` started
    // while the file was still mapped.
    const order: string[] = []
    const modelManager = fakeModelManager(async () => {
      order.push('remove')
    })
    const backend = {
      releaseModelFiles: async (): Promise<void> => {
        order.push('release:start')
        await new Promise((resolve) => setTimeout(resolve, 10))
        order.push('release:end')
      },
      rebuild: async (): Promise<void> => {
        order.push('rebuild')
      }
    }

    registerModelManagerIpc(modelManager, () => null, backend)
    await invokeRemove()

    expect(order).toEqual(['release:start', 'release:end', 'remove', 'rebuild'])
  })

  it('still rebuilds, and reports the failure, when the release itself fails', async () => {
    const remove = vi.fn(async (): Promise<void> => {})
    const backend = {
      releaseModelFiles: async (): Promise<void> => {
        throw new Error('child would not exit')
      },
      rebuild: vi.fn(async (): Promise<void> => {})
    }

    registerModelManagerIpc(fakeModelManager(remove), () => null, backend)

    await expect(invokeRemove()).rejects.toThrow('child would not exit')
    expect(remove).not.toHaveBeenCalled()
    expect(backend.rebuild).toHaveBeenCalledTimes(1)
  })

  it('reports a failed deletion to the renderer instead of resolving as if it worked', async () => {
    // A rejection from `remove` must reach the renderer. Unawaited, it became
    // an unhandled promise rejection while this handler resolved normally -
    // so the renderer was told a deletion had happened that had not, which
    // is the exact silent failure ModelManager.remove's doc comment rules out.
    const modelManager = fakeModelManager(async () => {
      throw new Error('EPERM: operation not permitted, unlink model.litertlm')
    })
    const backend = {
      releaseModelFiles: async (): Promise<void> => {},
      rebuild: vi.fn(async (): Promise<void> => {})
    }

    registerModelManagerIpc(modelManager, () => null, backend)

    await expect(invokeRemove()).rejects.toThrow('EPERM')
    expect(
      vi
        .mocked(log.error)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/model: remove gemma-4-e2b failed: EPERM/)
  })

  it('still rebuilds the backend when the deletion fails', async () => {
    // `releaseModelFiles` has already swapped in an unavailable backend that
    // reports "Updating models...". Only a rebuild replaces it, so skipping
    // the rebuild on a failed delete stranded the engine on that status for
    // good, with the model still on disk.
    const order: string[] = []
    const modelManager = fakeModelManager(async () => {
      order.push('remove')
      throw new Error('EBUSY: resource busy or locked, unlink model.litertlm')
    })
    const backend = {
      releaseModelFiles: async (): Promise<void> => {
        order.push('release')
      },
      rebuild: async (): Promise<void> => {
        order.push('rebuild')
      }
    }

    registerModelManagerIpc(modelManager, () => null, backend)

    await expect(invokeRemove()).rejects.toThrow('EBUSY')
    expect(order).toEqual(['release', 'remove', 'rebuild'])
  })
})
