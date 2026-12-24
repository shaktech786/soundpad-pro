// @vitest-environment node
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import path from 'path'
import { EventEmitter } from 'events'
import { createRequire } from 'module'

const requireCjs = createRequire(__filename)
const { ObsWatchdog, parseObsProcesses } = requireCjs('../main/obs-watchdog.js')
const { showCountdownWindow } = requireCjs('../main/obs-watchdog-prompt.js')

const CONFIG = path.join('appdata', 'obs-studio')
const OBS_PATH = 'C:\\Program Files\\obs studio\\bin\\64bit\\obs64.exe'
const RUN_START = new Date(2026, 11, 23, 20, 39, 12).getTime()
const MINUTE = 60_000

const pad = (n: number) => String(n).padStart(2, '0')
function fileName(ms: number) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}.txt`
}

// Shaped like OBS 33.0.3 logs from a real PC.
const HEADER = [
  '20:39:12.797: CPU Name: AMD Ryzen 7 5800X 8-Core Processor             ',
  '20:39:13.022: OBS 33.0.3 (64-bit, windows)',
  '20:39:13.022: ---------------------------------',
  '20:39:14.317: [obs-websocket] [WebSocketServer::Start] Server started successfully on port 4455.',
]
const START = [
  '20:48:06.852: [rtmp stream: \'adv_stream\'] Connection to rtmp://ingest.example:1935/live successful',
  '20:48:06.875: ==== Streaming Start ===============================================',
  // The real log goes quiet long before the crash.
  '21:35:21.628: User added source \'Livesplit\' (window_capture) to scene \'GS ANY GAME\'',
]
const STOP = ['21:59:56.464: ==== Streaming Stop ================================================']
const QUIT = [
  '21:59:58.827: ==== Shutting down ==================================================',
  '22:00:00.276: Number of memory leaks: 0',
]

const log = (...parts: string[][]) => [...HEADER, ...parts.flat()].join('\r\n') + '\r\n'

function world(options: { logText?: string | null; obsPath?: string | null } = {}) {
  const files = new Map<string, { text: string; mtimeMs: number }>()
  const put = (dir: string, name: string, text = '', mtimeMs = Date.now()) =>
    files.set(path.join(CONFIG, dir, name), { text, mtimeMs })
  const fs = {
    readdirSync: (dir: string) => [...files.keys()]
      .filter((key) => path.dirname(key) === dir)
      .map((key) => path.basename(key)),
    readFileSync: (file: string) => {
      const found = files.get(file)
      if (!found) throw new Error('ENOENT')
      return found.text
    },
    statSync: (file: string) => ({ mtimeMs: files.get(file)!.mtimeMs }),
    unlinkSync: (file: string) => { files.delete(file) },
    existsSync: (file: string) => file === OBS_PATH,
  }
  const data = new Map<string, unknown>()
  const store = {
    get: (key: string) => data.get(key),
    set: (key: string, value: unknown) => { data.set(key, structuredClone(value)) },
  }
  const state = {
    procs: [] as { pid: number; path: string | null; startedAt: number | null }[],
    listFails: false,
  }
  const prompts: { seconds: number; closed: boolean; onCancel: () => void; onNow: () => void }[] = []
  const notify = vi.fn()
  const spawn = vi.fn((_file: string, _args: string[], _options: object) => {
    const child = new EventEmitter() as EventEmitter & { unref: () => void }
    child.unref = () => {}
    return child
  })
  const watchdog = new ObsWatchdog({
    store,
    configDir: CONFIG,
    fs,
    spawn,
    notify,
    platform: 'win32',
    logger: { error: () => {} },
    listProcesses: vi.fn(async () => (state.listFails ? null : [...state.procs])),
    isAlive: (pid: number) => state.procs.some((p) => p.pid === pid),
    showCountdown: (seconds: number, actions: { onCancel: () => void; onNow: () => void }) => {
      const prompt = { seconds, closed: false, ...actions }
      prompts.push(prompt)
      return { close: () => { prompt.closed = true } }
    },
  })

  let pid = 100
  return {
    watchdog, files, put, store, state, prompts, notify, spawn, data,
    records: () => watchdog.getCrashRecords(),
    sentinels: () => fs.readdirSync(path.join(CONFIG, '.sentinel')).sort(),
    /** OBS starts now: a process, its log and its sentinel. */
    openObs(logText: string | null = options.logText === undefined ? log(START) : options.logText) {
      const startedAt = Date.now()
      pid += 1
      state.procs = [{ pid, path: options.obsPath === undefined ? OBS_PATH : options.obsPath, startedAt }]
      if (logText !== null) put('logs', fileName(startedAt + 100), logText)
      put('.sentinel', `run_${pid}`, '', startedAt)
      return startedAt
    },
    setLog(startedAt: number, text: string) {
      put('logs', fileName(startedAt + 100), text)
    },
    /** OBS dies without writing anything more. The sentinel stays behind. */
    die({ crashFile = true } = {}) {
      state.procs = []
      if (crashFile) put('crashes', `Crash ${fileName(Date.now())}`, 'Unhandled exception: c0000005')
    },
    /** OBS closes normally: log finished, sentinel removed. */
    quit(startedAt: number, logText: string) {
      state.procs = []
      put('logs', fileName(startedAt + 100), logText)
      files.delete(path.join(CONFIG, '.sentinel', `run_${pid}`))
    },
  }
}

const run = (ms: number) => vi.advanceTimersByTimeAsync(ms)

/** OBS has been running and streaming for an hour and a half. */
async function streaming(options: Parameters<typeof world>[0] = {}) {
  const w = world(options)
  const startedAt = w.openObs()
  w.watchdog.start()
  w.watchdog.reportStreaming(true)
  await run(89 * MINUTE)
  return { ...w, startedAt }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(RUN_START)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('a crash while streaming', () => {
  test('counts down 10 s, then reopens OBS with --startstreaming from its own folder', async () => {
    const w = await streaming()
    w.die()
    await run(3000)
    expect(w.prompts).toHaveLength(1)
    expect(w.prompts[0].seconds).toBe(10)
    await run(9000)
    expect(w.spawn).not.toHaveBeenCalled()
    await run(1000)

    expect(w.spawn).toHaveBeenCalledExactlyOnceWith(OBS_PATH, ['--startstreaming'], {
      cwd: 'C:\\Program Files\\obs studio\\bin\\64bit',
      detached: true,
      stdio: 'ignore',
    })
    expect(w.prompts[0].closed).toBe(true)
    expect(w.records()).toEqual([expect.objectContaining({
      action: 'relaunched',
      result: 'pending',
      obsVersion: '33.0.3',
      crashFile: expect.stringMatching(/^Crash .*\.txt$/),
    })])
  })

  test('reports success once the reopened OBS is streaming', async () => {
    const w = await streaming()
    w.die()
    await run(14_000)
    w.openObs(log(START))
    await run(6000)
    expect(w.records()[0].result).toBe('streaming')
    expect(w.notify).toHaveBeenLastCalledWith('OBS is back and streaming.')
  })

  test('says so when the reopened OBS is not streaming after 60 s', async () => {
    const w = await streaming()
    w.die()
    await run(14_000)
    w.openObs(log())
    await run(63_000)
    expect(w.records()[0].result).toBe('not-streaming')
  })

  test('knows from the log alone that it was streaming', async () => {
    const w = world()
    w.openObs()
    w.watchdog.start()
    await run(MINUTE)
    w.die()
    await run(14_000)
    expect(w.spawn).toHaveBeenCalledTimes(1)
  })

  test('takes a left sentinel and an unfinished log as a crash after waiting for a crash file', async () => {
    const w = await streaming()
    w.die({ crashFile: false })
    await run(15_000)
    expect(w.prompts).toHaveLength(0)
    await run(6000)
    expect(w.prompts).toHaveLength(1)
    expect(w.spawn).not.toHaveBeenCalled()
    await run(10_000)
    expect(w.records()[0]).toMatchObject({ crashFile: null, action: 'relaunched' })
  })

  test('picks up a crash file written late', async () => {
    const w = await streaming()
    w.die({ crashFile: false })
    await run(9000)
    expect(w.prompts).toHaveLength(0)
    w.put('crashes', `Crash ${fileName(Date.now())}`)
    await run(3000)
    expect(w.prompts).toHaveLength(1)
    await run(10_000)
    expect(w.records()[0].crashFile).toMatch(/^Crash /)
  })

  test('"Now" reopens at once and only once', async () => {
    const w = await streaming()
    w.die()
    await run(3000)
    w.prompts[0].onNow()
    w.prompts[0].onNow()
    await run(0)
    expect(w.spawn).toHaveBeenCalledTimes(1)
    await run(20_000)
    expect(w.spawn).toHaveBeenCalledTimes(1)
  })

  test('waits for the error window to close before reopening', async () => {
    const w = await streaming()
    w.put('crashes', `Crash ${fileName(Date.now())}`)
    await run(9000)
    expect(w.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Close its error window'))
    expect(w.prompts).toHaveLength(0)
    w.die({ crashFile: false })
    await run(3000)
    expect(w.prompts).toHaveLength(1)
  })

  test('does not go live when the error window was left open for minutes', async () => {
    const w = await streaming()
    w.put('crashes', `Crash ${fileName(Date.now())}`)
    await run(3 * MINUTE)
    w.die({ crashFile: false })
    await run(60_000)
    expect(w.spawn).not.toHaveBeenCalled()
    expect(w.records()[0]).toMatchObject({ action: 'none', result: 'too-old' })
  })
})

describe('never reopens', () => {
  const cases: [string, (w: Awaited<ReturnType<typeof streaming>>) => void][] = [
    ['quit while streaming', (w) => {
      w.watchdog.reportStreaming(false)
      w.quit(w.startedAt, log(START, STOP, QUIT))
    }],
    ['stop then quit', (w) => {
      w.watchdog.reportStreaming(false)
      w.quit(w.startedAt, log(START, STOP, QUIT))
    }],
    ['quit that the renderer never heard about', (w) => w.quit(w.startedAt, log(START, QUIT))],
    ['quit that hung and was killed', (w) => {
      w.setLog(w.startedAt, log(START, QUIT.slice(0, 1)))
      w.die()
    }],
    ['crash after the stream was stopped, seen over WebSocket', (w) => {
      w.watchdog.reportStreaming(false)
      w.die()
    }],
    ['crash after the stream was stopped, seen only in the log', (w) => {
      w.setLog(w.startedAt, log(START, STOP))
      w.die()
    }],
    ['gone with neither a crash file nor its own sentinel', (w) => {
      w.files.delete(path.join(CONFIG, '.sentinel', 'run_101'))
      w.put('.sentinel', 'run_older', '', RUN_START - 60 * MINUTE)
      w.put('crashes', `Crash ${fileName(RUN_START - 60 * MINUTE)}`)
      w.die({ crashFile: false })
    }],
    ['gone and its log cannot be found', (w) => {
      w.files.delete(path.join(CONFIG, 'logs', fileName(w.startedAt + 100)))
      w.die()
    }],
  ]

  test.each(cases)('%s', async (_name, end) => {
    const w = await streaming()
    end(w)
    await run(2 * MINUTE)
    expect(w.prompts).toHaveLength(0)
    expect(w.spawn).not.toHaveBeenCalled()
  })

  test('when OBS was never streaming', async () => {
    const w = world({ logText: log() })
    w.openObs()
    w.watchdog.start()
    await run(MINUTE)
    w.die()
    await run(MINUTE)
    expect(w.spawn).not.toHaveBeenCalled()
    expect(w.records()).toEqual([expect.objectContaining({ action: 'none', result: 'not-streaming' })])
  })

  test('on a stream state left over from an earlier OBS run', async () => {
    const w = world({ logText: log() })
    w.watchdog.reportStreaming(true)
    await run(MINUTE)
    w.openObs()
    w.watchdog.start()
    w.die()
    await run(MINUTE)
    expect(w.spawn).not.toHaveBeenCalled()
  })

  test('when the user reopened OBS during the countdown', async () => {
    const w = await streaming()
    w.die()
    await run(3000)
    w.openObs(log())
    await run(3000)
    expect(w.prompts[0].closed).toBe(true)
    await run(MINUTE)
    expect(w.spawn).not.toHaveBeenCalled()
    expect(w.records()[0]).toMatchObject({ action: 'none', result: 'reopened-by-user' })
  })

  test('when the user reopened OBS just before "Now"', async () => {
    const w = await streaming()
    w.die()
    await run(3000)
    w.openObs(log())
    w.prompts[0].onNow()
    await run(0)
    expect(w.spawn).not.toHaveBeenCalled()
  })

  test('when the user reopened OBS before the crash was confirmed', async () => {
    const w = await streaming()
    w.die({ crashFile: false })
    await run(6000)
    w.openObs(log())
    await run(MINUTE)
    expect(w.prompts).toHaveLength(0)
    expect(w.spawn).not.toHaveBeenCalled()
    expect(w.records()).toEqual([expect.objectContaining({ action: 'none' })])
  })

  test('after Cancel', async () => {
    const w = await streaming()
    w.die()
    await run(3000)
    w.prompts[0].onCancel()
    await run(2 * MINUTE)
    expect(w.spawn).not.toHaveBeenCalled()
    expect(w.prompts).toHaveLength(1)
    expect(w.records()[0]).toMatchObject({ action: 'none', result: 'cancelled' })
  })

  test('when cancelled while Windows is still listing processes', async () => {
    const w = await streaming()
    w.die()
    await run(3000)
    w.prompts[0].onNow()
    w.prompts[0].onCancel()
    await run(MINUTE)
    expect(w.spawn).not.toHaveBeenCalled()
  })

  test('when the process list cannot be read', async () => {
    const w = await streaming()
    w.state.listFails = true
    w.die()
    await run(2 * MINUTE)
    expect(w.spawn).not.toHaveBeenCalled()
  })

  test('when Deck has not looked for a long time, as after sleep', async () => {
    const w = await streaming()
    vi.setSystemTime(Date.now() + 30 * MINUTE)
    w.die({ crashFile: false })
    await run(MINUTE)
    expect(w.spawn).not.toHaveBeenCalled()
  })

  test('when Windows withheld the path to OBS', async () => {
    const w = await streaming({ obsPath: null })
    w.die()
    await run(MINUTE)
    expect(w.spawn).not.toHaveBeenCalled()
    expect(w.records()[0].result).toBe('failed')
  })
})

test('relaunches twice in 15 minutes, then stops and says so', async () => {
  const w = await streaming()
  const crashAndReopen = async () => {
    w.die()
    await run(14_000)
    w.openObs(log(START))
    await run(MINUTE)
  }
  await crashAndReopen()
  await crashAndReopen()
  w.die()
  await run(MINUTE)

  expect(w.spawn).toHaveBeenCalledTimes(2)
  expect(w.records().map((r: { result: string }) => r.result)).toEqual(['streaming', 'streaming', 'limit'])
  expect(w.notify).toHaveBeenLastCalledWith('OBS crashed again. Reopen it yourself when ready.')

  await run(15 * MINUTE)
  w.openObs(log(START))
  await run(MINUTE)
  w.die()
  await run(14_000)
  expect(w.spawn).toHaveBeenCalledTimes(3)
})

test('removes only run_* sentinels that existed before the crash, just before reopening', async () => {
  const w = await streaming()
  w.put('.sentinel', 'run_older', '', RUN_START - 60 * MINUTE)
  w.put('.sentinel', 'keep.txt', '', RUN_START - 60 * MINUTE)
  w.die({ crashFile: false })
  await run(6000)
  // Appears after OBS was gone but before the crash is confirmed.
  w.put('.sentinel', 'run_newer')
  await run(15_000)
  expect(w.sentinels()).toEqual(['keep.txt', 'run_101', 'run_newer', 'run_older'])
  await run(10_000)
  expect(w.sentinels()).toEqual(['keep.txt', 'run_newer'])
})

test('keeps the last 20 crash records', async () => {
  const w = await streaming()
  w.store.set('obs-watchdog-crashes', Array.from({ length: 20 }, (_, i) => ({ at: i, action: 'none' })))
  w.die()
  await run(14_000)
  expect(w.records()).toHaveLength(20)
  expect(w.records()[0].at).toBe(1)
})

describe('the setting', () => {
  test('is on by default and does nothing when off', async () => {
    const w = world()
    expect(w.watchdog.getSettings()).toEqual({ supported: true, enabled: true })
    w.watchdog.setEnabled(false)
    w.openObs()
    w.watchdog.start()
    w.watchdog.reportStreaming(true)
    await run(MINUTE)
    w.die()
    await run(MINUTE)
    expect(w.spawn).not.toHaveBeenCalled()
  })

  test('turning it off during a countdown cancels it', async () => {
    const w = await streaming()
    w.die()
    await run(3000)
    w.watchdog.setEnabled(false)
    await run(MINUTE)
    expect(w.prompts[0].closed).toBe(true)
    expect(w.spawn).not.toHaveBeenCalled()
  })

  test('is a no-op off Windows', async () => {
    const listProcesses = vi.fn()
    const watchdog = new ObsWatchdog({ store: { get: () => undefined }, platform: 'linux', listProcesses })
    watchdog.start()
    await run(MINUTE)
    expect(watchdog.getSettings().supported).toBe(false)
    expect(listProcesses).not.toHaveBeenCalled()
  })
})

test('does not start PowerShell while the OBS it knows about is alive', async () => {
  const w = await streaming()
  expect(w.watchdog.listProcesses).toHaveBeenCalledTimes(1)
})

test('reads the process list PowerShell prints', () => {
  expect(parseObsProcesses('[{"Id":4321,"Path":"C:\\\\Program Files\\\\obs-studio\\\\bin\\\\64bit\\\\obs64.exe","StartedAt":1790000000000}]'))
    .toEqual([{ pid: 4321, path: 'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe', startedAt: 1790000000000 }])
  expect(parseObsProcesses('[]')).toEqual([])
  expect(parseObsProcesses('')).toBeNull()
  expect(parseObsProcesses('Get-Process : Access is denied')).toBeNull()
})

test('the countdown window stays on top without taking focus', () => {
  const calls: unknown[][] = []
  const handlers: Record<string, (...args: unknown[]) => void> = {}
  class FakeWindow {
    constructor(options: unknown) { calls.push(['new', options]) }
    setAlwaysOnTop(...args: unknown[]) { calls.push(['top', ...args]) }
    once(_event: string, handler: () => void) { handler() }
    showInactive() { calls.push(['showInactive']) }
    loadURL() {}
    isDestroyed() { return false }
    destroy() { calls.push(['destroy']) }
    webContents = { on: (event: string, handler: () => void) => { handlers[event] = handler } }
  }
  const onCancel = vi.fn()
  const onNow = vi.fn()
  const prompt = showCountdownWindow(FakeWindow, 10, { onCancel, onNow })
  expect(calls[0][1]).toMatchObject({ focusable: false, show: false, alwaysOnTop: true })
  expect(calls).toContainEqual(['top', true, 'screen-saver'])
  expect(calls).toContainEqual(['showInactive'])
  handlers['page-title-updated']({}, 'cancel')
  handlers['page-title-updated']({}, 'now')
  expect(onCancel).toHaveBeenCalledTimes(1)
  expect(onNow).toHaveBeenCalledTimes(1)
  prompt.close()
  expect(calls).toContainEqual(['destroy'])
})

describe('explaining the crash', () => {
  const realCrash = (date: string) => requireCjs('fs').readFileSync(
    path.resolve(__dirname, 'fixtures', 'obs-crashes', `${date}.txt`), 'utf8')
  const AUDIO = 'It looks like an audio capture source (mic, desktop or app audio) caused it.'

  /** OBS dies and leaves this crash file. */
  function dieWith(w: ReturnType<typeof world>, date = '2026-12-23') {
    w.die({ crashFile: false })
    w.put('crashes', `Crash ${fileName(Date.now())}`, realCrash(date))
  }

  test('goes into the record and the countdown, and still relaunches', async () => {
    const w = await streaming()
    const shown: unknown[] = []
    const show = w.watchdog.showCountdown
    w.watchdog.showCountdown = (seconds: number, actions: never, note: string) => {
      shown.push(note)
      return show(seconds, actions)
    }
    dieWith(w)
    await run(15_000)
    expect(shown).toEqual([AUDIO])
    expect(w.records()[0].explanation.kind).toBe('audio-source')
    expect(w.spawn).toHaveBeenCalledTimes(1)
  })

  test('is notified when nothing is relaunched', async () => {
    const w = await streaming()
    w.watchdog.reportStreaming(false)
    dieWith(w)
    await run(3000)
    expect(w.notify).toHaveBeenCalledExactlyOnceWith(`OBS crashed. ${AUDIO}`)
    expect(w.spawn).not.toHaveBeenCalled()
  })

  test('says when it is the same crash as before', async () => {
    const w = await streaming()
    w.watchdog.reportStreaming(false)
    w.store.set('obs-watchdog-crashes', [{
      at: new Date(2026, 11, 16, 21, 33).getTime(),
      crashFile: 'Crash 2026-12-16 21-33-23.txt',
      explanation: { signature: 'memory' },
    }])
    dieWith(w, '2026-11-16')
    await run(3000)
    expect(w.notify).toHaveBeenLastCalledWith(
      'OBS crashed. Windows most likely ran out of memory. This is the same crash as on 16 Dec.')
  })

  test('reads the memory error from the crashed run log, not from one that closed cleanly', async () => {
    const amf = '21:33:07.412: amf_encode_tex: QueryOutput failed: AMF_OUT_OF_MEMORY'
    const w = await streaming()
    w.setLog(w.startedAt, log(START, [amf]))
    dieWith(w)
    await run(3000)
    w.watchdog.cancel()
    expect(w.records()[0].explanation.kind).toBe('memory')

    w.setLog(w.startedAt, log(START, [amf], QUIT))
    w.store.set('obs-watchdog-crashes', [{ at: 1, crashFile: w.records()[0].crashFile }])
    expect(w.watchdog.getRecentCrashes()[0].title).toBe(AUDIO)
  })

  test('a parser that throws changes nothing about the relaunch', async () => {
    const w = await streaming()
    w.watchdog.explain = () => { throw new Error('bad parser') }
    dieWith(w)
    await run(15_000)
    expect(w.spawn).toHaveBeenCalledTimes(1)
    expect(w.records()[0]).not.toHaveProperty('explanation')
  })

  test('lists recorded crashes newest first and opens only their files', async () => {
    const w = world()
    const name = 'Crash 2026-12-23 22-08-22.txt'
    w.put('crashes', name, realCrash('2026-12-23'))
    w.store.set('obs-watchdog-crashes', [
      { at: 1000, crashFile: null },
      { at: 2000, crashFile: name },
    ])
    expect(w.watchdog.getRecentCrashes()).toEqual([
      { at: 2000, crashFile: name, title: AUDIO, advice: expect.any(String), repeat: null },
      { at: 1000, crashFile: null, title: null, advice: null, repeat: null },
    ])
    expect(w.watchdog.crashFilePath(name)).toBe(path.join(CONFIG, 'crashes', name))
    expect(w.watchdog.crashFilePath('..\\..\\secrets.txt')).toBeNull()
    expect(w.watchdog.crashFilePath(null)).toBeNull()
  })

  test('tells the memory monitor which OBS is running', async () => {
    const w = world()
    expect(w.watchdog.runningPid()).toBeUndefined()
    w.watchdog.start()
    await run(100)
    expect(w.watchdog.runningPid()).toBeNull()
    w.openObs()
    await run(16_000)
    expect(w.watchdog.runningPid()).toBe(101)
  })
})
