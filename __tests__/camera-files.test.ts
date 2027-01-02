// @vitest-environment node
import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, test, expect, beforeEach, afterEach } from 'vitest'

const { CameraFiles, startFromName } = require('../main/camera-files')

const DAY = 24 * 60 * 60_000
const pad = (n: number) => String(n).padStart(2, '0')

/** The name OBS gives a file whose recording starts at `at`. */
function recordingName(at: number) {
  const d = new Date(at)
  return `prelive-camera_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}.mkv`
}

let root: string
let folder: string
let now: number

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'camera-files-')))
  folder = path.join(root, 'Prelive Camera')
  fs.mkdirSync(folder)
  now = new Date(2027, 0, 20, 12, 0, 0).getTime()
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

const make = (options = {}) =>
  new CameraFiles({ folder, manifestPath: path.join(root, 'manifest.json'), now: () => now, ...options })

function record(startedAt: number, { seconds = 61.3, size = 100, dir = folder } = {}) {
  const name = recordingName(startedAt)
  const file = path.join(dir, name)
  fs.writeFileSync(file, Buffer.alloc(size))
  const end = new Date(startedAt + seconds * 1000)
  fs.utimesSync(file, end, end)
  return name
}

async function scanned(files: any) {
  await files.scan()
  now += 11_000
  await files.scan()
}

describe('what counts as a recording', () => {
  test('only files named the way the filter names them', async () => {
    const own = record(now - DAY)
    fs.writeFileSync(path.join(folder, 'holiday.mkv'), 'x')
    fs.writeFileSync(path.join(folder, '2027-01-19 12-00-00.mkv'), 'x')
    fs.mkdirSync(path.join(folder, recordingName(now - 2 * DAY)))
    const files = make()
    await files.scan()
    expect(files.list().map((f: any) => f.name)).toEqual([own])
    expect(files.usedBytes()).toBe(100)
  })

  test('OBS adds a number when a name is taken', () => {
    const at = new Date(2027, 0, 19, 12, 0, 5).getTime()
    expect(startFromName('prelive-camera_2027-01-19_12-00-05_2.mkv', at)).toBe(at)
    expect(startFromName('prelive-camera_2027-01-19_12-00-05 (2).mkv', at)).toBe(at)
    expect(startFromName('..\\prelive-camera_2027-01-19_12-00-05.mkv', at)).toBeNull()
  })

  test('the hour that repeats when clocks go back is told apart by the last write', () => {
    const before = process.env.TZ
    process.env.TZ = 'America/New_York'
    try {
      const name = 'prelive-camera_2026-11-01_01-30-00.mkv'
      const first = Date.parse('2026-11-01T05:30:00Z')
      const second = Date.parse('2026-11-01T06:30:00Z')
      expect(startFromName(name, first + 61_000)).toBe(first)
      expect(startFromName(name, second + 61_000)).toBe(second)
    } finally {
      if (before === undefined) delete process.env.TZ
      else process.env.TZ = before
    }
  })

  test('a file ends where the next one starts, and the last one at its last write', async () => {
    const start = now - DAY
    record(start, { seconds: 61.9 })
    record(start + 61_000, { seconds: 30 })
    const files = make()
    await files.scan()
    expect(files.list().map((f: any) => Math.round((f.endedAt - f.startedAt) / 1000))).toEqual([61, 30])
  })

  test('a file that is still growing is not finished', async () => {
    const name = record(now - 60_000)
    const files = make()
    await files.scan()
    now += 11_000
    fs.appendFileSync(path.join(folder, name), 'more')
    await files.scan()
    expect(files.isSettled(files.list()[0])).toBe(false)
    now += 11_000
    await files.scan()
    expect(files.isSettled(files.list()[0])).toBe(true)
  })
})

describe('matching a time range', () => {
  test('allows 15 seconds either way', async () => {
    const start = now - DAY
    record(start, { seconds: 60 })
    const files = make()
    await files.scan()
    const after = (ms: number) => ({ startAt: start + 60_000 + ms, endAt: start + 200_000 })
    expect(files.matching(after(14_000))).toHaveLength(1)
    expect(files.matching(after(16_000))).toHaveLength(0)
    const before = (ms: number) => ({ startAt: start - 200_000, endAt: start - ms })
    expect(files.matching(before(14_000))).toHaveLength(1)
    expect(files.matching(before(16_000))).toHaveLength(0)
  })

  test('says why nothing matches, also after a restart', async () => {
    const range = { startAt: now - DAY, endAt: now - DAY + 60_000 }
    const files = make()
    await files.scan()
    expect(files.missingReason(range)).toBe('no_files')
    record(now - 3 * DAY)
    await files.scan()
    expect(files.missingReason(range)).toBe('not_recorded')
    const name = record(now - DAY)
    await files.scan()
    fs.unlinkSync(path.join(folder, name))
    const restarted = make()
    await restarted.scan()
    expect(restarted.missingReason(range)).toBe('deleted')
  })
})

describe('cleanup', () => {
  const left = () => fs.readdirSync(folder).sort()

  test('deletes recordings older than 7 days and nothing foreign', async () => {
    record(now - 8 * DAY)
    const recent = record(now - 6 * DAY)
    const foreign = path.join(folder, 'my wedding.mkv')
    fs.writeFileSync(foreign, 'x')
    fs.utimesSync(foreign, new Date(now - 90 * DAY), new Date(now - 90 * DAY))
    const files = make()
    await scanned(files)
    await files.cleanup([])
    expect(left()).toEqual(['my wedding.mkv', recent].sort())
  })

  test('deletes the oldest first above the size limit', async () => {
    record(now - 3 * DAY)
    const middle = record(now - 2 * DAY)
    const newest = record(now - DAY)
    const files = make({ maxTotalBytes: 250 })
    await scanned(files)
    await files.cleanup([])
    expect(left()).toEqual([middle, newest])
    expect(files.usedBytes()).toBe(200)
  })

  test('keeps what an open request needs', async () => {
    const needed = record(now - 8 * DAY)
    record(now - 9 * DAY)
    const files = make({ maxTotalBytes: 0 })
    await scanned(files)
    await files.cleanup([{ startAt: now - 8 * DAY, endAt: now - 8 * DAY + 30_000 }])
    expect(left()).toEqual([needed])
  })

  test('keeps a file that is still being written', async () => {
    const name = record(now - 8 * DAY)
    const files = make()
    await files.scan()
    await files.cleanup([])
    expect(left()).toEqual([name])
  })

  test('a manifest that names a file elsewhere deletes nothing', async () => {
    const outside = path.join(root, 'outside.mkv')
    fs.writeFileSync(outside, 'x')
    const entry = { startedAt: now - 30 * DAY, modifiedAt: now - 30 * DAY, size: 1, unchangedSince: 0 }
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ '../outside.mkv': entry }))
    const files = make()
    await scanned(files)
    await files.cleanup([])
    expect(fs.existsSync(outside)).toBe(true)
  })

  test('a folder that is a junction is refused, and its target survives', async () => {
    const elsewhere = path.join(root, 'elsewhere')
    fs.mkdirSync(elsewhere)
    const name = record(now - 30 * DAY, { dir: elsewhere })
    const files = make()
    record(now - 30 * DAY)
    await scanned(files)
    fs.rmSync(folder, { recursive: true })
    fs.symlinkSync(elsewhere, folder, 'junction')

    await files.cleanup([])
    await expect(files.scan()).rejects.toThrow('link')
    expect(fs.existsSync(path.join(elsewhere, name))).toBe(true)
  })

  test('opens only an unchanged recording', async () => {
    const name = record(now - DAY)
    const files = make()
    await files.scan()
    const [file] = files.list()
    await (await files.open(file)).close()
    fs.appendFileSync(path.join(folder, name), 'x')
    await expect(files.open(file)).rejects.toThrow('changed')
    await expect(files.open({ name: '../manifest.json', size: 1 })).rejects.toThrow('not a camera recording')
  })
})
