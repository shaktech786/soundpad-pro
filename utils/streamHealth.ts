// Stream problems OBS can report while live: encoder, upload and a silent mic.
import { EventSubscription } from 'obs-websocket-js'

export type StreamProblem = 'encoder' | 'network' | 'mic'

export interface StreamSample {
  encoderSkipped: number
  encoderTotal: number
  networkDropped: number
  networkTotal: number
  // Unmuted, active microphone inputs, and whether any of them made a sound
  // since the previous sample.
  mics: number
  heard: boolean
}

export const SAMPLE_MS = 10_000
const RATE_WINDOW_MS = 60_000
// Samples never land exactly on the minute.
const JITTER_MS = 5_000
const MAX_BAD_RATE = 0.05
const SILENCE_MS = 3 * 60_000
const REPEAT_MS = 10 * 60_000
// -60 dBFS: a working mic in a quiet room is usually above this.
const SILENT_PEAK = 0.001
const MICROPHONE_KINDS = ['wasapi_input_capture', 'coreaudio_input_capture', 'pulse_input_capture', 'alsa_input_capture']

export class StreamHealth {
  private history: (StreamSample & { at: number })[] = []
  private silentSince: number | null = null
  private warnedAt: Partial<Record<StreamProblem, number>> = {}

  /** Forgets the current stream, but not when each warning was last shown. */
  reset() {
    this.history = []
    this.silentSince = null
  }

  add(sample: StreamSample, at: number): StreamProblem[] {
    this.history = [...this.history, { ...sample, at }].filter((s) => at - s.at <= RATE_WINDOW_MS + JITTER_MS)

    if (sample.mics === 0 || sample.heard) this.silentSince = null
    else if (this.silentSince === null) this.silentSince = at

    const first = this.history[0]
    const fullMinute = at - first.at >= RATE_WINDOW_MS - JITTER_MS
    // Counters that restarted make the total go backwards, which is not a rate.
    const bad = (part: number, total: number) => fullMinute && total > 0 && part / total > MAX_BAD_RATE

    const problems: StreamProblem[] = []
    if (bad(sample.encoderSkipped - first.encoderSkipped, sample.encoderTotal - first.encoderTotal)) {
      problems.push('encoder')
    }
    if (bad(sample.networkDropped - first.networkDropped, sample.networkTotal - first.networkTotal)) {
      problems.push('network')
    }
    if (this.silentSince !== null && at - this.silentSince >= SILENCE_MS) problems.push('mic')

    return problems.filter((problem) => {
      const warned = this.warnedAt[problem]
      if (warned !== undefined && at - warned < REPEAT_MS) return false
      this.warnedAt[problem] = at
      return true
    })
  }
}

interface MeterEvent {
  inputs?: { inputName?: unknown; inputLevelsMul?: unknown }[]
}

interface ObsClient {
  call: (request: any, data?: any) => Promise<any>
  reidentify?: (data: { eventSubscriptions: number }) => Promise<unknown>
}

export function createStreamHealthWatcher({ obs, isEnabled, warn }: {
  obs: ObsClient
  isEnabled: () => Promise<boolean>
  warn: (problem: StreamProblem) => void
}) {
  const health = new StreamHealth()
  let timer: ReturnType<typeof setInterval> | null = null
  let run = 0
  let sampling: number | null = null
  let metering = false
  // Loudest peak per input since the previous sample.
  let peaks = new Map<string, number>()

  const meter = (on: boolean) => {
    if (on === metering) return
    metering = on
    const eventSubscriptions = on
      ? EventSubscription.All | EventSubscription.InputVolumeMeters
      : EventSubscription.All
    // Fails when OBS has already gone, which also ends the subscription.
    obs.reidentify?.({ eventSubscriptions })?.catch(() => {})
  }

  const sample = async () => {
    const mine = run
    if (sampling === mine) return
    sampling = mine
    try {
      if (!(await isEnabled())) {
        if (mine !== run) return
        meter(false)
        health.reset()
        return
      }
      if (mine !== run) return
      meter(true)
      const heardSince = peaks
      peaks = new Map()
      const [stats, stream, list] = await Promise.all([
        obs.call('GetStats'),
        obs.call('GetStreamStatus'),
        obs.call('GetInputList'),
      ])
      // An input missing from the meters is not active, so it cannot count as silent.
      const active = (list.inputs || []).filter((input: any) =>
        MICROPHONE_KINDS.includes(input.unversionedInputKind || input.inputKind) && heardSince.has(input.inputName))
      const muted = await Promise.all(active.map((input: any) =>
        obs.call('GetInputMute', { inputName: input.inputName }).then((r) => Boolean(r.inputMuted))))
      const mics = active.filter((_: unknown, i: number) => !muted[i])
      if (mine !== run) return
      health.add({
        encoderSkipped: stats.outputSkippedFrames,
        encoderTotal: stats.outputTotalFrames,
        networkDropped: stream.outputSkippedFrames,
        networkTotal: stream.outputTotalFrames,
        mics: mics.length,
        heard: mics.some((input: any) => (heardSince.get(input.inputName) as number) > SILENT_PEAK),
      }, Date.now()).forEach((problem) => warn(problem))
    } catch {
      // OBS did not answer; the next sample tries again.
    } finally {
      if (sampling === mine) sampling = null
    }
  }

  return {
    start() {
      if (timer) return
      timer = setInterval(sample, SAMPLE_MS)
      sample()
    },
    stop() {
      if (!timer) return
      clearInterval(timer)
      timer = null
      run += 1
      meter(false)
      health.reset()
      peaks = new Map()
    },
    /** InputVolumeMeters arrives about 20 times a second: keep only the peak. */
    meters({ inputs }: MeterEvent) {
      if (!timer) return
      for (const input of inputs || []) {
        const name = String(input.inputName)
        let loudest = peaks.get(name) || 0
        for (const channel of (input.inputLevelsMul as number[][]) || []) {
          if (channel[1] > loudest) loudest = channel[1]
        }
        peaks.set(name, loudest)
      }
    },
  }
}
