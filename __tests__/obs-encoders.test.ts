// @vitest-environment node
import fs from 'fs'
import os from 'os'
import path from 'path'
import { test, expect, beforeEach, afterEach } from 'vitest'

const { findHardwareEncoder } = require('../main/obs-encoders')

let config: string
beforeEach(() => {
  config = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-config-'))
  fs.mkdirSync(path.join(config, 'logs'))
})
afterEach(() => fs.rmSync(config, { recursive: true, force: true }))

const log = (encoders: string[]) =>
  [
    'OBS 31.0.3 (64-bit, windows)',
    '---------------------------------',
    'Available Encoders:',
    '  Video Encoders:',
    ...encoders.map((id) => `\t- ${id} (Some name)`),
    '  Audio Encoders:',
    '\t- ffmpeg_aac (FFmpeg AAC)',
    '==== Startup complete ====',
    '',
  ].map((line) => `12:00:00.123: ${line}`).join('\r\n')

const write = (name: string, text: string) => fs.writeFileSync(path.join(config, 'logs', name), text)

test.each([
  [['ffmpeg_svt_av1', 'obs_nvenc_av1_tex', 'obs_nvenc_h264_tex', 'obs_x264', 'obs_qsv11_v2'], 'obs_nvenc_h264_tex'],
  [['obs_x264', 'h264_texture_amf', 'h265_texture_amf'], 'h264_texture_amf'],
  [['obs_x264', 'obs_qsv11_v2'], 'obs_qsv11_v2'],
])('uses a hardware H.264 encoder from %j', async (encoders, encoder) => {
  write('2027-01-01 10-00-00.txt', log(encoders))
  expect(await findHardwareEncoder(config)).toEqual({ listed: true, encoder })
})

test('never falls back to software', async () => {
  write('2027-01-01 10-00-00.txt', log(['obs_x264', 'ffmpeg_svt_av1', 'obs_nvenc_hevc_tex']))
  expect(await findHardwareEncoder(config)).toEqual({ listed: true, encoder: null })
})

test('reads the newest log', async () => {
  write('2027-01-01 10-00-00.txt', log(['obs_nvenc_h264_tex']))
  write('2027-01-02 10-00-00.txt', log(['h264_texture_amf']))
  expect((await findHardwareEncoder(config)).encoder).toBe('h264_texture_amf')
})

test('says so when there is no list to read', async () => {
  expect(await findHardwareEncoder(config)).toEqual({ listed: false, encoder: null })
  write('2027-01-01 10-00-00.txt', 'OBS 27 wrote no encoder list')
  expect(await findHardwareEncoder(config)).toEqual({ listed: false, encoder: null })
  expect(await findHardwareEncoder(path.join(config, 'missing'))).toEqual({ listed: false, encoder: null })
})
