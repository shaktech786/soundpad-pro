// Sends Prelive the camera files its clips need, after the stream. Prelive lists
// time ranges, Deck answers with the recordings that overlap them. Nothing is sent
// while OBS streams or records, and nothing at all while the switch is off.

const EventEmitter = require('events');
const { FILENAME_FORMAT, TOLERANCE_MS } = require('./camera-files');

const SETTINGS_KEY = 'camera-recording';
const STATE_KEY = 'camera-uploads';

const TICK_MS = 5_000;
const AFTER_STREAM_DELAY_MS = 20_000;
const POLL_AFTER_STREAM_MS = 3 * 60_000;
const AFTER_STREAM_MS = 3 * 60 * 60_000;
const POLL_MS = 30 * 60_000;
// How often to look again when a file is not finished or OBS has not said it is idle.
const RECHECK_MS = 15_000;
const OBS_CHECK_MS = 10_000;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 30 * 60_000;
const DISK_CHECK_MS = 60_000;
const CLEANUP_WHILE_OFF_MS = 30 * 60_000;

// Checks in a row without a new or growing file that mean OBS is not recording.
// Counted, not timed, so a PC that slept raises no alarm.
const RECORDING_CHECK_MS = 60_000;
const STALLED_CHECKS = 3;
const NOT_RECORDING = 'Your camera is not being recorded. Your stream is fine.';

const GB = 1024 ** 3;
const LOW_DISK_BYTES = 10 * GB;
const DISK_OK_BYTES = 12 * GB;

const MAX_FILES = 10;
const MAX_FILE_BYTES = 128_000_000;
const URL_MARGIN_MS = 30_000;
const URL_ATTEMPTS = 3;
// What storage answers for a URL that expired or no longer matches.
const STALE_URL = new Set([400, 401, 403, 404, 410]);

const backoff = (attempts) => Math.min(RETRY_MS * 2 ** (attempts - 1), MAX_RETRY_MS);

/** A problem with one request, which must not hold up the others. */
class RequestError extends Error {}

class CameraUploads extends EventEmitter {
  constructor({
    store,
    client,
    files,
    notify,
    isObsRunning,
    freeBytes,
    now = Date.now,
    obsCheckMs = OBS_CHECK_MS,
    logger = console,
  }) {
    super();
    Object.assign(this, { store, client, files, notify, isObsRunning, freeBytes, now, obsCheckMs, logger });
    this._timer = null;
    this._obs = 'offline';
    this._pass = null;
    this._abort = null;
    this._nextPassAt = 0;
    this._diskCheckedAt = -Infinity;
    this._offlineAttempts = 0;
    this._uploading = null;
    this._problem = null;
    this._lowDisk = false;
    this._cleanupWhileOffAt = 0;
    this._watch = null;
    this._recording = null;
    this._notifiedThisStream = false;
  }

  // --- settings and status --------------------------------------------------

  getSettings() {
    const saved = this.store.get(SETTINGS_KEY) || {};
    return {
      enabled: saved.enabled === true,
      camera: saved.camera || null,
      installed: Array.isArray(saved.installed) ? saved.installed : [],
    };
  }

  setSettings({ enabled, camera, installed }) {
    const before = this.getSettings();
    const after = { ...before };
    if (typeof enabled === 'boolean') after.enabled = enabled;
    if (camera !== undefined) after.camera = camera;
    if (Array.isArray(installed)) after.installed = installed;
    this.store.set(SETTINGS_KEY, after);
    if (after.enabled && !before.enabled) this._nextPassAt = this.now();
    if (!after.enabled) {
      this._problem = null;
      this._lowDisk = false;
      this._expectRecording(false);
      this._pause();
    }
    this._changed();
    return this.status();
  }

  /** The status after a fresh look at the folder. */
  async refresh() {
    if (this._obs !== 'live') await this.files.scan({ create: false }).catch((err) => this._log(err));
    return this.status();
  }

  status() {
    const usedBytes = this.files.usedBytes();
    return {
      ...this.getSettings(),
      folder: this.files.folder.replace(/\\/g, '/'),
      filenameFormat: FILENAME_FORMAT,
      usedBytes,
      uploading: this._uploading,
      problem: this._problem,
      lowDisk: this._lowDisk,
      // waiting, ok or missing during a stream, else null.
      recording: this._recording,
      canDelete: usedBytes > 0 && !this._uploading && this._mayDelete(),
    };
  }

  _changed() {
    this.emit('status', this.status());
  }

  // --- lifecycle --------------------------------------------------------------

  start() {
    if (this._timer) return;
    this._nextPassAt = this.now() + AFTER_STREAM_DELAY_MS;
    this._cleanupWhileOffAt = this._nextPassAt;
    void this.refresh().then(() => this._changed());
    this._timer = setInterval(() => this.tick(), TICK_MS);
    this._timer.unref();
  }

  stop() {
    clearInterval(this._timer);
    this._timer = null;
    this._pause();
  }

  /**
   * What the renderer sees over OBS WebSocket: offline, unknown, idle or live.
   * `cameraExpected` is true while the stream runs steadily with Deck's filter in
   * place, `streamOver` once OBS has said that no stream is running.
   */
  reportObs(activity, { streamOver = false, cameraExpected = false } = {}) {
    const before = this._obs;
    this._obs = activity;
    if (streamOver) this._notifiedThisStream = false;
    this._expectRecording(cameraExpected && this.getSettings().enabled);
    if (activity === before) return;
    if (activity === 'live' || before === 'live') this._saveState({ lastLiveAt: this.now() });
    if (activity === 'live' || activity === 'unknown') this._pause();
    if (activity === 'idle') {
      this._nextPassAt = Math.min(this._nextPassAt, this.now() + AFTER_STREAM_DELAY_MS);
    }
    this._changed();
  }

  /** A new API key may have the scope the last one lacked. */
  keyChanged() {
    if (this._problem === 'key' || this._problem === 'scope') this._setProblem(null);
    this._nextPassAt = this.now();
  }

  async tick() {
    if (!this.getSettings().enabled) {
      if (!this._pass && this.now() >= this._cleanupWhileOffAt) {
        this._cleanupWhileOffAt = this.now() + CLEANUP_WHILE_OFF_MS;
        await this._exclusive(() => this._cleanupWhileOff());
      }
      return;
    }
    await this._checkRecording();
    if (this.now() - this._diskCheckedAt >= DISK_CHECK_MS) {
      this._diskCheckedAt = this.now();
      await this._checkDisk();
    }
    if (!this._pass && this.now() >= this._nextPassAt) await this.run();
  }

  /** One pass over everything Prelive asks for. Never rejects. */
  run() {
    if (this._pass) return this._pass;
    if (!this.getSettings().enabled) return Promise.resolve();
    this._abort = new AbortController();
    return this._exclusive(() => this._runPass(this._abort.signal));
  }

  /** Uploads and deletes take turns. */
  _exclusive(work) {
    this._pass = work().finally(() => {
      this._pass = null;
      this._abort = null;
    });
    return this._pass;
  }

  /** Deletes every finished recording no open request needs. */
  async deleteAll() {
    const result = (refused) => ({ refused, kept: this.files.list().length });
    if (this._uploading) return result(true);
    while (this._pass) await this._pass;
    if (!this._mayDelete()) return result(true);
    return this._exclusive(async () => {
      if (!(await this._mayUpload())) return result(true);
      await this.refresh();
      await this._cleanup({ all: true });
      this._changed();
      return result(false);
    });
  }

  _mayDelete() {
    return this._obs === 'idle' || this._obs === 'offline';
  }

  async _cleanupWhileOff() {
    if (!this._mayDelete()) return;
    await this.refresh();
    if (this.files.removable(this._neededRanges()).length === 0 || !(await this._mayUpload())) return;
    await this._cleanup();
    this._changed();
  }

  _pause() {
    this._abort?.abort();
  }

  async _mayUpload() {
    if (this._obs === 'idle') return true;
    // Deck cannot see what an OBS it is not connected to is doing.
    return this._obs === 'offline' && (await this.isObsRunning()) === false;
  }

  // --- one pass ---------------------------------------------------------------

  async _runPass(signal) {
    let obsCheck = null;
    try {
      if (!(await this._mayUpload())) {
        this._nextPassAt = this.now() + RECHECK_MS;
        return;
      }
      signal.throwIfAborted();
      obsCheck = setInterval(async () => {
        if (!(await this._mayUpload())) this._pause();
      }, this.obsCheckMs);

      if (!(await this._scan())) return;
      signal.throwIfAborted();
      if (!this.client.hasApiKey()) {
        this._nextPassAt = this.now() + POLL_MS;
        this._setProblem('key');
      } else {
        await this._serve(signal);
      }
      await this._cleanup();
    } catch (err) {
      await this._passFailed(err, signal);
    } finally {
      clearInterval(obsCheck);
      this._uploading = null;
      this._changed();
    }
  }

  async _scan() {
    try {
      await this.files.scan();
    } catch {
      this._nextPassAt = this.now() + POLL_AFTER_STREAM_MS;
      this._setProblem('folder');
      return false;
    }
    if (this._problem === 'folder') this._setProblem(null);
    return true;
  }

  async _serve(signal) {
    this._mergeRequests(await this.client.listCameraRequests(signal));
    this._offlineAttempts = 0;
    this._setProblem(null);

    const recentStream = this.now() - (this._state().lastLiveAt ?? -Infinity) < AFTER_STREAM_MS;
    this._nextPassAt = this.now() + (recentStream ? POLL_AFTER_STREAM_MS : POLL_MS);

    const due = [];
    for (const request of this._openRequests()) {
      const waitUntil = this._waitUntil(request);
      if (waitUntil > this.now()) this._nextPassAt = Math.min(this._nextPassAt, waitUntil);
      else due.push({ request, files: this._filesFor(request) });
    }

    const total = due.reduce((sum, { files }) => sum + files.length, 0);
    let current = 0;
    for (const { request, files } of due) {
      try {
        await this._answer(request, files, signal, () => {
          current += 1;
          this._uploading = { current, total };
          this._changed();
        });
      } catch (err) {
        this._requestFailed(request.id, err, signal);
      }
    }
  }

  _neededRanges() {
    return this._openRequests().map(this._range);
  }

  async _cleanup({ all = false } = {}) {
    try {
      await this.files.cleanup(this._neededRanges(), { all, allowed: () => this._mayDelete() });
    } catch (err) {
      this._log(err);
    }
  }

  async _passFailed(err, signal) {
    if (signal.aborted) {
      this._nextPassAt = this.now() + RECHECK_MS;
      return;
    }
    this._log(err);
    if (err.statusCode === 401 || err.statusCode === 403) {
      this._nextPassAt = this.now() + POLL_MS;
      this._setProblem('scope');
      await this._cleanup();
      return;
    }
    this._offlineAttempts += 1;
    this._nextPassAt = this.now() + backoff(this._offlineAttempts);
    this._setProblem('offline');
  }

  /** Puts one failed request off. Rethrows what stops the whole pass. */
  _requestFailed(id, err, signal) {
    const { statusCode } = err;
    if (signal.aborted || statusCode === 401 || statusCode === 403) throw err;
    if (statusCode === 404 || statusCode === 410) {
      this._updateRequest(id, null);
      return;
    }
    if (!statusCode && !(err instanceof RequestError)) throw err;
    this._log(err);
    const attempts = (this._state().requests[id].attempts || 0) + 1;
    const retryAt = this.now() + backoff(attempts);
    this._updateRequest(id, { attempts, retryAt });
    this._nextPassAt = Math.min(this._nextPassAt, retryAt);
  }

  // --- one request --------------------------------------------------------------

  _range = ({ startAt, endAt }) => ({ startAt: Date.parse(startAt), endAt: Date.parse(endAt) });

  /** When a request can be answered: a file still being written may belong to it. */
  _waitUntil(request) {
    const range = this._range(request);
    const settling = this.files.matching(range).some((f) => !this.files.isSettled(f));
    return Math.max(
      request.retryAt || 0,
      range.endAt + TOLERANCE_MS,
      settling ? this.now() + RECHECK_MS : 0,
    );
  }

  /** The files still to send. Above the limit, those covering most of the range win. */
  _filesFor(request) {
    const { startAt, endAt } = this._range(request);
    const covered = (f) => Math.min(f.endedAt, endAt) - Math.max(f.startedAt, startAt);
    return this.files
      .matching({ startAt, endAt })
      .filter((f) => f.size > 0 && f.size <= MAX_FILE_BYTES && !request.sent.includes(f.name))
      .sort((a, b) => covered(b) - covered(a))
      .slice(0, MAX_FILES - request.sent.length)
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  async _answer(request, files, signal, onFile) {
    const { id } = request;
    const sent = [...request.sent];
    if (files.length === 0 && sent.length === 0) {
      await this.client.cameraUnavailable(id, this.files.missingReason(this._range(request)), signal);
      this._updateRequest(id, { closed: true });
      return;
    }

    const register = () => this.client.registerCameraFiles(id, files.map((f) => ({
      name: f.name,
      startedAt: new Date(f.startedAt).toISOString(),
      durationSec: Math.max(1, Math.round((f.endedAt - f.startedAt) / 1000)),
      sizeBytes: f.size,
    })), signal);

    let uploads = files.length > 0 ? await register() : [];
    for (const file of files) {
      onFile();
      for (let attempt = 1; ; attempt += 1) {
        const upload = uploads.find((u) => u.name === file.name);
        if (!upload) throw new RequestError('prelive gave no upload URL for a file');
        const expired = Date.parse(upload.expiresAt) - this.now() < URL_MARGIN_MS;
        const status = expired ? 403 : await this._put(upload, file, signal);
        if (status >= 200 && status < 300) break;
        if (!STALE_URL.has(status) || attempt === URL_ATTEMPTS) {
          throw new RequestError(`storage refused a file (HTTP ${status})`);
        }
        uploads = await register();
      }
      sent.push(file.name);
      this._updateRequest(id, { sent });
    }
    try {
      await this.client.completeCameraRequest(id, sent, signal);
    } catch (err) {
      // Prelive does not have what was sent. Once, so a lasting refusal cannot resend for days.
      if (err.statusCode === 409 && !request.resent) this._updateRequest(id, { sent: [], resent: true });
      throw err;
    }
    this._updateRequest(id, { closed: true });
  }

  async _put(upload, file, signal) {
    signal.throwIfAborted();
    const handle = await this.files.open(file).catch(() => {
      throw new RequestError('a recording changed or went away');
    });
    try {
      return await this.client.putCameraFile(upload, handle, file.size, signal);
    } finally {
      await handle.close();
    }
  }

  // --- saved state ----------------------------------------------------------------

  _state() {
    return { requests: {}, lastLiveAt: null, ...this.store.get(STATE_KEY) };
  }

  _saveState(patch) {
    this.store.set(STATE_KEY, { ...this._state(), ...patch });
  }

  _openRequests() {
    return Object.values(this._state().requests)
      .filter((r) => !r.closed && Date.parse(r.expiresAt) > this.now())
      .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  }

  /** Prelive's list decides what is open. What was already sent is kept. */
  _mergeRequests(listed) {
    const known = this._state().requests;
    const requests = {};
    for (const { id, startAt, endAt, expiresAt } of listed) {
      if (!id || [startAt, endAt, expiresAt].some((t) => Number.isNaN(Date.parse(t)))) continue;
      const before = known[id];
      const same = before && before.startAt === startAt && before.endAt === endAt;
      requests[id] = { sent: [], ...(same ? before : {}), id, startAt, endAt, expiresAt };
    }
    this._saveState({ requests });
  }

  _updateRequest(id, patch) {
    const requests = { ...this._state().requests };
    if (patch) requests[id] = { ...requests[id], ...patch };
    else delete requests[id];
    this._saveState({ requests });
  }

  // --- is OBS really recording ------------------------------------------------------

  _expectRecording(expected) {
    if (expected === Boolean(this._watch)) return;
    this._watch = expected ? { checkedAt: -Infinity, seen: null, stalled: 0 } : null;
    this._setRecording(expected ? 'waiting' : null);
  }

  async _checkRecording() {
    const watch = this._watch;
    if (!watch || this.now() - watch.checkedAt < RECORDING_CHECK_MS) return;
    watch.checkedAt = this.now();
    const seen = await this.files.probe(watch.seen);
    if (!seen || this._watch !== watch) return;
    const first = !watch.seen;
    watch.seen = seen;
    if (first) return;
    watch.stalled = seen.grew ? 0 : watch.stalled + 1;
    if (seen.grew) this._setRecording('ok');
    if (watch.stalled < STALLED_CHECKS) return;
    this._setRecording('missing');
    if (this._notifiedThisStream) return;
    this._notifiedThisStream = true;
    this.notify(NOT_RECORDING);
  }

  _setRecording(recording) {
    if (this._recording === recording) return;
    this._recording = recording;
    this._changed();
  }

  // --- disk -----------------------------------------------------------------------

  async _checkDisk() {
    const free = await this.freeBytes().catch(() => null);
    if (free === null || !this.getSettings().enabled) return;
    if (!this._lowDisk && free < LOW_DISK_BYTES) {
      this._lowDisk = true;
      this.notify(`Your disk has ${Math.floor(free / GB)} GB left. Free up space, or your camera recording may stop.`);
      this._changed();
    } else if (this._lowDisk && free > DISK_OK_BYTES) {
      this._lowDisk = false;
      this._changed();
    }
  }

  _setProblem(problem) {
    if (this._problem === problem) return;
    this._problem = problem;
    this._changed();
  }

  /** Messages from Node's HTTP code can hold a URL, so only codes are logged for those. */
  _log(err) {
    const reason = err instanceof RequestError ? err.message : err.statusCode || err.code || err.name;
    this.logger.error(`[CameraUploads] ${reason}`);
  }
}

module.exports = { CameraUploads };
