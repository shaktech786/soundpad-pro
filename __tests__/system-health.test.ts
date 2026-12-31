// @vitest-environment node
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'module'

const requireCjs = createRequire(__filename)
const childProcess = requireCjs('child_process')
const { SystemHealthMonitor, memoryMessage, readMemory } = requireCjs('../main/system-health.js')

const GB = 1024 ** 3
// The commit limit of the streaming PC on 23 Dec.
const LIMIT = 42_745_212_928
const APPS = [
  { name: 'obs64', description: 'OBS Studio', bytes: 6 * GB },
  { name: 'Memory Compression', description: null, bytes: 5 * GB },
  { name: 'Prelive Deck', description: 'Prelive Deck', bytes: 5 * GB },
  { name: 'Discord', description: 'Discord', bytes: 1.6 * GB },
  { name: 'firefox', description: 'Firefox', bytes: 4.2 * GB },
  { name: 'svchost', description: 'Host Process', bytes: 3 * GB },
  { name: 'java', description: null, bytes: 1.2 * GB },
  { name: 'Code', description: 'Visual Studio Code', bytes: 1 * GB },
]

function world(options: { enabled?: boolean; watched?: () => number | null | undefined } = {}) {
  const data = new Map<string, unknown>()
  if (options.enabled === false) data.set('stream-warnings-enabled', false)
  const state = { used: 0.5, running: true, failing: false }
  const notify = vi.fn()
  const queryMemory = vi.fn(async () =>
    (state.failing ? null : { committed: state.used * LIMIT, limit: LIMIT }))
  const queryApps = vi.fn(async () => APPS)
  const listProcesses = vi.fn(async () => (state.running ? [{ pid: 7 }] : []))
  const monitor = new SystemHealthMonitor({
    store: { get: (k: string) => data.get(k), set: (k: string, v: unknown) => { data.set(k, v) } },
    notify,
    queryMemory,
    queryApps,
    listProcesses,
    isAlive: () => state.running,
    watchedObsPid: options.watched ?? (() => undefined),
    ownNames: ['Prelive Deck', 'electron'],
    platform: 'win32',
    logger: { error: () => {} },
  })
  /** Memory sits at `used` for this many samples. */
  const samples = async (used: number, count: number) => {
    state.used = used
    await vi.advanceTimersByTimeAsync(count * 15_000)
  }
  return { monitor, state, notify, queryMemory, queryApps, listProcesses, samples, data }
}

function started(options: Parameters<typeof world>[0] = {}) {
  const w = world(options)
  w.monitor.start()
  return w
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('low memory', () => {
  test('warns on the third sample in a row at 85%, naming the three largest apps', async () => {
    const w = started()
    await w.samples(0.86, 2)
    await w.samples(0.84, 1)
    await w.samples(0.86, 2)
    expect(w.notify).not.toHaveBeenCalled()
    await w.samples(0.86, 1)
    expect(w.notify).toHaveBeenCalledExactlyOnceWith(
      'Windows memory is 86% full (RAM plus its overflow space on disk). Largest apps: Firefox 4.2 GB, Discord 1.6 GB, Java 1.2 GB.'
      + ' Closing one lowers the risk of OBS crashing.')
  })

  test('warns again only at 93%, once', async () => {
    const w = started()
    await w.samples(0.86, 3)
    await w.samples(0.92, 20)
    expect(w.notify).toHaveBeenCalledTimes(1)
    await w.samples(0.94, 20)
    expect(w.notify).toHaveBeenCalledTimes(2)
  })

  test('warns again after it fell under 80%, not after a dip to 82%', async () => {
    const w = started()
    await w.samples(0.86, 3)
    await w.samples(0.82, 1)
    await w.samples(0.86, 10)
    expect(w.notify).toHaveBeenCalledTimes(1)
    await w.samples(0.79, 1)
    await w.samples(0.86, 2)
    expect(w.notify).toHaveBeenCalledTimes(1)
    await w.samples(0.86, 1)
    expect(w.notify).toHaveBeenCalledTimes(2)
  })

  test('a failed query breaks the run of samples', async () => {
    const w = started()
    await w.samples(0.86, 2)
    w.state.failing = true
    await w.samples(0.86, 1)
    w.state.failing = false
    await w.samples(0.86, 2)
    expect(w.notify).not.toHaveBeenCalled()
  })

  test('does not overlap a slow query', async () => {
    const w = started()
    let finish: (value: unknown) => void = () => {}
    w.queryMemory.mockImplementation(() => new Promise((resolve) => { finish = resolve as never }))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(w.queryMemory).toHaveBeenCalledTimes(1)
    finish(null)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(w.queryMemory).toHaveBeenCalledTimes(2)
  })

  test('asks Windows nothing about memory while OBS is closed', async () => {
    const w = started()
    w.state.running = false
    await w.samples(0.9, 10)
    expect(w.queryMemory).not.toHaveBeenCalled()
  })

  test("uses the crash watchdog's sighting instead of listing processes itself", async () => {
    let pid: number | null = null
    const w = started({ watched: () => pid })
    await w.samples(0.5, 2)
    pid = 7
    await w.samples(0.5, 1)
    expect(w.queryMemory).toHaveBeenCalledTimes(1)
    expect(w.listProcesses).not.toHaveBeenCalled()
  })

  test('can be turned off and on', async () => {
    const w = started({ enabled: false })
    await w.samples(0.9, 5)
    expect(w.queryMemory).not.toHaveBeenCalled()
    w.monitor.setEnabled(true)
    await w.samples(0.9, 3)
    expect(w.notify).toHaveBeenCalledTimes(1)
    w.monitor.setEnabled(false)
    await w.samples(0.5, 1)
    await w.samples(0.9, 5)
    expect(w.notify).toHaveBeenCalledTimes(1)
  })

  test('still warns when the app list cannot be read', () => {
    expect(memoryMessage({ committed: 32.9 * GB, limit: 39.8 * GB }, [])).toBe(
      'Windows memory is 83% full (RAM plus its overflow space on disk). Closing an app lowers the risk of OBS crashing.')
  })

  test('the Windows query is killed after 10 s and a bad answer is no answer', async () => {
    const execFile = vi.spyOn(childProcess, 'execFile').mockImplementation(((...args: any[]) => {
      args[3](null, 'not json')
    }) as never)
    expect(await readMemory()).toBeNull()
    expect(execFile.mock.calls[0][2]).toMatchObject({ timeout: 10_000, windowsHide: true })
  })
})

describe('stream problem notifications', () => {
  test('short fixed text for each problem, nothing for anything else or when off', () => {
    const w = world()
    w.monitor.reportStreamProblem('encoder')
    w.monitor.reportStreamProblem('network')
    w.monitor.reportStreamProblem('mic')
    w.monitor.reportStreamProblem('toString')
    expect(w.notify.mock.calls.flat()).toEqual([
      'OBS cannot keep up with encoding.',
      'Your upload is struggling.',
      'Your mic has been silent for 3 minutes.',
    ])
    w.monitor.setEnabled(false)
    w.monitor.reportStreamProblem('mic')
    expect(w.notify).toHaveBeenCalledTimes(3)
  })
})
