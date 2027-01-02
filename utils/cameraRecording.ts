// Keeps one Source Record filter on the streamer's camera in OBS. OBS does the
// recording; this only adds, repairs and removes the filter, and never while OBS
// is streaming or recording.

export const FILTER_NAME = 'Prelive Camera'
export const FILTER_KIND = 'source_record_filter'
const CAMERA_KIND = 'dshow_input'

const RECORD_WHILE_STREAMING = 2
const BITRATE_KBPS = 10_000
const SPLIT_SECONDS = 60
// Prelive takes files up to 128 MB. OBS counts in units of 1024 * 1024 bytes.
const MAX_FILE_MB = 120

// Source Record finishes its last file just after OBS reports the stream stopped.
const SETTLE_MS = 5_000
const RETRY_MS = 30_000
// "Starting" with no stream after this long means the start failed.
const STARTING_MS = 60_000

export interface Camera {
  name: string
  uuid: string | null
}

export interface CameraSettings {
  enabled: boolean
  camera: Camera | null
  // Cameras that carry a filter Deck put there, possibly in another scene collection.
  installed: Camera[]
}

export interface CameraRecordingStatus extends CameraSettings {
  folder: string
  filenameFormat: string
  usedBytes: number
  uploading: { current: number; total: number } | null
  problem: 'key' | 'scope' | 'offline' | 'folder' | null
  lowDisk: boolean
  // Whether files arrive during a stream. Null when none are expected.
  recording: 'waiting' | 'ok' | 'missing' | null
  canDelete: boolean
}

export type ObsActivity = 'offline' | 'unknown' | 'idle' | 'live'

export interface CameraReport {
  // OBS has said that no stream is running.
  streamOver: boolean
  // The stream runs steadily and the filter is in place, so files must arrive.
  cameraExpected: boolean
}

export type FilterProblem =
  | 'remote'
  | 'no-plugin'
  | 'no-camera'
  | 'pick-camera'
  | 'encoder-list'
  | 'no-encoder'
  | 'name-taken'
  | 'failed'

export interface CameraFilterState {
  connected: boolean
  streaming: boolean
  cameras: Camera[]
  camera: Camera | null
  installed: boolean
  // A change is waiting for OBS to stop streaming or recording.
  pending: boolean
  problem: FilterProblem | null
}

export const INITIAL_FILTER_STATE: CameraFilterState = {
  connected: false,
  streaming: false,
  cameras: [],
  camera: null,
  installed: false,
  pending: false,
  problem: null,
}

export interface CameraRecordingApi {
  cameraRecordingGetStatus: () => Promise<CameraRecordingStatus>
  cameraRecordingSetSettings: (patch: Partial<CameraSettings>) => Promise<CameraRecordingStatus>
  cameraRecordingFindEncoder: () => Promise<{ listed: boolean; encoder: string | null }>
  cameraRecordingReportObs: (activity: ObsActivity, report: CameraReport) => void
}

interface OutputEvent {
  outputActive?: boolean
  outputState?: string
}

interface Options {
  obs: { call: (request: any, data?: any) => Promise<any> }
  api: () => Partial<CameraRecordingApi> | undefined
  isLocal: () => boolean
  onChange: (state: CameraFilterState) => void
  now?: () => number
}

type Output = { state: 'unknown' | 'idle' | 'live'; since: number }

class ObsBusyError extends Error {}

const STEADY_STATES = ['OBS_WEBSOCKET_OUTPUT_STARTED', 'OBS_WEBSOCKET_OUTPUT_RECONNECTED']

const sameCamera = (a: Camera, b: Camera) => (a.uuid && b.uuid ? a.uuid === b.uuid : a.name === b.name)

/** The saved camera under its uuid, else its name, else the only camera there is. */
export function pickCamera(saved: Camera | null, cameras: Camera[]): Camera | null {
  if (saved) {
    const match = cameras.find((c) => c.uuid && c.uuid === saved.uuid) ?? cameras.find((c) => c.name === saved.name)
    if (match) return match
  }
  return cameras.length === 1 ? cameras[0] : null
}

export function filterSettings(
  { folder, filenameFormat }: Pick<CameraRecordingStatus, 'folder' | 'filenameFormat'>,
  encoder: string,
  audioTrack: number,
) {
  return {
    record_mode: RECORD_WHILE_STREAMING,
    path: folder,
    filename_formatting: filenameFormat,
    rec_format: 'mkv',
    split_file: true,
    max_time_sec: SPLIT_SECONDS,
    max_size_mb: MAX_FILE_MB,
    record_max_seconds: 0,
    remove_after_record: false,
    custom_ffmpeg_output: false,
    stream_mode: 0,
    replay_buffer: false,
    scale: false,
    frame_rate_divisor: 0,
    different_audio: true,
    audio_track: audioTrack,
    audio_source: '',
    encoder,
    rate_control: 'CBR',
    bitrate: BITRATE_KBPS,
    keyint_sec: 2,
  }
}

export class CameraRecording {
  private readonly now: () => number
  private connected = false
  private stream: Output = { state: 'unknown', since: 0 }
  private record: Output = { state: 'unknown', since: 0 }
  // Streaming, and not still connecting, reconnecting or stopping.
  private steady = false
  private lastReport = ''
  private outputEvents = 0
  private state = INITIAL_FILTER_STATE
  private timer: ReturnType<typeof setTimeout> | null = null
  private running: Promise<void> | null = null
  private again = false

  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now
    // A reloaded page knows nothing yet, whatever the last one reported.
    this.report()
  }

  async identified() {
    this.connected = true
    this.stream = this.record = { state: 'unknown', since: 0 }
    this.report()
    await this.sync()
  }

  closed() {
    this.connected = false
    this.clearTimer()
    this.update({ ...INITIAL_FILTER_STATE })
  }

  stop() {
    this.connected = false
    this.clearTimer()
  }

  streamChanged(event: OutputEvent) {
    this.stream = this.fromEvent(event)
    this.steady = event.outputState ? STEADY_STATES.includes(event.outputState) : Boolean(event.outputActive)
    this.outputChanged()
  }

  recordChanged(event: OutputEvent) {
    this.record = this.fromEvent(event)
    this.outputChanged()
  }

  /** The cameras or the scene collection changed. OBS sends these in bursts. */
  sourcesChanged() {
    if (this.connected) this.schedule(1_000)
  }

  /** Brings the filter in OBS in line with the settings. */
  sync(): Promise<void> {
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = this.run().finally(() => {
      this.running = null
    })
    return this.running
  }

  private async run() {
    do {
      this.again = false
      this.clearTimer()
      await this.reconcile()
    } while (this.again)
  }

  private async reconcile() {
    const api = this.options.api()
    if (!this.connected || !api?.cameraRecordingGetStatus) return
    const status = await api.cameraRecordingGetStatus()
    if (!this.options.isLocal()) {
      this.update({ connected: true, problem: status.enabled ? 'remote' : null })
      return
    }
    try {
      await this.readOutputs()
      await this.apply(status)
    } catch (err) {
      if (!this.connected) return
      if (err instanceof ObsBusyError) this.update({ pending: true, problem: null })
      else this.update({ pending: false, problem: status.enabled || status.installed.length > 0 ? 'failed' : null })
      this.schedule(this.activity() === 'idle' ? SETTLE_MS : RETRY_MS)
    }
  }

  private async apply(status: CameraRecordingStatus) {
    const { inputs } = await this.options.obs.call('GetInputList', { inputKind: CAMERA_KIND })
    const cameras: Camera[] = (inputs ?? []).map((i: any) => ({ name: i.inputName, uuid: i.inputUuid ?? null }))
    const target = pickCamera(status.camera, cameras)
    this.update({ connected: true, cameras, camera: target })

    if (!status.enabled) {
      await this.removeExcept(null, status.installed, cameras)
      this.update({ installed: false, pending: false, problem: null })
      return
    }

    const blocked = (problem: FilterProblem) => this.update({ installed: false, pending: false, problem })
    const { sourceFilterKinds } = await this.options.obs.call('GetSourceFilterKindList')
    if (!(sourceFilterKinds ?? []).includes(FILTER_KIND)) return blocked('no-plugin')
    if (!target) return blocked(cameras.length === 0 ? 'no-camera' : 'pick-camera')
    const { listed, encoder } = await this.options.api()!.cameraRecordingFindEncoder!()
    if (!encoder) return blocked(listed ? 'no-encoder' : 'encoder-list')

    const installed = await this.removeExcept(target, status.installed, cameras)
    const wanted = filterSettings(status, encoder, await this.streamAudioTrack())
    const existing = await this.findFilter(target)
    if (existing && existing.filterKind !== FILTER_KIND) return blocked('name-taken')
    this.update({ installed: Boolean(existing) })

    const filter = { sourceName: target.name, filterName: FILTER_NAME }
    if (!existing) {
      await this.change('CreateSourceFilter', { ...filter, filterKind: FILTER_KIND, filterSettings: wanted })
    } else {
      const current = existing.filterSettings ?? {}
      if (Object.entries(wanted).some(([key, value]) => current[key] !== value)) {
        await this.change('SetSourceFilterSettings', { ...filter, filterSettings: wanted, overlay: false })
      }
      if (!existing.filterEnabled) {
        await this.change('SetSourceFilterEnabled', { ...filter, filterEnabled: true })
      }
    }
    if (!installed.some((c) => sameCamera(c, target))) await this.save({ installed: [...installed, target] })
    if (!status.camera || !sameCamera(status.camera, target)) await this.save({ camera: target })
    this.update({ installed: true, pending: false, problem: null })
  }

  /** Removes Deck's filter from every camera but `keep`. Returns those still carrying one. */
  private async removeExcept(keep: Camera | null, installed: Camera[], cameras: Camera[]): Promise<Camera[]> {
    let left = installed
    for (const entry of installed) {
      const camera = cameras.find((c) => sameCamera(c, entry))
      if (!camera || (keep && sameCamera(camera, keep))) continue
      const existing = await this.findFilter(camera)
      if (existing?.filterKind === FILTER_KIND) {
        await this.change('RemoveSourceFilter', { sourceName: camera.name, filterName: FILTER_NAME })
      }
      left = left.filter((c) => c !== entry)
      await this.save({ installed: left })
    }
    return left
  }

  private async findFilter(camera: Camera) {
    const { filters } = await this.options.obs.call('GetSourceFilterList', { sourceName: camera.name })
    return (filters ?? []).find((f: any) => f.filterName === FILTER_NAME)
  }

  /** The only way this class changes OBS. Nothing may be awaited between the check and the call. */
  private async change(request: string, data: object) {
    await this.readOutputs()
    if (!this.connected || !this.options.isLocal() || !this.isIdle()) throw new ObsBusyError()
    await this.options.obs.call(request, data)
  }

  private isIdle() {
    const settled = this.now() - SETTLE_MS
    return [this.stream, this.record].every((o) => o.state === 'idle' && o.since <= settled)
  }

  private async readOutputs() {
    const seen = this.outputEvents
    const [stream, record] = await Promise.all([
      this.options.obs.call('GetStreamStatus'),
      this.options.obs.call('GetRecordStatus'),
    ])
    // An event that arrived meanwhile is newer than these answers.
    if (seen !== this.outputEvents) return
    this.stream = this.fromStatus(this.stream, Boolean(stream.outputActive || stream.outputReconnecting))
    this.steady = Boolean(stream.outputActive && !stream.outputReconnecting)
    this.record = this.fromStatus(this.record, Boolean(record.outputActive || record.outputPaused))
    this.report()
  }

  private fromStatus(previous: Output, active: boolean): Output {
    if (active) return previous.state === 'live' ? previous : { state: 'live', since: this.now() }
    // OBS still answers "inactive" while a stream is connecting.
    if (previous.state === 'live' && this.now() - previous.since < STARTING_MS) return previous
    return previous.state === 'idle' ? previous : { state: 'idle', since: 0 }
  }

  private fromEvent({ outputActive, outputState }: OutputEvent): Output {
    const idle = outputState ? outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED' : !outputActive
    return { state: idle ? 'idle' : 'live', since: this.now() }
  }

  private outputChanged() {
    this.outputEvents += 1
    this.update({ streaming: this.stream.state === 'live' })
    if (this.activity() === 'idle') this.schedule(SETTLE_MS)
  }

  private activity(): ObsActivity {
    // The uploader only cares about the OBS on this PC.
    if (!this.connected || !this.options.isLocal()) return 'offline'
    const states = [this.stream.state, this.record.state]
    if (states.includes('live')) return 'live'
    return states.includes('unknown') ? 'unknown' : 'idle'
  }

  private report() {
    const { installed, pending, problem } = this.state
    const activity = this.activity()
    const report: CameraReport = {
      streamOver: this.stream.state === 'idle',
      cameraExpected: activity === 'live' && this.steady && installed && !pending && !problem,
    }
    const key = JSON.stringify([activity, report])
    if (key === this.lastReport) return
    this.lastReport = key
    this.options.api()?.cameraRecordingReportObs?.(activity, report)
  }

  private async save(patch: Partial<CameraSettings>) {
    await this.options.api()?.cameraRecordingSetSettings?.(patch)
  }

  /** The audio track the stream uses. Simple output mode always streams track 1. */
  private async streamAudioTrack(): Promise<number> {
    const read = async (parameterCategory: string, parameterName: string) => {
      const { parameterValue, defaultParameterValue } = await this.options.obs.call('GetProfileParameter', {
        parameterCategory,
        parameterName,
      })
      return String(parameterValue ?? defaultParameterValue ?? '')
    }
    if ((await read('Output', 'Mode')).toLowerCase() !== 'advanced') return 1
    const track = Number(await read('AdvOut', 'TrackIndex'))
    return Number.isInteger(track) && track >= 1 && track <= 6 ? track : 1
  }

  private update(patch: Partial<CameraFilterState>) {
    this.state = { ...this.state, streaming: this.stream.state === 'live', ...patch }
    this.options.onChange(this.state)
    this.report()
  }

  private schedule(delay: number) {
    this.clearTimer()
    this.timer = setTimeout(() => void this.sync(), delay)
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}

const FILTER_PROBLEMS: Record<FilterProblem, string> = {
  remote: 'This only works with OBS on this PC.',
  'no-plugin': 'Install the Source Record plugin, then restart OBS.',
  'no-camera': 'Add your camera to OBS first.',
  'pick-camera': 'Pick your camera.',
  'encoder-list': 'Deck could not read which encoders OBS has. Restart OBS.',
  'no-encoder': 'This PC has no hardware video encoder OBS can use, so Deck cannot record your camera.',
  'name-taken': `Your camera already has another filter named "${FILTER_NAME}". Rename it in OBS.`,
  failed: 'OBS did not accept the change. Deck will try again.',
}

const UPLOAD_PROBLEMS: Record<NonNullable<CameraRecordingStatus['problem']>, string> = {
  key: 'Connect Prelive in Settings.',
  scope: 'Prelive refused the camera files. Your key needs the camera:write scope, and your account needs stream recording.',
  offline: 'Could not reach Prelive. Deck will try again.',
  folder: 'Deck cannot use the Prelive Camera folder in your Videos.',
}

export interface StatusLine {
  text: string
  tone: 'off' | 'ok' | 'busy' | 'fix'
}

/** The one line the settings show. */
export function statusLine(status: CameraRecordingStatus, filter: CameraFilterState): StatusLine {
  const fix = (text: string): StatusLine => ({ text, tone: 'fix' })
  if (!status.enabled) {
    if (filter.pending) return { text: 'Turns off when OBS stops streaming or recording.', tone: 'busy' }
    if (filter.problem) return fix(FILTER_PROBLEMS[filter.problem])
    if (!filter.connected && status.installed.length > 0) return fix('Connect OBS to finish turning this off.')
    return { text: 'Off', tone: 'off' }
  }
  if (filter.problem) return fix(FILTER_PROBLEMS[filter.problem])
  if (status.recording === 'missing') return fix('Your camera is not being recorded. Your stream is fine.')
  if (status.lowDisk) return fix('Your disk is almost full. Free up some space.')
  if (filter.pending) return { text: 'Waiting for OBS to stop streaming or recording.', tone: 'busy' }
  if (filter.streaming && filter.installed) {
    return status.recording === 'ok'
      ? { text: 'Recording with the stream', tone: 'ok' }
      : { text: 'Checking that your camera is being recorded', tone: 'busy' }
  }
  if (status.uploading) {
    return { text: `Uploading ${status.uploading.current} of ${status.uploading.total}`, tone: 'busy' }
  }
  if (status.problem) return fix(UPLOAD_PROBLEMS[status.problem])
  if (!filter.connected) return fix('Connect OBS.')
  if (!filter.installed) return { text: 'Setting up', tone: 'busy' }
  return { text: 'Ready', tone: 'ok' }
}
