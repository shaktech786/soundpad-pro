import React from 'react'
import fs from 'fs'
import path from 'path'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { OBSProvider, useOBS } from '../contexts/OBSContext'
import { CameraRecordingSettings } from '../components/CameraRecordingSettings'
import { ThemeProvider } from '../contexts/ThemeContext'
import { FILTER_KIND } from '../utils/cameraRecording'

const obs = vi.hoisted(() => ({
  handlers: {} as Record<string, (data?: unknown) => unknown>,
  requests: [] as string[],
  kinds: [] as string[],
  inputs: [] as object[],
}))

vi.mock('obs-websocket-js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  default: class {
    on(event: string, handler: (data?: unknown) => unknown) { obs.handlers[event] = handler }
    async connect() {}
    async disconnect() {}
    async call(request: string) {
      obs.requests.push(request)
      if (request === 'GetInputList') return { inputs: obs.inputs }
      if (request === 'GetSourceFilterKindList') return { sourceFilterKinds: obs.kinds }
      return {}
    }
  },
}))

const source = (file: string) => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8')

function Connect({ address }: { address: string }) {
  const { connect } = useOBS()
  return <button onClick={() => connect({ address, port: '4455', password: '' })}>go</button>
}

let status: any
let api: any

async function open(address = 'localhost') {
  render(
    <ThemeProvider><OBSProvider><Connect address={address} /><CameraRecordingSettings /></OBSProvider></ThemeProvider>,
  )
  await act(async () => { fireEvent.click(screen.getByText('go')) })
  await act(async () => { await obs.handlers.Identified() })
}

beforeEach(() => {
  localStorage.clear()
  obs.requests.length = 0
  obs.kinds = [FILTER_KIND]
  obs.inputs = [{ inputName: 'Webcam', inputUuid: 'u1' }]
  status = {
    enabled: false, camera: null, installed: [], folder: 'C:/v', filenameFormat: 'f', usedBytes: 1.5 * 1024 ** 3,
    uploading: null, problem: null, lowDisk: false, recording: null, canDelete: true,
  }
  api = {
    storeGet: vi.fn().mockResolvedValue(null),
    storeSet: vi.fn(),
    cameraRecordingGetStatus: vi.fn(async () => status),
    cameraRecordingSetSettings: vi.fn(async (patch) => (status = { ...status, ...patch })),
    cameraRecordingFindEncoder: vi.fn(async () => ({ listed: true, encoder: 'obs_nvenc_h264_tex' })),
    cameraRecordingOpenPluginPage: vi.fn(),
    cameraRecordingDeleteAll: vi.fn(async () => ({ refused: false, kept: 0 })),
    cameraRecordingReportObs: vi.fn(),
    onCameraRecordingStatusChanged: vi.fn(() => () => {}),
  }
  ;(window as any).electronAPI = api
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  delete (window as any).electronAPI
  vi.restoreAllMocks()
})

const toggle = () => screen.getByRole('checkbox', { name: 'Record my camera for clips' })

describe('the camera recording settings', () => {
  test('start off, show the only camera and the space used, and change nothing in OBS', async () => {
    await open()
    expect(toggle()).not.toBeChecked()
    expect(screen.getByRole('status')).toHaveTextContent('Off')
    expect(screen.getByLabelText('Camera')).toHaveValue('Webcam')
    expect(screen.getByText(/1\.5 GB used/)).toBeInTheDocument()
    expect(obs.requests).not.toContain('CreateSourceFilter')
  })

  test('turning it on adds the filter', async () => {
    await open()
    await act(async () => { fireEvent.click(toggle()) })
    expect(api.cameraRecordingSetSettings).toHaveBeenCalledWith({ enabled: true })
    expect(obs.requests).toContain('CreateSourceFilter')
    expect(screen.getByRole('status')).toHaveTextContent('Ready')
  })

  test('a missing plugin gets a button to its page', async () => {
    obs.kinds = []
    await open()
    await act(async () => { fireEvent.click(toggle()) })
    expect(obs.requests).not.toContain('CreateSourceFilter')
    fireEvent.click(screen.getByRole('button', { name: 'Get the plugin' }))
    expect(api.cameraRecordingOpenPluginPage).toHaveBeenCalled()
  })

  test('the main process hears about every stream, but not one on another PC', async () => {
    await open()
    act(() => { obs.handlers.StreamStateChanged({ outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING' }) })
    expect(api.cameraRecordingReportObs).toHaveBeenLastCalledWith('live', expect.anything())
    act(() => { obs.handlers.ConnectionClosed() })
    expect(api.cameraRecordingReportObs).toHaveBeenLastCalledWith('offline', expect.anything())
  })

  test('an OBS on another PC is left alone', async () => {
    status.enabled = true
    await open('192.168.1.50')
    expect(screen.getByRole('status')).toHaveTextContent('This only works with OBS on this PC.')
    expect(obs.requests).not.toContain('CreateSourceFilter')
    act(() => { obs.handlers.StreamStateChanged({ outputActive: true }) })
    expect(api.cameraRecordingReportObs).not.toHaveBeenCalledWith('live', expect.anything())
  })
})

describe('the delete button', () => {
  const button = () => screen.getByRole('button', { name: 'Delete camera recordings' })

  test('asks first, also with the switch off', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await open()
    await act(async () => { fireEvent.click(button()) })
    expect(confirm).toHaveBeenCalledWith('Delete all camera recordings?')
    expect(api.cameraRecordingDeleteAll).not.toHaveBeenCalled()

    confirm.mockReturnValue(true)
    await act(async () => { fireEvent.click(button()) })
    expect(api.cameraRecordingDeleteAll).toHaveBeenCalledTimes(1)
  })

  test.each([
    [{ refused: false, kept: 1 }, 'Kept 1 file that is still needed.'],
    [{ refused: false, kept: 3 }, 'Kept 3 files that are still needed.'],
    [{ refused: true, kept: 3 }, 'Not deleted. OBS or an upload is using them.'],
  ])('says what was kept: %j', async (result, text) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.cameraRecordingDeleteAll.mockResolvedValue(result)
    await open()
    await act(async () => { fireEvent.click(button()) })
    expect(screen.getByText(text)).toBeInTheDocument()
  })

  test('is disabled when nothing may be deleted', async () => {
    status.canDelete = false
    await open()
    expect(button()).toBeDisabled()
  })
})

test('main/index.js runs the uploader, serves the preload channels and links the plugin page', () => {
  const index = source('main/index.js')
  expect(index).toContain('cameraUploads.start()')
  expect(index).toContain('cameraUploads.stop()')
  expect(index).toContain('cameraUploads.keyChanged()')
  expect(index).toContain("'https://obsproject.com/forum/resources/source-record.1285/'")
  const channels = [...source('main/preload.js').matchAll(/(?:invoke|send)\('(camera-recording:[a-z-]+)'/g)].map((m) => m[1])
  expect(channels).toHaveLength(6)
  for (const channel of channels) expect(index).toMatch(new RegExp(`ipcMain\\.(on|handle)\\('${channel}'`))
})
