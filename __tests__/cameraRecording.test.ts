import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  CameraRecording, CameraFilterState, CameraRecordingStatus, CameraReport, FILTER_KIND, FILTER_NAME, INITIAL_FILTER_STATE,
  filterSettings, statusLine,
} from '../utils/cameraRecording'

const WEBCAM = { name: 'Webcam', uuid: 'u1' }
const CHANGES = ['CreateSourceFilter', 'RemoveSourceFilter', 'SetSourceFilterSettings', 'SetSourceFilterEnabled']

/** The parts of obs-websocket the camera filter needs. */
class FakeObs {
  inputs = [{ inputName: 'Webcam', inputUuid: 'u1' }]
  kinds = ['color_filter_v2', FILTER_KIND]
  filters: Record<string, any[]> = { Webcam: [{ filterName: 'Green', filterKind: 'chroma_key_filter_v2', filterEnabled: true }] }
  streaming = false
  recording = false
  profile: Record<string, string | null> = { Mode: 'Advanced', TrackIndex: '2' }
  requests: string[] = []
  before: Record<string, () => void> = {}

  call = async (request: string, data: any = {}): Promise<any> => {
    this.requests.push(request)
    this.before[request]?.()
    const filters = this.filters[data.sourceName] ?? []
    const filter = filters.find((f) => f.filterName === data.filterName)
    switch (request) {
      case 'GetStreamStatus': return { outputActive: this.streaming, outputReconnecting: false }
      case 'GetRecordStatus': return { outputActive: this.recording, outputPaused: false }
      case 'GetInputList': return { inputs: data.inputKind === 'dshow_input' ? this.inputs : [] }
      case 'GetSourceFilterKindList': return { sourceFilterKinds: this.kinds }
      case 'GetSourceFilterList': return { filters: structuredClone(filters) }
      case 'GetProfileParameter':
        return { parameterValue: this.profile[data.parameterName] ?? null, defaultParameterValue: null }
      case 'CreateSourceFilter':
        this.filters[data.sourceName] = [...filters, {
          filterName: data.filterName, filterKind: data.filterKind, filterSettings: data.filterSettings, filterEnabled: true,
        }]
        return
      case 'RemoveSourceFilter':
        this.filters[data.sourceName] = filters.filter((f) => f !== filter)
        return
      case 'SetSourceFilterSettings':
        filter.filterSettings = data.overlay ? { ...filter.filterSettings, ...data.filterSettings } : data.filterSettings
        return
      case 'SetSourceFilterEnabled':
        filter.filterEnabled = data.filterEnabled
        return
      default: throw new Error(`unexpected ${request}`)
    }
  }

  changes() { return this.requests.filter((r) => CHANGES.includes(r)) }
  names(camera = 'Webcam') { return (this.filters[camera] ?? []).map((f) => f.filterName) }
  ours(camera = 'Webcam') { return this.filters[camera].find((f) => f.filterName === FILTER_NAME) }
}

let obs: FakeObs
let status: CameraRecordingStatus
let encoder: { listed: boolean; encoder: string | null }
let local: boolean
let reported: string[]
let told: CameraReport
let state: CameraFilterState
let camera: CameraRecording

const event = (phase: string) => ({
  outputActive: phase === 'STARTED', outputState: `OBS_WEBSOCKET_OUTPUT_${phase}`,
})

beforeEach(() => {
  vi.useFakeTimers()
  obs = new FakeObs()
  status = {
    enabled: true, camera: null, installed: [], folder: 'C:/Videos/Prelive Camera', filenameFormat: 'cam_%hh',
    usedBytes: 0, uploading: null, problem: null, lowDisk: false, recording: null, canDelete: false,
  }
  encoder = { listed: true, encoder: 'obs_nvenc_h264_tex' }
  local = true
  reported = []
  state = INITIAL_FILTER_STATE
  camera = new CameraRecording({
    obs,
    api: () => ({
      cameraRecordingGetStatus: async () => status,
      cameraRecordingSetSettings: async (patch) => (status = { ...status, ...patch }),
      cameraRecordingFindEncoder: async () => encoder,
      cameraRecordingReportObs: (activity, report) => {
        reported.push(activity)
        told = report
      },
    }),
    isLocal: () => local,
    onChange: (next) => { state = next },
  })
})
afterEach(() => {
  camera.stop()
  vi.useRealTimers()
})

describe('turning it on', () => {
  test('adds one filter with the full settings and remembers it', async () => {
    await camera.identified()
    expect(obs.changes()).toEqual(['CreateSourceFilter'])
    expect(obs.ours()).toMatchObject({ filterKind: FILTER_KIND })
    expect(obs.ours().filterSettings).toEqual({
      record_mode: 2, path: 'C:/Videos/Prelive Camera', filename_formatting: 'cam_%hh', rec_format: 'mkv',
      split_file: true, max_time_sec: 60, max_size_mb: 120, record_max_seconds: 0, remove_after_record: false,
      custom_ffmpeg_output: false, stream_mode: 0, replay_buffer: false, scale: false, frame_rate_divisor: 0,
      different_audio: true, audio_track: 2, audio_source: '', encoder: 'obs_nvenc_h264_tex',
      rate_control: 'CBR', bitrate: 10000, keyint_sec: 2,
    })
    expect(status.installed).toEqual([WEBCAM])
    expect(status.camera).toEqual(WEBCAM)
    expect(statusLine(status, state).text).toBe('Ready')
  })

  test.each([
    [{ Mode: 'Simple', TrackIndex: '4' }, 1],
    [{ Mode: null, TrackIndex: null }, 1],
    [{ Mode: 'Advanced', TrackIndex: null }, 1],
    [{ Mode: 'Advanced', TrackIndex: '6' }, 6],
  ])('records the track the stream uses: %j', async (profile, track) => {
    obs.profile = profile
    await camera.identified()
    expect(obs.ours().filterSettings.audio_track).toBe(track)
  })

  test('a second look changes nothing', async () => {
    await camera.identified()
    await camera.sync()
    expect(obs.changes()).toHaveLength(1)
  })

  test('repairs a filter with other settings, or one that is switched off', async () => {
    await camera.identified()
    obs.ours().filterSettings = { record_mode: 1, scale: true, server: 'rtmp://x' }
    obs.ours().filterEnabled = false
    await camera.sync()
    expect(obs.changes().slice(1)).toEqual(['SetSourceFilterSettings', 'SetSourceFilterEnabled'])
    expect(obs.ours().filterSettings).toEqual(filterSettings(status, 'obs_nvenc_h264_tex', 2))
    expect(obs.ours().filterEnabled).toBe(true)
  })

  test('asks which camera when there are two, then moves with the choice', async () => {
    obs.inputs.push({ inputName: 'Capture card', inputUuid: 'u2' })
    await camera.identified()
    expect(obs.changes()).toEqual([])
    expect(state.problem).toBe('pick-camera')

    status.camera = WEBCAM
    await camera.sync()
    status.camera = { name: 'Capture card', uuid: 'u2' }
    await camera.sync()
    expect(obs.names()).toEqual(['Green'])
    expect(obs.names('Capture card')).toEqual([FILTER_NAME])
    expect(status.installed).toEqual([{ name: 'Capture card', uuid: 'u2' }])
  })

  test.each([
    ['no-plugin', () => { obs.kinds = ['color_filter_v2'] }, 'Install the Source Record plugin'],
    ['no-camera', () => { obs.inputs = [] }, 'Add your camera'],
    ['no-encoder', () => { encoder = { listed: true, encoder: null } }, 'no hardware video encoder'],
    ['encoder-list', () => { encoder = { listed: false, encoder: null } }, 'Restart OBS'],
    ['remote', () => { local = false }, 'OBS on this PC'],
    ['name-taken', () => {
      obs.filters.Webcam.push({ filterName: FILTER_NAME, filterKind: 'color_filter_v2', filterEnabled: true })
    }, 'another filter'],
  ])('%s: says what to fix and changes nothing', async (problem, prepare, text) => {
    prepare()
    await camera.identified()
    expect(obs.changes()).toEqual([])
    expect(state.problem).toBe(problem)
    expect(statusLine(status, state)).toMatchObject({ tone: 'fix', text: expect.stringContaining(text) })
  })
})

describe('turning it off', () => {
  test('removes only the filter Deck created', async () => {
    await camera.identified()
    status.enabled = false
    await camera.sync()
    expect(obs.names()).toEqual(['Green'])
    expect(status.installed).toEqual([])
    expect(statusLine(status, state).text).toBe('Off')
  })

  test('leaves a filter Deck did not create, and one of another kind', async () => {
    status.enabled = false
    obs.filters.Webcam.push({ filterName: FILTER_NAME, filterKind: FILTER_KIND, filterEnabled: true })
    await camera.identified()
    expect(obs.changes()).toEqual([])

    obs.ours().filterKind = 'color_filter_v2'
    status.installed = [WEBCAM]
    await camera.sync()
    expect(obs.changes()).toEqual([])
  })

  test('remembers a filter in another scene collection until that one is open', async () => {
    await camera.identified()
    const webcam = obs.inputs
    obs.inputs = []
    status.enabled = false
    await camera.sync()
    expect(status.installed).toEqual([WEBCAM])

    obs.inputs = webcam
    camera.sourcesChanged()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(obs.names()).toEqual(['Green'])
    expect(status.installed).toEqual([])
  })
})

describe('never while OBS is streaming or recording', () => {
  test.each(['streaming', 'recording'] as const)('waits while %s, then sets it up', async (output) => {
    obs[output] = true
    await camera.identified()
    expect(obs.changes()).toEqual([])
    expect(statusLine(status, state).text).toBe('Waiting for OBS to stop streaming or recording.')

    obs[output] = false
    if (output === 'streaming') camera.streamChanged(event('STOPPED'))
    else camera.recordChanged(event('STOPPED'))
    await vi.advanceTimersByTimeAsync(4_000)
    expect(obs.changes()).toEqual([])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(obs.changes()).toEqual(['CreateSourceFilter'])
  })

  test('turning it off during a stream waits too', async () => {
    await camera.identified()
    obs.streaming = true
    camera.streamChanged(event('STARTED'))
    status.recording = 'ok'
    expect(statusLine(status, state).text).toBe('Recording with the stream')
    status.enabled = false
    await camera.sync()
    expect(obs.names()).toContain(FILTER_NAME)
    expect(statusLine(status, state).text).toBe('Turns off when OBS stops streaming or recording.')

    obs.streaming = false
    camera.streamChanged(event('STOPPED'))
    await vi.advanceTimersByTimeAsync(6_000)
    expect(obs.names()).toEqual(['Green'])
  })

  test.each(['STARTING', 'RECONNECTING', 'STOPPING'])('%s counts as live though OBS says inactive', async (phase) => {
    camera.streamChanged(event(phase))
    obs.before.GetSourceFilterKindList = () => camera.streamChanged(event(phase))
    await camera.identified()
    expect(obs.changes()).toEqual([])
    expect(state.pending).toBe(true)
  })

  test('a stream that starts while OBS answers the last check blocks the change', async () => {
    let checks = 0
    obs.before.GetRecordStatus = () => {
      checks += 1
      if (checks === 2) camera.streamChanged(event('STARTING'))
    }
    await camera.identified()
    expect(checks).toBe(2)
    expect(obs.changes()).toEqual([])
    expect(state.pending).toBe(true)
  })

  test('a stream that starts between two changes blocks the second', async () => {
    await camera.identified()
    obs.ours().filterSettings = {}
    obs.ours().filterEnabled = false
    obs.before.SetSourceFilterSettings = () => { obs.streaming = true }
    await camera.sync()
    expect(obs.changes().slice(1)).toEqual(['SetSourceFilterSettings'])
  })

  test('a start that failed does not block for ever', async () => {
    await camera.identified()
    status.enabled = false
    camera.streamChanged(event('STARTING'))
    await camera.sync()
    expect(obs.names()).toContain(FILTER_NAME)
    await vi.advanceTimersByTimeAsync(95_000)
    expect(obs.names()).toEqual(['Green'])
  })
})

describe('what the uploader is told', () => {
  test('offline, unknown until OBS answers, then idle or live', async () => {
    expect(reported).toEqual(['offline'])
    await camera.identified()
    expect(reported.slice(0, 3)).toEqual(['offline', 'unknown', 'idle'])
    camera.streamChanged(event('STARTING'))
    expect(reported.at(-1)).toBe('live')
    camera.streamChanged(event('STOPPED'))
    expect(reported.at(-1)).toBe('idle')
    camera.recordChanged(event('STARTED'))
    expect(reported.at(-1)).toBe('live')
    camera.closed()
    expect(reported.at(-1)).toBe('offline')
  })

  test('an OBS on another PC counts as not connected', async () => {
    local = false
    await camera.identified()
    camera.streamChanged(event('STARTED'))
    expect(new Set(reported)).toEqual(new Set(['offline']))
  })
})

test('the status line follows the upload', () => {
  const ready = { ...INITIAL_FILTER_STATE, connected: true, installed: true }
  expect(statusLine({ ...status, uploading: { current: 2, total: 5 } }, ready).text).toBe('Uploading 2 of 5')
  expect(statusLine({ ...status, problem: 'scope' }, ready).text).toContain('camera:write')
  expect(statusLine({ ...status, lowDisk: true }, ready).text).toContain('disk')
  expect(statusLine(status, INITIAL_FILTER_STATE).text).toBe('Connect OBS.')
})

describe('whether a recording is expected', () => {
  test('from stream start to stop, but not while it connects or reconnects', async () => {
    await camera.identified()
    expect(told).toEqual({ streamOver: true, cameraExpected: false })
    for (const [phase, cameraExpected] of [
      ['STARTING', false], ['STARTED', true], ['RECONNECTING', false], ['RECONNECTED', true], ['STOPPING', false],
    ] as const) {
      camera.streamChanged({ ...event(phase), outputActive: phase === 'STARTED' || phase === 'RECONNECTED' })
      expect([phase, told]).toEqual([phase, { streamOver: false, cameraExpected }])
    }
    camera.streamChanged(event('STOPPED'))
    expect(told).toEqual({ streamOver: true, cameraExpected: false })
  })

  test('not for a local recording, which the filter ignores', async () => {
    await camera.identified()
    camera.recordChanged(event('STARTED'))
    expect(reported.at(-1)).toBe('live')
    expect(told.cameraExpected).toBe(false)
  })

  test('not for a filter that still waits to be added or removed', async () => {
    obs.streaming = true
    await camera.identified()
    expect(told.cameraExpected).toBe(false)
    camera.streamChanged(event('STOPPED'))
    obs.streaming = false
    await vi.advanceTimersByTimeAsync(6_000)
    obs.streaming = true
    camera.streamChanged(event('STARTED'))
    expect(told.cameraExpected).toBe(true)
    status.enabled = false
    await camera.sync()
    expect(told.cameraExpected).toBe(false)
  })

  test('stays expected through a look at OBS during the stream', async () => {
    await camera.identified()
    obs.streaming = true
    camera.streamChanged(event('STARTED'))
    const before = reported.length
    camera.sourcesChanged()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(obs.requests.filter((r) => r === 'GetInputList')).toHaveLength(2)
    expect(reported).toHaveLength(before)
    expect(told.cameraExpected).toBe(true)
  })

  test('a lost OBS connection does not end the stream', async () => {
    await camera.identified()
    camera.streamChanged(event('STARTED'))
    camera.closed()
    expect(told).toEqual({ streamOver: false, cameraExpected: false })
  })

  test('only files that arrive count as recording', () => {
    const live = { ...INITIAL_FILTER_STATE, connected: true, installed: true, streaming: true }
    expect(statusLine({ ...status, recording: 'ok' }, live).text).toBe('Recording with the stream')
    expect(statusLine({ ...status, recording: 'waiting' }, live)).toEqual({
      text: 'Checking that your camera is being recorded', tone: 'busy',
    })
    expect(statusLine({ ...status, recording: 'missing' }, live)).toEqual({
      text: 'Your camera is not being recorded. Your stream is fine.', tone: 'fix',
    })
  })
})
