import React from 'react'
import fs from 'fs'
import path from 'path'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventSubscription } from 'obs-websocket-js'
import { OBSProvider, useOBS } from '../contexts/OBSContext'
import { OBSSettings } from '../components/OBSSettings'
import { ThemeProvider } from '../contexts/ThemeContext'

const obs = vi.hoisted(() => ({
  handlers: {} as Record<string, (data?: unknown) => void>,
  reidentify: [] as number[],
}))

vi.mock('obs-websocket-js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  default: class {
    on(event: string, handler: (data?: unknown) => void) { obs.handlers[event] = handler }
    async connect() {}
    async disconnect() {}
    async reidentify({ eventSubscriptions }: { eventSubscriptions: number }) { obs.reidentify.push(eventSubscriptions) }
    async call(request: string) {
      return request === 'GetInputList' ? { inputs: [] } : {}
    }
  },
}))

const source = (file: string) => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8')

function Connect() {
  const { connect } = useOBS()
  return <button onClick={() => connect({ address: 'localhost', port: '4455', password: '' })}>go</button>
}

function api(overrides: Record<string, unknown> = {}) {
  const electronAPI = {
    storeGet: vi.fn().mockResolvedValue(null),
    storeSet: vi.fn(),
    obsCrashesList: vi.fn().mockResolvedValue([]),
    obsCrashesOpen: vi.fn(),
    streamWarningsReport: vi.fn(),
    streamWarningsGetSettings: vi.fn().mockResolvedValue({ enabled: true }),
    streamWarningsSetEnabled: vi.fn(),
    ...overrides,
  }
  ;(window as any).electronAPI = electronAPI
  return electronAPI
}

beforeEach(() => {
  localStorage.clear()
  obs.reidentify.length = 0
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  delete (window as any).electronAPI
  vi.restoreAllMocks()
})

test('volume meters are subscribed from stream start to stream stop, through a reconnect', async () => {
  api()
  render(<OBSProvider><Connect /></OBSProvider>)
  await act(async () => { fireEvent.click(screen.getByText('go')) })
  await act(async () => { await obs.handlers.Identified() })
  expect(obs.reidentify).toEqual([])
  expect(obs.handlers.InputVolumeMeters).toBeTypeOf('function')

  await act(async () => { obs.handlers.StreamStateChanged({ outputActive: true }) })
  await act(async () => {
    obs.handlers.StreamStateChanged({ outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_RECONNECTING' })
  })
  expect(obs.reidentify).toEqual([EventSubscription.All | EventSubscription.InputVolumeMeters])

  await act(async () => { obs.handlers.StreamStateChanged({ outputActive: false }) })
  expect(obs.reidentify).toEqual([EventSubscription.All | EventSubscription.InputVolumeMeters, EventSubscription.All])
})

describe('OBS settings', () => {
  const renderSettings = () => render(
    <ThemeProvider><OBSProvider><OBSSettings /></OBSProvider></ThemeProvider>,
  )

  test('warnings are on by default and can be turned off', async () => {
    const electronAPI = api()
    renderSettings()
    const box = await screen.findByRole('checkbox', { name: 'Warn me about stream problems' })
    expect(box).toBeChecked()
    fireEvent.click(box)
    expect(electronAPI.streamWarningsSetEnabled).toHaveBeenCalledWith(false)
    expect(screen.queryByText('Recent crashes')).not.toBeInTheDocument()
  })

  test('lists recent crashes with their explanation and opens the file', async () => {
    const electronAPI = api({
      obsCrashesList: vi.fn().mockResolvedValue([{
        at: new Date(2026, 11, 23, 22, 8).getTime(),
        crashFile: 'Crash 2026-12-23 22-08-22.txt',
        title: 'It looks like an audio capture source (mic, desktop or app audio) caused it.',
        advice: 'Look for an audio device that disconnects.',
        repeat: 'This is the same crash as on 16 Nov.',
      }]),
    })
    renderSettings()
    await waitFor(() => expect(screen.getByText('Recent crashes')).toBeInTheDocument())
    expect(screen.getByText(/audio capture source/)).toBeInTheDocument()
    expect(screen.getByText('This is the same crash as on 16 Nov.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open crash file' }))
    expect(electronAPI.obsCrashesOpen).toHaveBeenCalledWith('Crash 2026-12-23 22-08-22.txt')
  })
})

test('main/index.js runs the health monitor and serves every new preload channel', () => {
  const index = source('main/index.js')
  expect(index).toContain('new SystemHealthMonitor(')
  expect(index).toContain('systemHealth.start()')
  expect(index).toContain('systemHealth.stop()')
  expect(index).toContain('watchedObsPid: () => obsWatchdog.runningPid()')
  expect(index).toContain('`OBS crashed. Reopening and going live again in ${seconds} s. ${explanation}`')

  const channels = [...source('main/preload.js').matchAll(/'((?:obs-crashes|stream-warnings):[a-z-]+)'/g)]
    .map((m) => m[1])
  expect(channels).toHaveLength(5)
  for (const channel of channels) {
    expect(index).toMatch(new RegExp(`ipcMain\\.(on|handle)\\('${channel}'`))
  }
})
