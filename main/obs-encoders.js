// obs-websocket cannot list encoders, but OBS writes the list into its log at
// every start.

const fs = require('fs/promises');
const path = require('path');

// Best first. H.264 only, and never a software encoder.
const HARDWARE_H264 = [
  'obs_nvenc_h264_tex',
  'jim_nvenc',
  'ffmpeg_nvenc',
  'h264_texture_amf',
  'obs_qsv11_v2',
];

const LOG_NAME = /^\d{4}-\d\d-\d\d \d\d-\d\d-\d\d\.txt$/;
// The list is written at startup, and a long stream's log can be huge.
const READ_BYTES = 1024 * 1024;

/** Video encoder ids from an OBS log, or null when the log has no list. */
function parseVideoEncoders(log) {
  const section = /Available Encoders:[^\n]*\n[^\n]*Video Encoders:[^\n]*\n((?:[^\n]*\t- [^\n]*\n)*)/.exec(log);
  if (!section) return null;
  return [...section[1].matchAll(/\t- (\S+)/g)].map((m) => m[1]);
}

/** `{ listed, encoder }`: whether OBS's list could be read, and the encoder to use. */
async function findHardwareEncoder(obsConfigDir) {
  const logs = path.join(obsConfigDir, 'logs');
  let handle;
  try {
    const newest = (await fs.readdir(logs)).filter((name) => LOG_NAME.test(name)).sort().pop();
    if (!newest) return { listed: false, encoder: null };
    handle = await fs.open(path.join(logs, newest), 'r');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(READ_BYTES), 0, READ_BYTES, 0);
    const available = parseVideoEncoders(buffer.toString('utf8', 0, bytesRead));
    if (!available) return { listed: false, encoder: null };
    return { listed: true, encoder: HARDWARE_H264.find((id) => available.includes(id)) || null };
  } catch {
    return { listed: false, encoder: null };
  } finally {
    await handle?.close();
  }
}

module.exports = { findHardwareEncoder, parseVideoEncoders };
