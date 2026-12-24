// @vitest-environment node
import { describe, test, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

const requireCjs = createRequire(__filename)
const { parseCrashReport, sameCrashNote } = requireCjs('../main/obs-crash-report.js')

// Header and crashed thread of real crash files from the streaming PC.
const real = (date: string) =>
  fs.readFileSync(path.resolve(__dirname, 'fixtures', 'obs-crashes', `${date}.txt`), 'utf8')

// The error OBS logged on 2026-11-16, five seconds before it died.
const AMF_LOG = [
  "21:33:07.412: [texture-amf-h264: 'advanced_video_stream'] amf_encode_tex: QueryOutput failed: AMF_OUT_OF_MEMORY",
  "21:33:07.413: Encoder error, disconnecting",
].join('\r\n')
const QUIET_LOG = "21:35:21.628: User added source 'Livesplit' (window_capture) to scene 'GS ANY GAME'"

const frame = (location: string) => `${'0000009E0D6FF5D0 '.repeat(6)}${location}`
const crash = (frames: string[], thread = '') => [
  'Unhandled exception: c0000005',
  '',
  'Thread 1: some other thread',
  'Stack            EIP',
  frame('obs.dll!video_frame_init+0x1'),
  '',
  `Thread 2: ${thread}${thread ? ' ' : ''}(Crashed)`,
  'Stack            EIP              Arg0             Arg1             Arg2             Arg3             Address',
  ...frames.map(frame),
  '',
].join('\r\n')

describe('the four real crashes', () => {
  test('30 Jul: a browser source or dock', () => {
    const report = parseCrashReport(real('2026-07-30'), QUIET_LOG)
    expect(report.kind).toBe('browser-source')
    expect(report.title).toBe('It looks like a browser source or dock caused it.')
  })

  test.each(['2026-09-21', '2026-11-16'])('%s: out of memory, even without the log', (date) => {
    expect(parseCrashReport(real(date), '').kind).toBe('memory')
  })

  test('23 Dec: an audio capture source, without claiming which one', () => {
    const report = parseCrashReport(real('2026-12-23'), QUIET_LOG)
    expect(report.kind).toBe('audio-source')
    expect(report.title).toBe('It looks like an audio capture source (mic, desktop or app audio) caused it.')
  })

  test('the two memory crashes share a signature, the others do not', () => {
    const of = (date: string) => parseCrashReport(real(date), '').signature
    expect(of('2026-09-21')).toBe(of('2026-11-16'))
    expect(new Set([of('2026-07-30'), of('2026-09-21'), of('2026-12-23')]).size).toBe(3)
  })
})

describe('the other kinds', () => {
  test('an encoder out of memory in the log outweighs whichever thread died', () => {
    expect(parseCrashReport(real('2026-12-23'), AMF_LOG).kind).toBe('memory')
  })

  test('only the crashed thread counts', () => {
    expect(parseCrashReport(crash(['ntdll.dll!0x7ff', 'obs.dll!something+0x1'])).kind).toBe('unknown')
  })

  test.each(['amdxx64.dll', 'nvwgf2umx.dll', 'nvlddmkm.sys', 'igd10iumd64.dll'])(
    'graphics driver at the top: %s', (module) => {
      const report = parseCrashReport(crash(['ntdll.dll!0x7ff', `${module}!0x7ff`, 'obs.dll!gs_flush+0x2']))
      expect(report.kind).toBe('gpu-driver')
    })

  test('a plugin is named', () => {
    const report = parseCrashReport(crash([
      'obs.dll!obs_encoder_initialize+0x1', 'obs-ffmpeg.dll!x+0x1', 'source-record.dll!0x7ff',
    ]))
    expect(report.kind).toBe('plugin')
    expect(report.title).toBe('It may be source-record.dll, which is not part of OBS.')
  })

  test('a third-party plugin that starts with obs- is still a plugin', () => {
    expect(parseCrashReport(crash(['obs-multi-rtmp.dll!0x7ff'])).kind).toBe('plugin')
  })

  test('says it does not know', () => {
    const report = parseCrashReport(crash(['w32-pthreads.dll!pthread_mutex_unlock+0x27', 'obs.dll!remove_connection+0x1']))
    expect(report.kind).toBe('unknown')
    expect(report.title).toBe('The cause is unknown.')
  })

  test.each(['', 'Unhandled exception: c0000005', '\u0000garbage'])('nothing to read: %j', (text) => {
    expect(parseCrashReport(text, QUIET_LOG)).toBeNull()
  })
})

describe('the same crash again', () => {
  const at = (month: number, day: number) => new Date(2026, month, day, 21, 0).getTime()
  const record = (time: number, signature: string) => ({ at: time, explanation: { signature } })

  test('names the latest earlier date within 30 days', () => {
    const records = [record(at(10, 1), 'memory'), record(at(10, 16), 'memory'), record(at(10, 20), 'x')]
    expect(sameCrashNote(record(at(11, 10), 'memory'), records)).toBe('This is the same crash as on 16 Nov.')
  })

  test('says nothing after 30 days, for a different crash, or for itself', () => {
    const now = record(at(11, 23), 'memory')
    expect(sameCrashNote(now, [record(at(10, 16), 'memory'), record(at(11, 20), 'other'), now])).toBeNull()
  })
})
