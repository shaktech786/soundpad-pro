import { describe, test, expect, vi, beforeEach } from 'vitest'
import fs from 'fs'
import path from 'path'

// Pure module: electron is injected. Real Electron runs in CI, see
// scripts/ci/tray-smoke.js and scripts/ci/packaged-close-to-tray.ps1.
const { TrayController, KEEP_RUNNING_KEY } = require('../main/tray')

type Handler = (...args: any[]) => void
type Item = { label?: string; checked?: boolean; click?: Handler }

function emitter() {
  const handlers: Record<string, Handler[]> = {}
  return {
    on: (event: string, handler: Handler) => { (handlers[event] ??= []).push(handler) },
    emit: (event: string, ...args: any[]) => handlers[event]?.forEach((h) => h(...args)),
  }
}

function setup({ settings = {}, trayFails = false, visible = false }: { settings?: Record<string, unknown>; trayFails?: boolean; visible?: boolean } = {}) {
  const app = { ...emitter(), quit: vi.fn(() => app.emit('before-quit')) }
  const icon = { ...emitter(), setToolTip: vi.fn(), setContextMenu: vi.fn() }
  const store = { get: (k: string, d: unknown) => (k in settings ? settings[k] : d), set: vi.fn((k: string, v: unknown) => { settings[k] = v }) }
  const deps = { openWindow: vi.fn(), installUpdate: vi.fn(), notify: vi.fn(), isWindowVisible: () => visible }
  const tray = new TrayController({
    app, store, iconPath: 'tray.ico', ...deps,
    Tray: function () { if (trayFails) throw new Error('no shell'); return icon },
    Menu: { buildFromTemplate: (items: Item[]) => items },
  })
  tray.start()
  const win = { ...emitter(), hide: vi.fn() }
  tray.attach(win)
  /** Closes the window; true when it was hidden instead. */
  const close = () => {
    const event = { preventDefault: vi.fn() }
    win.hide.mockClear()
    win.emit('close', event)
    expect(win.hide.mock.calls.length).toBe(event.preventDefault.mock.calls.length)
    return event.preventDefault.mock.calls.length === 1
  }
  const item = (label: string) => (icon.setContextMenu.mock.lastCall![0] as Item[]).find((i) => i.label?.startsWith(label))
  return { app, icon, store, tray, win, close, item, settings, ...deps }
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('closing the window', () => {
  test('hides it, and says so the first time only', () => {
    const t = setup()
    expect(t.close()).toBe(true)
    expect(t.close()).toBe(true)
    expect(t.notify).toHaveBeenCalledTimes(1)
  })

  test('really closes after Quit, an update install or Windows shutting down', () => {
    const quit = setup()
    quit.item('Quit')!.click!()
    expect(quit.app.quit).toHaveBeenCalled()
    expect(quit.close()).toBe(false)

    const update = setup()
    update.app.emit('before-quit')
    expect(update.close()).toBe(false)

    const shutdown = setup()
    shutdown.win.emit('session-end')
    expect(shutdown.close()).toBe(false)
  })

  test('really closes when there is no tray icon to come back from', () => {
    expect(setup({ trayFails: true }).close()).toBe(false)
  })

  test('really closes when the person turned it off, and the choice is saved', () => {
    const t = setup()
    expect(t.item('Keep running')!.checked).toBe(true)
    t.item('Keep running')!.click!({ checked: false })
    expect(t.settings[KEEP_RUNNING_KEY]).toBe(false)
    expect(t.close()).toBe(false)
    expect(setup({ settings: t.settings }).item('Keep running')!.checked).toBe(false)
  })
})

describe('the tray icon', () => {
  test('opens the window on click and from its menu', () => {
    const t = setup()
    t.icon.emit('click')
    t.item('Open')!.click!()
    expect(t.openWindow).toHaveBeenCalledTimes(2)
  })

  test('offers a downloaded update, and announces it once, only while hidden', () => {
    const hidden = setup()
    expect(hidden.item('Restart to update')).toBeUndefined()
    hidden.tray.updateReady('2.36.0')
    hidden.tray.updateReady('2.36.0')
    expect(hidden.notify).toHaveBeenCalledTimes(1)
    hidden.item('Restart to update to 2.36.0')!.click!()
    expect(hidden.installUpdate).toHaveBeenCalled()

    const open = setup({ visible: true })
    open.tray.updateReady('2.36.0')
    expect(open.notify).not.toHaveBeenCalled()
    expect(open.item('Restart to update')).toBeDefined()
  })

  test('its icon file ships with the app', () => {
    expect(fs.existsSync(path.resolve(__dirname, '../main/tray.ico'))).toBe(true)
  })
})

describe('main/index.js', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../main/index.js'), 'utf8')

  test('starts the tray before the window, and attaches every window', () => {
    expect(source).toMatch(/tray\.start\(\);\s+createWindow\(\);/)
    expect(source.match(/mainWindow = new BrowserWindow/g)).toHaveLength(1)
    expect(source).toContain('tray.attach(mainWindow)')
  })
})
