// @vitest-environment node
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventSubscription } from 'obs-websocket-js'
import { StreamHealth, createStreamHealthWatcher, type StreamSample } from '../utils/streamHealth'

/** Feeds one sample every 10 s, with OBS's lifetime counters growing. */
function feed() {
  const health = new StreamHealth()
  const counters = { encoderSkipped: 0, encoderTotal: 500_000, networkDropped: 0, networkTotal: 0 }
  let at = 1_000_000
  return {
    health,
    counters,
    run(samples: number, step: { encoder?: number; network?: number; mics?: number; heard?: boolean } = {}) {
      const seen: string[] = []
      for (let i = 0; i < samples; i += 1) {
        // 60 fps, sampled a little late as real timers are.
        at += 10_020
        counters.encoderTotal += 600
        counters.networkTotal += 600
        counters.encoderSkipped += Math.round(600 * (step.encoder ?? 0))
        counters.networkDropped += Math.round(600 * (step.network ?? 0))
        const sample: StreamSample = { ...counters, mics: step.mics ?? 1, heard: step.heard ?? true }
        seen.push(...health.add(sample, at))
      }
      return seen
    },
  }
}

describe('skipped and dropped frames', () => {
  test('over 5% across a full minute warns, under does not', () => {
    const f = feed()
    expect(f.run(20, { encoder: 0.04, network: 0.04 })).toEqual([])
    expect(f.run(6, { encoder: 0.08 })).toEqual(['encoder'])
    expect(feed().run(8, { network: 0.06 })).toEqual(['network'])
  })

  test('waits for a minute of data', () => {
    expect(feed().run(6, { network: 0.5 })).toEqual([])
  })

  test('uses the change over the last minute, not the lifetime total', () => {
    const f = feed()
    f.counters.encoderSkipped = 200_000
    expect(f.run(20)).toEqual([])
  })

  test('each warning at most once in 10 minutes, also across a stream restart', () => {
    const f = feed()
    expect(f.run(30, { network: 0.1 })).toEqual(['network'])
    f.health.reset()
    expect(f.run(30, { network: 0.1 })).toEqual([])
    expect(f.run(10, { network: 0.1 })).toEqual(['network'])
  })

  test('counters that restart give no negative or false rate', () => {
    const f = feed()
    f.counters.networkTotal = 900_000
    f.counters.networkDropped = 80_000
    f.run(10)
    f.counters.networkTotal = 0
    f.counters.networkDropped = 0
    expect(f.run(20)).toEqual([])
    f.counters.networkTotal = 0
    // A new stream that has dropped more than the old one must not be compared with it.
    f.counters.networkDropped = 100
    expect(f.run(20)).toEqual([])
  })
})

describe('a silent mic', () => {
  test('warns after 3 minutes without a sound', () => {
    const f = feed()
    expect(f.run(18, { heard: false })).toEqual([])
    expect(f.run(1, { heard: false })).toEqual(['mic'])
  })

  test('one sound starts the 3 minutes over', () => {
    const f = feed()
    f.run(17, { heard: false })
    f.run(1)
    expect(f.run(18, { heard: false })).toEqual([])
  })

  test('no unmuted, active mic means no silence to warn about', () => {
    expect(feed().run(60, { mics: 0, heard: false })).toEqual([])
  })
})

describe('reading OBS', () => {
  const QUIET = [[0.0000001, 0.0000002, 0.0000002], [0, 0, 0]]
  const LOUD = [[0.05, 0.2, 0.2], [0.05, 0.2, 0.2]]

  function fakeObs() {
    const state = {
      levels: { 'Mic/Aux': QUIET, 'Desktop Audio': QUIET, 'PC Game': QUIET } as Record<string, number[][]>,
      muted: false,
    }
    const inputs = [
      { inputName: 'Mic/Aux', inputKind: 'wasapi_input_capture', unversionedInputKind: 'wasapi_input_capture' },
      { inputName: 'Desktop Audio', inputKind: 'wasapi_output_capture' },
      { inputName: 'PC Game', inputKind: 'game_capture' },
      { inputName: 'Spare mic', inputKind: 'wasapi_input_capture' },
    ]
    const reidentify = vi.fn(async (_data: { eventSubscriptions: number }) => {})
    const call = vi.fn(async (request: string) => {
      if (request === 'GetStats') return { outputSkippedFrames: 0, outputTotalFrames: 100 }
      if (request === 'GetStreamStatus') return { outputSkippedFrames: 0, outputTotalFrames: 100 }
      if (request === 'GetInputList') return { inputs }
      return { inputMuted: state.muted }
    })
    return { state, call, reidentify }
  }

  async function watch(enabled = true) {
    const obs = fakeObs()
    const warn = vi.fn()
    const watcher = createStreamHealthWatcher({ obs, isEnabled: async () => enabled, warn })
    watcher.start()
    const stream = async (seconds: number) => {
      for (let s = 0; s < seconds; s += 1) {
        watcher.meters({
          inputs: Object.entries(obs.state.levels).map(([inputName, inputLevelsMul]) => ({ inputName, inputLevelsMul })),
        })
        await vi.advanceTimersByTimeAsync(1000)
      }
    }
    return { obs, warn, watcher, stream }
  }

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  test('subscribes to volume meters only while streaming', async () => {
    const w = await watch()
    await w.stream(20)
    expect(w.obs.reidentify.mock.calls).toEqual([[{ eventSubscriptions: EventSubscription.All | EventSubscription.InputVolumeMeters }]])
    w.watcher.stop()
    expect(w.obs.reidentify).toHaveBeenLastCalledWith({ eventSubscriptions: EventSubscription.All })
    const calls = w.obs.call.mock.calls.length
    await w.stream(60)
    expect(w.obs.call).toHaveBeenCalledTimes(calls)
  })

  test('warns for the silent mic, whatever desktop and game audio do', async () => {
    const w = await watch()
    w.obs.state.levels['Desktop Audio'] = LOUD
    w.obs.state.levels['PC Game'] = LOUD
    await w.stream(200)
    expect(w.warn.mock.calls).toEqual([['mic']])
  })

  test('silent desktop and game audio do not warn while the mic is heard', async () => {
    const w = await watch()
    w.obs.state.levels['Mic/Aux'] = LOUD
    await w.stream(400)
    expect(w.warn).not.toHaveBeenCalled()
  })

  test('a muted mic does not warn', async () => {
    const w = await watch()
    w.obs.state.muted = true
    await w.stream(400)
    expect(w.warn).not.toHaveBeenCalled()
  })

  test('a mic that is not in the scene does not warn', async () => {
    const w = await watch()
    delete w.obs.state.levels['Mic/Aux']
    await w.stream(400)
    expect(w.warn).not.toHaveBeenCalled()
  })

  test('turned off, it neither subscribes nor asks OBS anything', async () => {
    const w = await watch(false)
    await w.stream(400)
    expect(w.obs.reidentify).not.toHaveBeenCalled()
    expect(w.obs.call).not.toHaveBeenCalled()
  })

  test('a request OBS never answers is not repeated, and a new stream starts clean', async () => {
    const w = await watch()
    w.obs.call.mockImplementation(() => new Promise(() => {}))
    await w.stream(60)
    const asked = () => w.obs.call.mock.calls.filter(([request]) => request === 'GetStats').length
    const stuck = asked()
    await w.stream(60)
    expect(asked()).toBe(stuck)
    w.watcher.stop()
    w.watcher.start()
    await w.stream(1)
    expect(asked()).toBe(stuck + 1)
  })
})
