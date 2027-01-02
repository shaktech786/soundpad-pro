// @vitest-environment node
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { AddressInfo } from 'net'
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'

const { PreliveClient, API_KEY_STORE_KEY } = require('../main/prelive-client')
const { CameraFiles } = require('../main/camera-files')
const { CameraUploads } = require('../main/camera-uploads')

const HOUR = 60 * 60_000
const GB = 1024 ** 3
const KEY = 'prl_test_secret'
const pad = (n: number) => String(n).padStart(2, '0')
const iso = (t: number) => new Date(t).toISOString()

function recordingName(at: number) {
  const d = new Date(at)
  return `prelive-camera_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}.mkv`
}

let root: string
let folder: string
let now: number
let server: http.Server
let base: string
let prelive: FakePrelive
let uploads: any
const logger = { error: vi.fn() }

/** Prelive's camera API and the storage behind its presigned URLs. */
class FakePrelive {
  requests: { id: string; startAt: string; endAt: string; expiresAt: string }[] = []
  calls: string[] = []
  bodies: Record<string, any> = {}
  stored: Record<string, Buffer> = {}
  putHeaders: http.IncomingHttpHeaders[] = []
  fail: Record<string, number[]> = {}
  urlTtl = HOUR
  urls = 0
  onPut: ((name: string, req: http.IncomingMessage) => void) | null = null

  handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url!, base)
    const call = `${req.method} ${url.pathname}`
    this.calls.push(call)
    const failure = this.fail[call]?.shift()
    if (failure) {
      req.resume()
      req.on('end', () => res.writeHead(failure).end('{}'))
      return
    }
    if (req.method === 'PUT') this.onPut?.(path.basename(url.pathname), req)
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      if (req.method === 'PUT') {
        this.putHeaders.push(req.headers)
        this.stored[path.basename(url.pathname)] = body
        res.end()
        return
      }
      if (req.headers.authorization !== `Bearer ${KEY}`) return res.writeHead(401).end('{}')
      if (req.method === 'GET') return res.end(JSON.stringify({ data: { requests: this.requests } }))
      const json = JSON.parse(body.toString())
      this.bodies[call] = json
      if (!url.pathname.endsWith('/files')) return res.writeHead(202).end()
      this.urls += 1
      res.end(JSON.stringify({
        data: {
          uploads: json.files.map(({ name }: { name: string }) => ({
            name,
            url: `${base}/storage/${name}?signature=sekrit-${this.urls}`,
            headers: { 'content-type': 'video/x-matroska', 'x-amz-meta-test': 'yes' },
            expiresAt: iso(now + this.urlTtl),
          })),
        },
      }))
    })
    req.on('error', () => {})
  }

  puts() {
    return this.calls.filter((c) => c.startsWith('PUT')).map((c) => path.basename(c))
  }
}

function makeStore(initial: Record<string, any>) {
  const data = { ...initial }
  return { data, get: (k: string) => data[k], set: (k: string, v: any) => { data[k] = v }, delete: (k: string) => { delete data[k] } }
}

let store: ReturnType<typeof makeStore>
let notify: ReturnType<typeof vi.fn>
let isObsRunning: ReturnType<typeof vi.fn>
let free: number

function makeUploads({ bytesPerSec = 1e9, maxTotalBytes = 60 * GB, obsCheckMs = 60_000 } = {}) {
  const client = new PreliveClient({
    store,
    logger,
    cameraUrl: `${base}/api/v1/camera/requests`,
    uploadBytesPerSec: bytesPerSec,
  })
  const files = new CameraFiles({
    folder, manifestPath: path.join(root, 'manifest.json'), now: () => now, maxTotalBytes,
  })
  return new CameraUploads({
    store, client, files, notify, isObsRunning, freeBytes: async () => free, now: () => now, obsCheckMs, logger,
  })
}

/** OBS rolls files at the keyframe after 60 seconds, so never exactly on it. */
function recordStream(startedAt: number, count: number, size = 1000) {
  return Array.from({ length: count }, (_, i) => {
    const at = startedAt + i * 61_000
    const name = recordingName(at)
    fs.writeFileSync(path.join(folder, name), Buffer.alloc(size, i + 1))
    fs.utimesSync(path.join(folder, name), new Date(at + 61_000), new Date(at + 61_000))
    return name
  })
}

const ask = (id: string, startAt: number, endAt: number) =>
  prelive.requests.push({ id, startAt: iso(startAt), endAt: iso(endAt), expiresAt: iso(now + 48 * HOUR) })

/** A pass only trusts files that did not change between two looks. */
async function passes(u = uploads) {
  await u.run()
  now += 16_000
  await u.run()
}

const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error('not yet') }, { timeout: 5000 })

beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'camera-uploads-')))
  folder = path.join(root, 'Prelive Camera')
  fs.mkdirSync(folder)
  now = new Date(2027, 0, 20, 12, 0, 0).getTime()
  prelive = new FakePrelive()
  server = http.createServer((req, res) => prelive.handle(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  store = makeStore({ [API_KEY_STORE_KEY]: KEY, 'camera-recording': { enabled: true } })
  notify = vi.fn()
  isObsRunning = vi.fn(async () => false)
  free = 500 * GB
  logger.error.mockClear()
  uploads = makeUploads()
  uploads.reportObs('idle')
})
afterEach(async () => {
  uploads.stop()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  fs.rmSync(root, { recursive: true, force: true })
})

describe('answering a request', () => {
  test('sends only the files that overlap it, byte for byte, then completes it once', async () => {
    const stream = now - 3 * HOUR
    const names = recordStream(stream, 6)
    ask('r1', stream + 2 * 61_000 + 20_000, stream + 3 * 61_000 + 20_000)
    await passes()

    expect(Object.keys(prelive.stored)).toEqual([names[2], names[3]])
    expect(prelive.stored[names[2]]).toEqual(fs.readFileSync(path.join(folder, names[2])))
    expect(prelive.bodies['POST /api/v1/camera/requests/r1/files'].files[0]).toEqual({
      name: names[2], startedAt: iso(stream + 2 * 61_000), durationSec: 61, sizeBytes: 1000,
    })
    expect(prelive.bodies['POST /api/v1/camera/requests/r1/complete']).toEqual({ files: [names[2], names[3]] })

    const before = prelive.calls.length
    await uploads.run()
    expect(prelive.calls.slice(before)).toEqual(['GET /api/v1/camera/requests'])
  })

  test('sends the headers Prelive gave, a length, and not the API key', async () => {
    recordStream(now - 3 * HOUR, 1)
    ask('r1', now - 3 * HOUR, now - 3 * HOUR + 30_000)
    await passes()
    expect(prelive.putHeaders[0]).toMatchObject({
      'content-type': 'video/x-matroska', 'x-amz-meta-test': 'yes', 'content-length': '1000',
    })
    expect(prelive.putHeaders[0]).not.toHaveProperty('authorization')
    expect(prelive.putHeaders[0]).not.toHaveProperty('transfer-encoding')
  })

  test('sends at most 10 files, those covering most of the range', async () => {
    const stream = now - 3 * HOUR
    const names = recordStream(stream, 14)
    ask('r1', stream + 61_000 + 55_000, stream + 11 * 61_000 + 30_000)
    await passes()
    expect(Object.keys(prelive.stored)).toEqual(names.slice(2, 12))
  })

  test.each([
    ['no_files', () => {}],
    ['not_recorded', () => { recordStream(now - 30 * HOUR, 1) }],
  ])('says %s when nothing local overlaps', async (reason, prepare) => {
    prepare()
    ask('r1', now - 3 * HOUR, now - 3 * HOUR + 60_000)
    await passes()
    expect(prelive.bodies['POST /api/v1/camera/requests/r1/unavailable']).toEqual({ reason })
    expect(prelive.calls.filter((c) => c.endsWith('/unavailable'))).toHaveLength(1)
  })

  test('says deleted for a recording that is gone', async () => {
    const [name] = recordStream(now - 3 * HOUR, 1)
    await uploads.run()
    fs.unlinkSync(path.join(folder, name))
    ask('r1', now - 3 * HOUR, now - 3 * HOUR + 30_000)
    await passes()
    expect(prelive.bodies['POST /api/v1/camera/requests/r1/unavailable']).toEqual({ reason: 'deleted' })
  })

  test('waits for a file that is still growing', async () => {
    const [name] = recordStream(now - 60_000, 1)
    ask('r1', now - 60_000, now - 30_000)
    await uploads.run()
    fs.appendFileSync(path.join(folder, name), 'more')
    now += 16_000
    await uploads.run()
    expect(prelive.calls).toEqual(['GET /api/v1/camera/requests', 'GET /api/v1/camera/requests'])
    now += 16_000
    await uploads.run()
    expect(prelive.stored[name]).toHaveLength(1004)
  })
})

describe('only when OBS is idle or closed', () => {
  test.each(['live', 'unknown'])('does nothing while OBS is %s', async (activity) => {
    recordStream(now - 3 * HOUR, 1)
    uploads.reportObs(activity)
    await passes()
    expect(prelive.calls).toEqual([])
  })

  test.each([[false, true], [true, false], [null, false]])(
    'without a connection, OBS running %s means uploading %s', async (running, works) => {
      uploads.reportObs('offline')
      isObsRunning.mockResolvedValue(running)
      await uploads.run()
      expect(prelive.calls.length > 0).toBe(works)
    })

  test('a stream that starts aborts the running upload, which starts over later', async () => {
    uploads = makeUploads({ bytesPerSec: 2_000_000 })
    uploads.reportObs('idle')
    const [name] = recordStream(now - 3 * HOUR, 1, 4_000_000)
    ask('r1', now - 3 * HOUR, now - 3 * HOUR + 30_000)
    let aborted = false
    prelive.onPut = (_name, req) => {
      req.on('close', () => { aborted ||= !req.complete })
      uploads.reportObs('live')
    }
    await passes()
    await until(() => aborted)
    expect(prelive.stored).toEqual({})
    expect(uploads.status()).toMatchObject({ uploading: null, problem: null })

    const before = prelive.calls.length
    now += HOUR
    await uploads.tick()
    expect(prelive.calls).toHaveLength(before)

    prelive.onPut = null
    uploads.reportObs('idle')
    now += 30_000
    await uploads.tick()
    expect(prelive.stored[name]).toHaveLength(4_000_000)
  }, 20_000)

  test('an OBS that opens without a connection also stops the upload', async () => {
    uploads = makeUploads({ bytesPerSec: 1_000_000, obsCheckMs: 20 })
    recordStream(now - 3 * HOUR, 1, 4_000_000)
    ask('r1', now - 3 * HOUR, now - 3 * HOUR + 30_000)
    prelive.onPut = () => isObsRunning.mockResolvedValue(true)
    await passes()
    expect(prelive.puts()).toHaveLength(1)
    expect(prelive.stored).toEqual({})
  })
})

describe('when something fails', () => {
  test('a refused URL is replaced with a fresh one', async () => {
    const [name] = recordStream(now - 3 * HOUR, 1)
    ask('r1', now - 3 * HOUR, now - 3 * HOUR + 30_000)
    prelive.fail[`PUT /storage/${name}`] = [403]
    await passes()
    expect(prelive.urls).toBe(2)
    expect(prelive.stored[name]).toHaveLength(1000)
  })

  test('a URL that already expired is not used', async () => {
    recordStream(now - 3 * HOUR, 1)
    ask('r1', now - 3 * HOUR, now - 3 * HOUR + 30_000)
    prelive.urlTtl = -1
    await passes()
    expect(prelive.puts()).toEqual([])
    expect(prelive.urls).toBe(3)
    prelive.urlTtl = HOUR
    now += 60_000
    await uploads.run()
    expect(prelive.puts()).toHaveLength(1)
  })

  test.each([401, 403])('HTTP %i asks for a new key and leaves the other features alone', async (code) => {
    prelive.fail['GET /api/v1/camera/requests'] = [code]
    const before = uploads.client.getStatus()
    await uploads.run()
    expect(uploads.status().problem).toBe('scope')
    expect(uploads.client.getStatus()).toEqual(before)
    expect(uploads.client.hasApiKey()).toBe(true)

    uploads.keyChanged()
    await uploads.tick()
    expect(uploads.status().problem).toBeNull()
  })

  test('no key means no request', async () => {
    store.delete(API_KEY_STORE_KEY)
    await uploads.run()
    expect(prelive.calls).toEqual([])
    expect(uploads.status().problem).toBe('key')
  })

  test.each([404, 410])('HTTP %i drops that request and goes on with the next', async (code) => {
    const names = recordStream(now - 3 * HOUR, 5)
    ask('gone', now - 3 * HOUR, now - 3 * HOUR + 10_000)
    ask('r2', now - 3 * HOUR + 3 * 61_000 + 20_000, now - 3 * HOUR + 3 * 61_000 + 30_000)
    prelive.fail['POST /api/v1/camera/requests/gone/files'] = [code]
    await passes()
    expect(Object.keys(prelive.stored)).toEqual([names[3]])
    expect(store.data['camera-uploads'].requests).not.toHaveProperty('gone')
  })

  test('a server error is retried later and later', async () => {
    recordStream(now - 3 * HOUR, 1)
    ask('r1', now - 3 * HOUR, now - 3 * HOUR + 30_000)
    const call = 'POST /api/v1/camera/requests/r1/files'
    prelive.fail[call] = [500, 500]
    const tries = () => prelive.calls.filter((c) => c === call).length
    await passes()
    expect(tries()).toBe(1)
    now += 31_000
    await uploads.tick()
    expect(tries()).toBe(2)
    now += 31_000
    await uploads.tick()
    expect(tries()).toBe(2)
    now += 30_000
    await uploads.tick()
    expect(tries()).toBe(3)
    expect(Object.keys(prelive.stored)).toHaveLength(1)
  })

  test('an unreachable Prelive is reported and tried again', async () => {
    const good = uploads.client._cameraUrl
    uploads.client._cameraUrl = 'http://127.0.0.1:1/api'
    await uploads.run()
    expect(uploads.status().problem).toBe('offline')
    uploads.client._cameraUrl = good
    now += 31_000
    await uploads.tick()
    expect(uploads.status().problem).toBeNull()
  })

  test('a restart midway sends only what is missing', async () => {
    const stream = now - 3 * HOUR
    const names = recordStream(stream, 3)
    ask('r1', stream, stream + 2 * 61_000 + 30_000)
    prelive.fail[`PUT /storage/${names[1]}`] = [500]
    await passes()
    expect(Object.keys(prelive.stored)).toEqual([names[0]])
    uploads.stop()

    uploads = makeUploads()
    uploads.reportObs('idle')
    now += 60_000
    await uploads.run()
    expect(prelive.puts().filter((n) => n === names[0])).toHaveLength(1)
    expect(prelive.bodies['POST /api/v1/camera/requests/r1/complete']).toEqual({ files: names })
  })

  test('neither the key nor a presigned URL is logged or saved', async () => {
    const [name] = recordStream(now - 3 * HOUR, 1)
    ask('r1', now - 3 * HOUR, now - 3 * HOUR + 30_000)
    prelive.fail[`PUT /storage/${name}`] = [500]
    await passes()
    expect(logger.error).toHaveBeenCalled()
    const { [API_KEY_STORE_KEY]: _key, ...saved } = store.data
    const seen = JSON.stringify([logger.error.mock.calls, saved, uploads.status()])
    expect(seen).not.toContain(KEY)
    expect(seen).not.toContain('sekrit')
  })
})

describe('the switch', () => {
  test('is off by default, and off means no request and no process check', async () => {
    store.delete('camera-recording')
    uploads.reportObs('offline')
    expect(uploads.status().enabled).toBe(false)
    now += 24 * HOUR
    await uploads.tick()
    await uploads.run()
    expect(prelive.calls).toEqual([])
    expect(isObsRunning).not.toHaveBeenCalled()
  })

  test('turning it off stops the running upload', async () => {
    uploads = makeUploads({ bytesPerSec: 1_000_000 })
    uploads.reportObs('idle')
    recordStream(now - 3 * HOUR, 1, 4_000_000)
    ask('r1', now - 3 * HOUR, now - 3 * HOUR + 30_000)
    prelive.onPut = () => uploads.setSettings({ enabled: false })
    await passes()
    const calls = prelive.calls.length
    now += HOUR
    await uploads.tick()
    expect(prelive.stored).toEqual({})
    expect(prelive.calls).toHaveLength(calls)
  })
})

describe('how often Prelive is asked', () => {
  const polls = async (minutes: number) => {
    const before = prelive.calls.length
    for (let i = 0; i < minutes * 2; i += 1) {
      now += 30_000
      await uploads.tick()
    }
    return prelive.calls.length - before
  }

  test('every few minutes after a stream, slowly otherwise', async () => {
    await uploads.run()
    expect(await polls(60)).toBe(2)
    uploads.reportObs('live')
    expect(await polls(60)).toBe(0)
    uploads.reportObs('idle')
    expect(await polls(60)).toBeGreaterThanOrEqual(15)
    await polls(150)
    expect(await polls(60)).toBe(2)
  })
})

describe('disk space', () => {
  test('warns once when it runs low, also during a stream', async () => {
    uploads.reportObs('live')
    free = 8.5 * GB
    for (let i = 0; i < 3; i += 1) {
      await uploads.tick()
      now += 61_000
    }
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0]).toContain('8 GB')
    expect(uploads.status().lowDisk).toBe(true)
    free = 100 * GB
    await uploads.tick()
    expect(uploads.status().lowDisk).toBe(false)
  })

  test('cleanup spares an open request and never runs during a stream', async () => {
    uploads = makeUploads({ maxTotalBytes: 0 })
    const names = recordStream(now - 3 * HOUR, 4)
    ask('r1', now - 3 * HOUR, now - 3 * HOUR + 10_000)
    prelive.fail['POST /api/v1/camera/requests/r1/files'] = [500]
    uploads.reportObs('live')
    await passes()
    expect(fs.readdirSync(folder)).toHaveLength(4)
    uploads.reportObs('idle')
    await passes()
    expect(fs.readdirSync(folder)).toEqual([names[0]])
  })
})
