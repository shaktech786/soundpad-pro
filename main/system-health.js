// Warns before OBS gets into trouble: Windows running out of commit memory (read
// here) and the stream problems the renderer sees over OBS WebSocket. It only
// ever shows a notification.

const childProcess = require('child_process');
const { listObsProcesses } = require('./obs-watchdog');

const POLL_MS = 15000;
const QUERY_TIMEOUT_MS = 10000;
const SAMPLES_TO_WARN = 3;
const WARN_AT = 0.85;
const WARN_AGAIN_AT = 0.93;
const REARM_BELOW = 0.8;
const GB = 1024 ** 3;

const ENABLED_KEY = 'stream-warnings-enabled';

const STREAM_MESSAGES = {
  encoder: 'OBS cannot keep up with encoding.',
  network: 'Your upload is struggling.',
  mic: 'Your mic has been silent for 3 minutes.',
};

const MEMORY_SCRIPT =
  '$m = Get-CimInstance Win32_PerfRawData_PerfOS_Memory -Property CommittedBytes,CommitLimit; ' +
  'ConvertTo-Json -Compress -InputObject @{committed=[int64]$m.CommittedBytes; limit=[int64]$m.CommitLimit}';

const APPS_SCRIPT =
  '$g = Get-Process | Where-Object { $_.Id -ne $PID } | Group-Object ProcessName | ForEach-Object { ' +
  '[pscustomobject]@{name=$_.Name; bytes=[int64]($_.Group | Measure-Object PrivateMemorySize64 -Sum).Sum; group=$_.Group} } | ' +
  'Sort-Object bytes -Descending | Select-Object -First 40; ' +
  '$a = @($g | ForEach-Object { [pscustomobject]@{name=$_.name; bytes=$_.bytes; ' +
  'description=($_.group | ForEach-Object { $_.Description } | Where-Object { $_ } | Select-Object -First 1)} }); ' +
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' +
  'ConvertTo-Json -Compress -InputObject $a; exit 0';

const OBS_AND_WINDOWS = new Set([
  'obs64', 'obs32', 'obs-ffmpeg-mux', 'obs-browser-page',
  'idle', 'system', 'registry', 'memory compression', 'secure system', 'smss', 'csrss', 'wininit', 'winlogon',
  'services', 'lsass', 'lsaiso', 'svchost', 'dwm', 'fontdrvhost', 'conhost', 'sihost', 'taskhostw', 'explorer',
  'runtimebroker', 'searchhost', 'searchindexer', 'startmenuexperiencehost', 'shellexperiencehost', 'ctfmon',
  'spoolsv', 'wmiprvse', 'audiodg', 'msmpeng', 'nissrv', 'mpdefendercoreservice', 'securityhealthservice',
  'dllhost', 'backgroundtaskhost', 'textinputhost', 'lockapp', 'applicationframehost', 'wudfhost',
]);

function powershellJson(script) {
  return new Promise((resolve) => {
    childProcess.execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: QUERY_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          resolve(JSON.parse(String(stdout).replace(/^\uFEFF/, '')));
        } catch {
          resolve(null);
        }
      },
    );
  });
}

async function readMemory() {
  const m = await powershellJson(MEMORY_SCRIPT);
  return m && m.committed > 0 && m.limit > 0 ? m : null;
}

async function listApps() {
  const apps = await powershellJson(APPS_SCRIPT);
  return Array.isArray(apps) ? apps : [];
}

function memoryMessage({ committed, limit }, apps, ownNames = []) {
  const own = ownNames.map((name) => name.toLowerCase());
  const largest = apps
    .filter(({ name }) => !OBS_AND_WINDOWS.has(name.toLowerCase()) && !own.includes(name.toLowerCase()))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 3)
    .map(({ name, description, bytes }) =>
      `${description || name.charAt(0).toUpperCase() + name.slice(1)} ${(bytes / GB).toFixed(1)} GB`);
  // The limit is RAM plus the page file, so gigabytes would read as more RAM than the PC has.
  const used = `Windows memory is ${Math.round((committed / limit) * 100)}% full (RAM plus its overflow space on disk).`;
  if (largest.length === 0) return `${used} Closing an app lowers the risk of OBS crashing.`;
  return `${used} Largest apps: ${largest.join(', ')}. Closing one lowers the risk of OBS crashing.`;
}

class SystemHealthMonitor {
  constructor({
    store,
    notify,
    // The crash watchdog's answer: a pid, null for no OBS, undefined when it is not watching.
    watchedObsPid = () => undefined,
    listProcesses = listObsProcesses,
    isAlive,
    queryMemory = readMemory,
    queryApps = listApps,
    ownNames = [],
    timers = {
      setInterval: (...args) => setInterval(...args),
      clearInterval: (id) => clearInterval(id),
    },
    platform = process.platform,
    logger = console,
  }) {
    Object.assign(this, {
      store, notify, watchedObsPid, listProcesses, isAlive, queryMemory, queryApps, ownNames, timers, platform, logger,
    });
    this._timer = null;
    this._busy = false;
    this._pid = null;
    this._streak = 0;
    this._armed = true;
    this._criticalArmed = true;
  }

  getSettings() {
    return { enabled: this.store.get(ENABLED_KEY) !== false };
  }

  setEnabled(enabled) {
    this.store.set(ENABLED_KEY, enabled === true);
    if (enabled === true) this.start();
    else this.stop();
    return this.getSettings();
  }

  reportStreamProblem(kind) {
    if (!this.getSettings().enabled || !Object.hasOwn(STREAM_MESSAGES, kind)) return;
    this.notify(STREAM_MESSAGES[kind]);
  }

  start() {
    if (this.platform !== 'win32' || !this.getSettings().enabled || this._timer) return;
    this._timer = this.timers.setInterval(() => this._tick(), POLL_MS);
  }

  stop() {
    if (this._timer) this.timers.clearInterval(this._timer);
    this._timer = null;
    this._streak = 0;
  }

  async _findObs() {
    const watched = this.watchedObsPid();
    if (watched !== undefined) return watched !== null;
    if (this._pid && this.isAlive && this.isAlive(this._pid)) return true;
    const processes = await this.listProcesses();
    this._pid = processes && processes.length > 0 ? processes[0].pid : null;
    return this._pid !== null;
  }

  async _tick() {
    if (this._busy) return;
    this._busy = true;
    const timer = this._timer;
    try {
      const running = await this._findObs();
      const memory = running ? await this.queryMemory() : null;
      if (timer !== this._timer) return;
      if (!memory) this._streak = 0;
      else if (this._shouldWarn(memory.committed / memory.limit)) {
        const apps = await this.queryApps();
        if (timer !== this._timer) return;
        this.notify(memoryMessage(memory, apps, this.ownNames));
      }
    } catch (err) {
      this.logger.error('[SystemHealth]', err && err.message ? err.message : err);
    } finally {
      this._busy = false;
    }
  }

  _shouldWarn(used) {
    if (used < REARM_BELOW) {
      this._armed = true;
      this._criticalArmed = true;
    }
    if (this._armed) {
      this._streak = used >= WARN_AT ? this._streak + 1 : 0;
      if (this._streak < SAMPLES_TO_WARN) return false;
      this._streak = 0;
      this._armed = false;
      this._criticalArmed = used < WARN_AGAIN_AT;
      return true;
    }
    if (!this._criticalArmed || used < WARN_AGAIN_AT) return false;
    this._criticalArmed = false;
    return true;
  }
}

module.exports = { SystemHealthMonitor, memoryMessage, readMemory, listApps, MEMORY_SCRIPT, APPS_SCRIPT };
