import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { UpdateStatus } from '../shared/updater'

// Plain emitter standing in for electron-updater's singleton; the controller
// only ever listens to it and calls the two methods below.
vi.mock('electron-updater', async () => {
  const { EventEmitter } = await import('events')
  return {
    autoUpdater: Object.assign(new EventEmitter(), {
      checkForUpdates: vi.fn(),
      quitAndInstall: vi.fn()
    })
  }
})
vi.mock('./log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { autoUpdater as realAutoUpdater } from 'electron-updater'
import { UpdateController } from './updater'

const autoUpdater = realAutoUpdater as unknown as EventEmitter & {
  checkForUpdates: Mock
  quitAndInstall: Mock
}

const SIX_HOURS = 6 * 60 * 60 * 1000

describe('UpdateController setup', () => {
  it('declares a regular installer, so electron-updater stops warning about web installers', () => {
    new UpdateController({ platform: 'win32', isPackaged: true })
    expect((autoUpdater as unknown as { disableWebInstaller?: boolean }).disableWebInstaller).toBe(
      true
    )
  })
})

describe('UpdateController once an update is staged', () => {
  let controller: UpdateController
  let statuses: UpdateStatus[]

  beforeEach(() => {
    vi.useFakeTimers()
    autoUpdater.removeAllListeners()
    autoUpdater.checkForUpdates.mockReset().mockResolvedValue(null)
    autoUpdater.quitAndInstall.mockReset()
    controller = new UpdateController({ platform: 'win32', isPackaged: true })
    statuses = []
    controller.on('status', (status: UpdateStatus) => statuses.push(status))
    controller.start()
  })

  afterEach(() => {
    controller.dispose()
    vi.useRealTimers()
  })

  function stage(version: string): void {
    autoUpdater.emit('update-available', { version })
    autoUpdater.emit('update-downloaded', { version })
  }

  it('stops the periodic check', () => {
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
    stage('1.5.0')
    vi.advanceTimersByTime(SIX_HOURS * 3)
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('keeps checking every six hours while nothing is staged', () => {
    vi.advanceTimersByTime(SIX_HOURS * 2)
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3)
  })

  it('stays ready through a late checking / error / not-available / available', () => {
    // The offline case: a check that could not reach GitHub must not take the
    // Restart button away from an update that is already on disk.
    stage('1.5.0')
    statuses.length = 0

    autoUpdater.emit('checking-for-update')
    autoUpdater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
    autoUpdater.emit('update-not-available', { version: '1.4.7' })
    autoUpdater.emit('update-available', { version: '1.5.1' })
    autoUpdater.emit('download-progress', { percent: 12 })

    expect(statuses).toEqual([])
    expect(controller.getStatus()).toEqual({ state: 'ready', version: '1.5.0' })
    expect(controller.restartToInstall()).toBe(true)
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('still accepts a newer download replacing the staged one', () => {
    stage('1.5.0')
    autoUpdater.emit('update-downloaded', { version: '1.5.1' })
    expect(controller.getStatus()).toEqual({ state: 'ready', version: '1.5.1' })
  })
})
