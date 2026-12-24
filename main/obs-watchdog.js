// Reopens OBS after a crash that happened while it was streaming. Going live puts
// a camera and microphone on air, so every doubtful case ends in doing nothing.

const path = require('path');
const nodeFs = require('fs');
const childProcess = require('child_process');
const { parseCrashReport, sameCrashNote } = require('./obs-crash-report');

const POLL_MS = 3000;
// With no OBS to watch, finding one costs a PowerShell start; a known pid is
// checked for free on every tick.
const DISCOVER_EVERY_TICKS = 5;
const CRASH_FILE_WAIT_MS = 15000;
const COUNTDOWN_SECONDS = 10;
const RELAUNCH_WINDOW_MS = 15 * 60 * 1000;
const MAX_RELAUNCHES = 2;
const VERIFY_MS = 60000;
// Older than this and the streamer has had time to decide the stream is over.
const STALE_CRASH_MS = 2 * 60 * 1000;
const STALE_SIGHTING_MS = 60000;
const RUN_FILE_SLACK_MS = 5000;
const RUN_FILE_WINDOW_MS = 5 * 60 * 1000;
const MAX_RECORDS = 20;
const RECENT_CRASHES = 5;
// The encoder errors that matter are the last thing a crashed run logged.
const LOG_TAIL_CHARS = 60000;

const ENABLED_KEY = 'obs-watchdog-enabled';
const RECORDS_KEY = 'obs-watchdog-crashes';

const MESSAGES = {
  dialog: 'OBS crashed. Close its error window and Deck will reopen it.',
  unsure: 'OBS closed while streaming. Deck could not tell whether it crashed, so it did not reopen it.',
  stale: 'OBS crashed a while ago. Reopen it yourself when ready.',
  limit: 'OBS crashed again. Reopen it yourself when ready.',
  failed: 'Deck could not reopen OBS. Reopen it yourself.',
  streaming: 'OBS is back and streaming.',
  notStreaming: 'OBS was reopened but is not streaming. Check OBS.',
};

const LIST_SCRIPT =
  '$p = @(Get-Process -Name obs64 -ErrorAction SilentlyContinue | Select-Object Id,Path,' +
  "@{n='StartedAt';e={try{[int64](($_.StartTime.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds)}catch{$null}}}); " +
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' +
  'ConvertTo-Json -Compress -InputObject $p; exit 0';

/** `[{ pid, path, startedAt }]`, or null when Windows gave no usable answer. */
function parseObsProcesses(stdout) {
  let rows;
  try {
    rows = JSON.parse(String(stdout || '').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  return rows
    .filter((row) => row && Number.isInteger(row.Id))
    .map((row) => ({
      pid: row.Id,
      path: typeof row.Path === 'string' && row.Path ? row.Path : null,
      startedAt: Number.isFinite(row.StartedAt) ? row.StartedAt : null,
    }));
}

function listObsProcesses() {
  return new Promise((resolve) => {
    childProcess.execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', LIST_SCRIPT],
      { timeout: 8000, windowsHide: true },
      (err, stdout) => resolve(err ? null : parseObsProcesses(stdout)),
    );
  });
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Local time of an OBS log or crash file, from its `YYYY-MM-DD HH-MM-SS.txt` name. */
function fileNameTime(name) {
  const m = /(\d{4})-(\d\d)-(\d\d) (\d\d)-(\d\d)-(\d\d)\.txt$/.exec(name);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

function readLogFacts(text) {
  const start = text.lastIndexOf('==== Streaming Start');
  const stop = text.lastIndexOf('==== Streaming Stop');
  const version = /: OBS (\d+\.\d+(?:\.\d+)?)/.exec(text);
  return {
    // The user asked OBS to close, or it closed all the way.
    quit: text.includes('==== Shutting down') || text.includes('Number of memory leaks'),
    started: start > stop,
    stopped: stop > start,
    version: version ? version[1] : null,
  };
}

class ObsWatchdog {
  constructor({
    store,
    configDir,
    showCountdown,
    notify,
    explain = parseCrashReport,
    listProcesses = listObsProcesses,
    isAlive = isProcessAlive,
    fs = nodeFs,
    spawn = childProcess.spawn,
    now = Date.now,
    timers = {
      setInterval: (...args) => setInterval(...args),
      clearInterval: (id) => clearInterval(id),
      setTimeout: (...args) => setTimeout(...args),
      clearTimeout: (id) => clearTimeout(id),
    },
    platform = process.platform,
    logger = console,
  }) {
    Object.assign(this, {
      store, configDir, showCountdown, notify, explain, listProcesses, isAlive, fs, spawn, now, timers, platform, logger,
    });
    this._timer = null;
    this._busy = false;
    this._report = null;
    this._reset();
  }

  _reset() {
    this._run = null;
    this._gone = null;
    this._countdown = null;
    this._verify = null;
    this._idleTicks = 0;
  }

  getSettings() {
    return { supported: this.platform === 'win32', enabled: this.store.get(ENABLED_KEY) !== false };
  }

  setEnabled(enabled) {
    this.store.set(ENABLED_KEY, enabled === true);
    if (enabled === true) this.start();
    else this.stop();
    return this.getSettings();
  }

  getCrashRecords() {
    return this.store.get(RECORDS_KEY) || [];
  }

  /** A pid, null when OBS is not running, undefined when nothing is watching. */
  runningPid() {
    if (!this._timer) return undefined;
    return this._run && this.isAlive(this._run.pid) ? this._run.pid : null;
  }

  /** Newest first, each with its explanation when the crash file can be read. */
  getRecentCrashes() {
    const records = this.getCrashRecords().map((record) => {
      const explanation = record.explanation || this._explain(record.crashFile);
      return explanation ? { ...record, explanation } : record;
    });
    return [...records].sort((a, b) => b.at - a.at).slice(0, RECENT_CRASHES).map((record) => ({
      at: record.at,
      crashFile: record.crashFile,
      title: record.explanation ? record.explanation.title : null,
      advice: record.explanation ? record.explanation.advice : null,
      repeat: sameCrashNote(record, records),
    }));
  }

  /** Only a crash file this watchdog recorded can be opened. */
  crashFilePath(name) {
    if (!name || !this.getCrashRecords().some((record) => record.crashFile === name)) return null;
    return path.join(this.configDir, 'crashes', name);
  }

  /** OBS WebSocket's view of the stream, pushed up by the renderer. */
  reportStreaming(streaming) {
    this._report = { streaming, at: this.now() };
  }

  start() {
    const { supported, enabled } = this.getSettings();
    if (!supported || !enabled || this._timer) return;
    this._timer = this.timers.setInterval(() => this._tick(), POLL_MS);
    this._tick();
  }

  stop() {
    if (this._timer) this.timers.clearInterval(this._timer);
    this._timer = null;
    this.cancel();
    this._reset();
  }

  cancel() {
    const countdown = this._countdown;
    if (!countdown) return;
    this._endCountdown(countdown, 'cancelled', 'none');
  }

  async _tick() {
    if (this._busy) return;
    this._busy = true;
    try {
      await this._observe();
    } catch (err) {
      this.logger.error('[ObsWatchdog]', err && err.message ? err.message : err);
    } finally {
      this._busy = false;
    }
  }

  async _observe() {
    if (this._run && !this._gone && this.isAlive(this._run.pid)) {
      this._run.lastSeenAt = this.now();
      this._watchForCrashDialog();
      this._checkRelaunch();
      return;
    }
    const idle = !this._run && !this._gone && !this._countdown && !this._verify;
    if (idle && this._idleTicks++ % DISCOVER_EVERY_TICKS !== 0) return;

    const timer = this._timer;
    const processes = await this.listProcesses();
    if (!processes || timer !== this._timer) return;

    if (this._run && !processes.some((p) => p.pid === this._run.pid)) {
      this._gone = { run: this._run, at: this.now() };
      this._run = null;
    }
    if (this._gone) this._decide(processes);
    if (!this._run && processes.length > 0) {
      this._run = { ...processes[0], lastSeenAt: this.now(), dialogNotified: false };
      if (this._countdown) this._endCountdown(this._countdown, 'reopened-by-user', 'none');
    }
    this._checkRelaunch();
  }

  _watchForCrashDialog() {
    const run = this._run;
    if (run.dialogNotified || !run.startedAt || !this._findCrashFile(run)) return;
    run.dialogNotified = true;
    if (this._wasStreaming(run, this._readRunLog(run))) this.notify(MESSAGES.dialog);
  }

  _list(dir) {
    try {
      return this.fs.readdirSync(path.join(this.configDir, dir));
    } catch {
      return [];
    }
  }

  _readRunLog(run) {
    if (!run.startedAt) return null;
    const name = this._list('logs')
      .map((file) => ({ file, time: fileNameTime(file) }))
      .filter(({ time }) => time !== null
        && time >= run.startedAt - RUN_FILE_SLACK_MS
        && time <= run.startedAt + RUN_FILE_WINDOW_MS)
      .sort((a, b) => a.time - b.time)[0];
    if (!name) return null;
    try {
      return readLogFacts(String(this.fs.readFileSync(path.join(this.configDir, 'logs', name.file), 'utf8')));
    } catch {
      return null;
    }
  }

  _findCrashFile(run) {
    return this._list('crashes')
      .map((file) => ({ file, time: fileNameTime(file) }))
      .filter(({ time }) => time !== null && time >= run.startedAt - 1000)
      .sort((a, b) => b.time - a.time)[0] || null;
  }

  _explain(crashFile) {
    if (!crashFile) return null;
    try {
      const read = (dir, file) => String(this.fs.readFileSync(path.join(this.configDir, dir, file), 'utf8'));
      return this.explain(read('crashes', crashFile), this._logTailBefore(fileNameTime(crashFile), read));
    } catch (err) {
      this.logger.error('[ObsWatchdog] could not explain the crash:', err.message);
      return null;
    }
  }

  _logTailBefore(time, read) {
    try {
      const log = this._list('logs')
        .map((file) => ({ file, time: fileNameTime(file) }))
        .filter((entry) => entry.time !== null && entry.time <= time)
        .sort((a, b) => b.time - a.time)[0];
      if (!log) return '';
      const text = read('logs', log.file);
      // A log that closed cleanly belongs to an earlier run, not the crashed one.
      return text.includes('Number of memory leaks') ? '' : text.slice(-LOG_TAIL_CHARS);
    } catch {
      return '';
    }
  }

  _sentinels() {
    const found = [];
    for (const name of this._list('.sentinel')) {
      if (!name.startsWith('run_')) continue;
      try {
        found.push({ name, time: this.fs.statSync(path.join(this.configDir, '.sentinel', name)).mtimeMs });
      } catch {
        // Gone between the listing and the stat.
      }
    }
    return found;
  }

  _wasStreaming(run, log) {
    if (log && log.stopped) return false;
    const report = this._report;
    if (report && run.startedAt && report.at >= run.startedAt) return report.streaming;
    return Boolean(log && log.started);
  }

  _decide(processes) {
    const { run, at: goneAt } = this._gone;
    const log = this._readRunLog(run);

    if (log && log.quit) {
      this._gone = null;
      return;
    }
    const crash = log ? this._findCrashFile(run) : null;
    if (log && !crash && this.now() - goneAt < CRASH_FILE_WAIT_MS) return;
    this._gone = null;

    const sentinels = this._sentinels();
    const ownSentinel = sentinels.some((s) => s.time >= run.startedAt - RUN_FILE_SLACK_MS
      && s.time <= run.startedAt + RUN_FILE_WINDOW_MS);
    const streaming = this._wasStreaming(run, log);
    if (!log || (!crash && !ownSentinel)) {
      if (streaming) this.notify(MESSAGES.unsure);
      return;
    }

    if (this._verify) this._finishRelaunch('crashed-again');
    const record = {
      at: goneAt,
      crashFile: crash ? crash.file : null,
      obsVersion: log.version,
      action: 'none',
      result: null,
    };
    const explanation = this._explain(record.crashFile);
    if (explanation) record.explanation = explanation;
    const note = explanation
      ? [explanation.title, sameCrashNote(record, this.getCrashRecords())].filter(Boolean).join(' ')
      : '';
    const skip = (result, message) => {
      record.result = result;
      this._saveRecord(record);
      if (note) this.notify(`${message || 'OBS crashed.'} ${note}`);
      else if (message) this.notify(message);
    };

    if (!streaming) return skip('not-streaming');
    if (processes.length > 0) return skip('reopened-by-user');
    if (goneAt - run.lastSeenAt > STALE_SIGHTING_MS || (crash && this.now() - crash.time > STALE_CRASH_MS)) {
      return skip('too-old', MESSAGES.stale);
    }
    if (!run.path) return skip('failed', MESSAGES.failed);
    const recent = this.getCrashRecords()
      .filter((r) => r.action === 'relaunched' && this.now() - r.at < RELAUNCH_WINDOW_MS);
    if (recent.length >= MAX_RELAUNCHES) return skip('limit', MESSAGES.limit);

    this._startCountdown(record, run.path, sentinels.filter((s) => s.time <= goneAt), note);
  }

  _startCountdown(record, obsPath, sentinels, note) {
    const countdown = { record, obsPath, sentinels, timer: null, prompt: null, firing: false };
    this._countdown = countdown;
    countdown.timer = this.timers.setTimeout(() => this._relaunch(countdown), COUNTDOWN_SECONDS * 1000);
    countdown.prompt = this.showCountdown(COUNTDOWN_SECONDS, {
      onCancel: () => {
        if (this._countdown === countdown) this.cancel();
      },
      onNow: () => this._relaunch(countdown),
    }, note);
  }

  _closeCountdown(countdown) {
    this.timers.clearTimeout(countdown.timer);
    if (countdown.prompt) countdown.prompt.close();
    countdown.prompt = null;
  }

  _endCountdown(countdown, result, action, message) {
    this._closeCountdown(countdown);
    this._countdown = null;
    countdown.record.action = action;
    countdown.record.result = result;
    this._saveRecord(countdown.record);
    if (message) this.notify(message);
  }

  async _relaunch(countdown) {
    if (this._countdown !== countdown || countdown.firing) return;
    countdown.firing = true;
    const processes = await this.listProcesses();
    // Cancelled, switched off, or overtaken while Windows was answering.
    if (this._countdown !== countdown) return;
    if (!processes) return this._endCountdown(countdown, 'failed', 'none', MESSAGES.failed);
    if (processes.length > 0) return this._endCountdown(countdown, 'reopened-by-user', 'none');
    const { obsPath, record } = countdown;
    if (!this.fs.existsSync(obsPath)) return this._endCountdown(countdown, 'failed', 'none', MESSAGES.failed);

    // A leftover sentinel makes OBS stop on a "run in safe mode?" question.
    for (const { name } of countdown.sentinels) {
      try {
        this.fs.unlinkSync(path.join(this.configDir, '.sentinel', name));
      } catch (err) {
        this.logger.error('[ObsWatchdog] could not remove sentinel:', err.message);
      }
    }

    this._closeCountdown(countdown);
    this._countdown = null;
    record.action = 'relaunched';
    record.result = 'pending';
    this._saveRecord(record);
    this._verify = { record, at: this.now() };

    const failed = (err) => {
      this.logger.error('[ObsWatchdog] relaunch failed:', err.message);
      if (this._verify && this._verify.record === record) this._finishRelaunch('failed', MESSAGES.failed);
    };
    try {
      const child = this.spawn(obsPath, ['--startstreaming'], {
        cwd: path.win32.dirname(obsPath),
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', failed);
      child.unref();
    } catch (err) {
      failed(err);
    }
  }

  _checkRelaunch() {
    const verify = this._verify;
    if (!verify) return;
    const run = this._run;
    if (run) {
      const reported = this._report && this._report.streaming && this._report.at > verify.at;
      const log = reported ? null : this._readRunLog(run);
      if (reported || (log && log.started)) return this._finishRelaunch('streaming', MESSAGES.streaming);
    }
    if (this.now() - verify.at >= VERIFY_MS) this._finishRelaunch('not-streaming', MESSAGES.notStreaming);
  }

  _finishRelaunch(result, message) {
    const { record } = this._verify;
    this._verify = null;
    record.result = result;
    this._saveRecord(record);
    if (message) this.notify(message);
  }

  _saveRecord(record) {
    const others = this.getCrashRecords().filter((r) => r.at !== record.at);
    this.store.set(RECORDS_KEY, [...others, { ...record }].slice(-MAX_RECORDS));
  }
}

module.exports = { ObsWatchdog, parseObsProcesses, listObsProcesses, LIST_SCRIPT };
