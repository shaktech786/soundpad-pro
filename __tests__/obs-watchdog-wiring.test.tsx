import React from 'react'
import fs from 'fs'
import path from 'path'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { OBSProvider, useOBS } from '../contexts/OBSContext'
import { OBSSettings } from '../components/OBSSettings'
import { ThemeProvider } from '../contexts/ThemeContext'

const obs = vi.hoisted(() => ({ handlers: {} as Record<string, (data?: unknown) => void> }))

vi.mock('obs-websocket-js', () => ({
  default: class {
    on(event: string, handler: (data?: unknown) => void) { obs.handlers[event] = handler }
    async connect() {}
    async disconnect() {}
    async call(request: string) {
      return request === 'GetStreamStatus' ? { outputActive: true } : {}
    }
  },
}))

const source = (file: string) => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8')

function Connect({ address }: { address: string }) {
  const { connect } = useOBS()
  return <button onClick={() => connect({ address, port: '4455', password: '' })}>go</button>
}

async function connectTo(address: string) {
  render(<OBSProvider><Connect address={address} /></OBSProvider>)
  await act(async () => { fireEvent.click(screen.getByText('go')) })
  await act(async () => { await obs.handlers.Identified() })
}

function api(overrides: Record<string, unknown> = {}) {
  const electronAPI = {
    storeGet: vi.fn().mockResolvedValue(null),
    storeSet: vi.fn(),
    obsWatchdogReportStream: vi.fn(),
    obsWatchdogGetSettings: vi.fn().mockResolvedValue({ supported: true, enabled: true }),
    obsWatchdogSetEnabled: vi.fn(),
    ...overrides,
  }
  ;(window as any).electronAPI = electronAPI
  return electronAPI
}

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  delete (window as any).electronAPI
  vi.restoreAllMocks()
})

describe('the renderer tells the watchdog what OBS is doing', () => {
  test('on connect and on every stream change, counting a reconnect as still live', async () => {
    const electronAPI = api()
    await connectTo('localhost')
    expect(electronAPI.obsWatchdogReportStream).toHaveBeenLastCalledWith(true)

    act(() => obs.handlers.StreamStateChanged({ outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_RECONNECTING' }))
    expect(electronAPI.obsWatchdogReportStream).toHaveBeenLastCalledWith(true)

    act(() => obs.handlers.StreamStateChanged({ outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPING' }))
    expect(electronAPI.obsWatchdogReportStream).toHaveBeenLastCalledWith(false)
  })

  test('but not about an OBS on another PC', async () => {
    const electronAPI = api()
    await connectTo('192.168.1.50')
    act(() => obs.handlers.StreamStateChanged({ outputActive: true }))
    expect(electronAPI.obsWatchdogReportStream).not.toHaveBeenCalled()
  })
})

describe('the setting in OBS settings', () => {
  const renderSettings = () => render(
    <ThemeProvider><OBSProvider><OBSSettings /></OBSProvider></ThemeProvider>,
  )

  test('says the camera and microphone go live again, and can be turned off', async () => {
    const electronAPI = api()
    renderSettings()
    const box = await screen.findByRole('checkbox', { name: 'Reopen OBS and resume my stream after a crash' })
    expect(box).toBeChecked()
    expect(screen.getByText(/camera and microphone go live again/)).toBeInTheDocument()
    fireEvent.click(box)
    expect(electronAPI.obsWatchdogSetEnabled).toHaveBeenCalledWith(false)
  })

  test('is hidden where the watchdog does not run', async () => {
    const electronAPI = api({
      obsWatchdogGetSettings: vi.fn().mockResolvedValue({ supported: false, enabled: true }),
    })
    renderSettings()
    await waitFor(() => expect(electronAPI.obsWatchdogGetSettings).toHaveBeenCalled())
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })
})

test('main/index.js starts and stops the watchdog and serves the preload channels', () => {
  const index = source('main/index.js')
  expect(index).toContain("require('./obs-watchdog')")
  expect(index).toContain('new ObsWatchdog(')
  expect(index).toContain('obsWatchdog.start()')
  expect(index).toContain('obsWatchdog.stop()')

  const channels = [...source('main/preload.js').matchAll(/'(obs-watchdog:[a-z-]+)'/g)].map((m) => m[1])
  expect(channels).toHaveLength(3)
  for (const channel of channels) {
    expect(index).toMatch(new RegExp(`ipcMain\\.(on|handle)\\('${channel}'`))
  }
})
