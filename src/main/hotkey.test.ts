import { beforeEach, describe, expect, it, vi } from 'vitest'

const { register, unregister, isRegistered } = vi.hoisted(() => ({
  register: vi.fn(),
  unregister: vi.fn(),
  isRegistered: vi.fn()
}))

vi.mock('electron', () => ({ globalShortcut: { register, unregister, isRegistered } }))
vi.mock('./log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { log } from './log'

/** Fresh module per test: the registered accelerator is module state. */
async function loadApply(): Promise<typeof import('./hotkey').applyGlobalShortcut> {
  vi.resetModules()
  return (await import('./hotkey')).applyGlobalShortcut
}

describe('applyGlobalShortcut', () => {
  const onTrigger = (): void => {}

  beforeEach(() => {
    register.mockReset().mockReturnValue(true)
    unregister.mockReset()
    isRegistered.mockReset().mockReturnValue(false)
    vi.mocked(log.error).mockClear()
  })

  it('registers the first accelerator with nothing to release', async () => {
    const apply = await loadApply()
    expect(apply('Ctrl+Shift+Space', onTrigger)).toBe(true)
    expect(register).toHaveBeenCalledWith('Ctrl+Shift+Space', onTrigger)
    expect(unregister).not.toHaveBeenCalled()
  })

  it('releases the old accelerator only after the new one registered', async () => {
    const apply = await loadApply()
    apply('Ctrl+Shift+Space', onTrigger)
    expect(apply('Ctrl+Alt+D', onTrigger)).toBe(true)
    expect(unregister).toHaveBeenCalledExactlyOnceWith('Ctrl+Shift+Space')
    expect(register.mock.invocationCallOrder[1]).toBeLessThan(
      unregister.mock.invocationCallOrder[0]
    )
  })

  it('keeps the working binding when the new one is taken by another app', async () => {
    const apply = await loadApply()
    apply('Ctrl+Shift+Space', onTrigger)
    register.mockReturnValue(false)

    expect(apply('Ctrl+Alt+D', onTrigger)).toBe(false)
    expect(unregister).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to register "Ctrl+Alt+D"')
    )

    // The old binding is still the one on record: a later change releases it.
    register.mockReturnValue(true)
    apply('Ctrl+Alt+E', onTrigger)
    expect(unregister).toHaveBeenCalledExactlyOnceWith('Ctrl+Shift+Space')
  })

  it('keeps the working binding when registering throws on an invalid accelerator', async () => {
    const apply = await loadApply()
    apply('Ctrl+Shift+Space', onTrigger)
    register.mockImplementation(() => {
      throw new Error('bad accelerator')
    })

    expect(apply('Nonsense+', onTrigger)).toBe(false)
    expect(unregister).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('error registering "Nonsense+"'))
  })

  it('treats re-applying the current accelerator as a no-op success', async () => {
    const apply = await loadApply()
    apply('Ctrl+Shift+Space', onTrigger)
    register.mockClear()

    expect(apply('Ctrl+Shift+Space', onTrigger)).toBe(true)
    expect(register).not.toHaveBeenCalled()
    expect(unregister).not.toHaveBeenCalled()
  })

  it('does not record a failed first registration as bound', async () => {
    const apply = await loadApply()
    register.mockReturnValue(false)
    expect(apply('Ctrl+Shift+Space', onTrigger)).toBe(false)

    // A retry of the same accelerator must really try again, not no-op.
    register.mockReturnValue(true)
    expect(apply('Ctrl+Shift+Space', onTrigger)).toBe(true)
    expect(register).toHaveBeenCalledTimes(2)
  })

  it('treats an equivalent spelling of the live accelerator as already bound', async () => {
    const apply = await loadApply()
    apply('Ctrl+Shift+Space', onTrigger)
    // Electron will not register an accelerator this app already holds, however it is spelled.
    register.mockReturnValue(false)
    isRegistered.mockReturnValue(true)

    expect(apply('Control+Shift+Space', onTrigger)).toBe(true)
    expect(isRegistered).toHaveBeenCalledWith('Control+Shift+Space')
    expect(log.error).not.toHaveBeenCalled()
    // The live binding is not released out from under itself...
    expect(unregister).not.toHaveBeenCalled()

    // ...and the new spelling is the one on record, so it no-ops now...
    register.mockClear()
    expect(apply('Control+Shift+Space', onTrigger)).toBe(true)
    expect(register).not.toHaveBeenCalled()

    // ...and is what a later change releases.
    register.mockReturnValue(true)
    apply('Ctrl+Alt+D', onTrigger)
    expect(unregister).toHaveBeenCalledExactlyOnceWith('Control+Shift+Space')
  })

  it('still reports an accelerator as taken when this app does not hold it', async () => {
    const apply = await loadApply()
    apply('Ctrl+Shift+Space', onTrigger)
    register.mockReturnValue(false)
    isRegistered.mockReturnValue(false)

    expect(apply('Ctrl+Alt+D', onTrigger)).toBe(false)
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to register "Ctrl+Alt+D"')
    )
  })
})
