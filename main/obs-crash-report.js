// Turns an OBS crash file into one plain guess about the cause. Pure: text in,
// `{ kind, title, advice, signature }` out, or null when there is nothing to read.

const WINDOWS_MODULE = new RegExp(
  '^(ntdll|kernel32|kernelbase|ucrtbase|user32|win32u|gdi32|gdi32full|gdiplus|combase|ole32|oleaut32|rpcrt4'
  + '|shcore|shell32|shlwapi|advapi32|sechost|msvcrt|msvcp\\d+(_\\d+)?|vcruntime\\d+(_\\d+)?|concrt\\d+'
  + '|rtworkq|mfplat|mfcore|mf|audioses|audioeng|mmdevapi|winmm|winmmbase|wdmaud|msacm32|ksproxy|ksuser'
  + '|quartz|qcap|devenum|d3d9|d3d11|d3d12|d3d12core|d3d10warp|dxgi|d2d1|dwrite|dwmapi|dcomp|uxtheme'
  + '|directmanipulation|msctf|imm32|mswsock|ws2_32|crypt32|bcrypt|bcryptprimitives|ncrypt|wintrust'
  + '|setupapi|cfgmgr32|powrprof|version|dbghelp|wininet|winhttp|propsys|coremessaging'
  + '|textinputframework|msspellcheckingfacility)\\.(dll|ax|drv)$',
  'i',
);

// What OBS itself installs. A third-party plugin can also start with "obs-".
const OBS_MODULE = new RegExp(
  '^(obs64\\.exe|obs-browser-page\\.exe|(obs|libobs-[a-z0-9]+|w32-pthreads|(avcodec|avdevice|avfilter|avformat'
  + '|avutil|swresample|swscale|libx264)-\\d+|libcurl|librist|srt|zlib|lua\\d+|datachannel|qt6[a-z]+'
  + '|qwindows|qwindowsvistastyle|qmodernwindowsstyle|libcef'
  + '|obs-(browser|ffmpeg|outputs|scripting|websocket|frontend-api|x264|filters|transitions|text|vst'
  + '|webrtc|qsv11|nvenc|libfdk)|win-(capture|dshow|wasapi)|image-source|text-freetype2|rtmp-services'
  + '|coreaudio-encoder|vlc-video|frontend-tools|decklink[a-z-]*|aja[a-z-]*|nv-filters|enc-amf)\\.dll)$',
  'i',
);

const GPU_MODULE = /^(amdxx64|nvwgf2umx|nvlddmkm|igd[a-z0-9_]*)\.(dll|sys)$/i;
const BROWSER_MODULE = /^(libcef|obs-browser)\.dll$/i;
const AUDIO_FUNCTION = /(^|::)(process_audio|copy_audio_data|obs_source_output_audio|OnAudioData)$/;
const SIGNATURE_FRAMES = 6;
const REPEAT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `{ name, frames: [{ module, func }] }` for the thread marked (Crashed). */
function crashedThread(text) {
  const lines = String(text || '').split(/\r?\n/);
  const at = lines.findIndex((line) => /^Thread [0-9A-F]+:.*\(Crashed\)\s*$/i.test(line));
  if (at < 0) return null;
  const frames = [];
  for (let i = at + 1; i < lines.length && lines[i].trim(); i += 1) {
    // Stack, EIP and four arguments, then `module!symbol+0x1f`.
    const row = /^(?:[0-9A-F]+\s+){6}([^!]+)!(.*?)\s*$/i.exec(lines[i]);
    if (!row) continue;
    const symbol = row[2].replace(/\+0x[0-9a-f]+$/i, '');
    frames.push({ module: row[1].trim(), func: /^0x[0-9a-f]+$/i.test(symbol) ? '' : symbol });
  }
  const name = lines[at].replace(/^Thread [0-9A-F]+:\s*/i, '').replace(/\s*\(Crashed\)\s*$/, '');
  return { name, frames };
}

const lower = (frame) => frame.module.toLowerCase();

function signatureOf(kind, frames) {
  const own = frames.filter((frame) => !WINDOWS_MODULE.test(frame.module));
  const parts = (own.length ? own : frames)
    .map((frame) => (frame.func ? `${lower(frame)}!${frame.func}` : lower(frame)))
    .filter((part, i, all) => part !== all[i - 1]);
  return `${kind}:${parts.slice(0, SIGNATURE_FRAMES).join('|')}`;
}

function audioSource(frames) {
  if (frames.some((f) => lower(f) === 'win-wasapi.dll')) {
    return 'an audio capture source (mic, desktop or app audio)';
  }
  if (frames.some((f) => lower(f) === 'win-dshow.dll')) return "a capture card or webcam's audio";
  return 'an audio source';
}

function parseCrashReport(crashText, logTail = '') {
  const thread = crashedThread(crashText);
  const frames = thread ? thread.frames : [];
  // An encoder that ran out of memory can take OBS down on any thread.
  const outOfMemory = String(logTail || '').includes('AMF_OUT_OF_MEMORY')
    || frames.some((f) => lower(f) === 'obs.dll' && f.func === 'video_frame_init');
  if (outOfMemory) {
    return {
      kind: 'memory',
      title: 'Windows most likely ran out of memory.',
      advice: 'Close large apps, such as web browsers, before you stream.',
      signature: 'memory',
    };
  }
  if (frames.length === 0) return null;

  const report = (kind, title, advice) => ({ kind, title, advice, signature: signatureOf(kind, frames) });
  const top = frames.find((f) => !WINDOWS_MODULE.test(f.module));

  if (top && GPU_MODULE.test(top.module)) {
    return report('gpu-driver', 'It looks like the graphics driver caused it.',
      'Update or reinstall your graphics driver.');
  }
  if ((top && BROWSER_MODULE.test(top.module)) || /^Cr[A-Z]/.test(thread.name)) {
    return report('browser-source', 'It looks like a browser source or dock caused it.',
      'Remove browser sources and docks you do not need, and keep OBS up to date.');
  }
  const plugin = frames.find((f) => !WINDOWS_MODULE.test(f.module)
    && !OBS_MODULE.test(f.module) && !GPU_MODULE.test(f.module));
  if (plugin) {
    return report('plugin', `It may be ${plugin.module}, which is not part of OBS.`,
      `If ${plugin.module} belongs to a plugin, update or remove it.`);
  }
  if (frames.some((f) => lower(f) === 'win-wasapi.dll' || AUDIO_FUNCTION.test(f.func))) {
    return report('audio-source', `It looks like ${audioSource(frames)} caused it.`,
      'Look for an audio device that disconnects or changes format, and update its driver.');
  }
  return report('unknown', 'The cause is unknown.',
    'Keep the crash file. Deck will say if the same crash happens again.');
}

/** "This is the same crash as on 16 Nov." for a record that repeats within 30 days. */
function sameCrashNote(record, records) {
  const signature = record.explanation && record.explanation.signature;
  if (!signature) return null;
  const earlier = records
    .filter((other) => other.at < record.at && record.at - other.at <= REPEAT_WINDOW_MS
      && other.explanation && other.explanation.signature === signature)
    .sort((a, b) => b.at - a.at)[0];
  if (!earlier) return null;
  const date = new Date(earlier.at);
  return `This is the same crash as on ${date.getDate()} ${MONTHS[date.getMonth()]}.`;
}

module.exports = { parseCrashReport, sameCrashNote };
