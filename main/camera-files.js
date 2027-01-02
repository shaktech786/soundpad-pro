// The files OBS recorded through Deck's camera filter: what there is, which are
// finished, and which may be deleted. Touches nothing outside its own folder and
// nothing in it that is not named the way the filter names files.

const fs = require('fs/promises');
const path = require('path');

// No spaces: OBS keeps them in the first file's name but replaces them in every
// file after a split.
const FILENAME_FORMAT = 'prelive-camera_%CCYY-%MM-%DD_%hh-%mm-%ss';
const FILE_NAME = /^prelive-camera_(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)(?:_\d+| \(\d+\))?\.mkv$/;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_AGE_MS = 7 * DAY_MS;
const MAX_TOTAL_BYTES = 60 * 1024 ** 3;
// How long a deleted file is remembered, to tell Prelive it was deleted.
const REMEMBER_DELETED_MS = 30 * DAY_MS;
const SETTLE_MS = 10_000;
// Prelive's clock and the file names are both approximate.
const TOLERANCE_MS = 15_000;

/** When a recording started, from its name in local time, or null for a foreign file. */
function startFromName(name, modifiedAt) {
  const m = FILE_NAME.exec(name);
  if (!m) return null;
  const start = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  // When clocks go back an hour repeats, and the name alone means its first run.
  const repeated = start + HOUR_MS;
  const sameClock = new Date(repeated).getHours() === new Date(start).getHours();
  return sameClock && repeated <= modifiedAt ? repeated : start;
}

function overlaps(file, { startAt, endAt }) {
  return file.startedAt < endAt + TOLERANCE_MS && file.endedAt > startAt - TOLERANCE_MS;
}

class CameraFiles {
  constructor({
    folder,
    manifestPath,
    now = Date.now,
    maxAgeMs = MAX_AGE_MS,
    maxTotalBytes = MAX_TOTAL_BYTES,
    settleMs = SETTLE_MS,
  }) {
    Object.assign(this, { folder, manifestPath, now, maxAgeMs, maxTotalBytes, settleMs });
    this._manifest = null;
    this._missing = false;
    this._queue = Promise.resolve();
  }

  /** Re-reads the folder. Rejects when it cannot be used. Without `create`, a
   * folder that is not there is simply empty. */
  scan({ create = true } = {}) {
    const result = this._queue.then(() => this._scan(create));
    this._queue = result.catch(() => {});
    return result;
  }

  /** Recordings on disk, oldest first. */
  list() {
    return this._missing ? [] : this._sorted().filter((f) => !f.deletedAt);
  }

  usedBytes() {
    return this.list().reduce((sum, f) => sum + f.size, 0);
  }

  /** Whether a file has stopped growing. */
  isSettled(file) {
    return this.now() - file.unchangedSince >= this.settleMs;
  }

  matching(range) {
    return this.list().filter((f) => overlaps(f, range));
  }

  /** Why nothing local covers a range. */
  missingReason(range) {
    const known = this._sorted();
    if (known.some((f) => f.deletedAt && overlaps(f, range))) return 'deleted';
    return known.length > 0 ? 'not_recorded' : 'no_files';
  }

  /** Opens a recording that is unchanged since the last scan. */
  async open(file) {
    const handle = await fs.open(await this._ownPath(file.name), 'r');
    if ((await handle.stat()).size === file.size) return handle;
    await handle.close();
    throw new Error('recording changed');
  }

  /**
   * Looks whether OBS is writing, without touching the manifest. Pass the last
   * answer back in to learn whether a file appeared or grew since. Null when the
   * folder could not be read, which says nothing either way.
   */
  async probe(before) {
    let names;
    try {
      names = (await fs.readdir(this.folder)).filter((name) => FILE_NAME.test(name));
    } catch (err) {
      if (err.code !== 'ENOENT') return null;
      names = [];
    }
    const fresh = before ? names.filter((name) => !before.names.has(name)) : names;
    const newest = fresh.sort().pop() || before?.newest;
    const readable = newest ? await this._sizeNow(newest) : 0;
    if (readable === null && newest === before?.newest) return null;
    // An unknown size must not look like growth once it can be read.
    const size = readable ?? Infinity;
    const grew = Boolean(before) && (newest !== before.newest || size > before.size);
    return { names: new Set(names), newest, size, grew };
  }

  /** Windows updates a directory's sizes late while a file is being written, so
   * this asks the file itself. */
  async _sizeNow(name) {
    let handle;
    try {
      handle = await fs.open(path.join(this.folder, name), 'r');
      return (await handle.stat()).size;
    } catch (err) {
      return err.code === 'ENOENT' ? 0 : null;
    } finally {
      await handle?.close();
    }
  }

  /** Finished recordings no request needs that are too old, or the oldest above
   * the size limit. With `all`, every one of them. */
  removable(neededRanges, { all = false } = {}) {
    let total = this.usedBytes();
    return this.list().filter((file) => {
      const tooOld = this.now() - file.startedAt > this.maxAgeMs;
      if (!all && !tooOld && total <= this.maxTotalBytes) return false;
      if (!this.isSettled(file) || neededRanges.some((range) => overlaps(file, range))) return false;
      total -= file.size;
      return true;
    });
  }

  /** Deletes what `removable` lists, for as long as `allowed` says so. */
  async cleanup(neededRanges, { all = false, allowed = () => true } = {}) {
    let changed = false;
    for (const file of this.removable(neededRanges, { all })) {
      if (!allowed()) break;
      try {
        await fs.unlink(await this._ownPath(file.name));
      } catch {
        continue;
      }
      this._manifest[file.name].deletedAt = this.now();
      changed = true;
    }
    if (changed) await this._save();
  }

  async _scan(create) {
    if (!this._manifest) await this._load();
    if (create) await fs.mkdir(this.folder, { recursive: true });
    try {
      await this._root();
      this._missing = false;
    } catch (err) {
      if (create || err.code !== 'ENOENT') throw err;
      this._missing = true;
      return;
    }
    const now = this.now();
    const found = new Set();
    let changed = false;
    for (const entry of await fs.readdir(this.folder, { withFileTypes: true })) {
      if (!entry.isFile() || !FILE_NAME.test(entry.name)) continue;
      const stat = await fs.stat(path.join(this.folder, entry.name)).catch(() => null);
      if (!stat) continue;
      found.add(entry.name);
      const known = this._manifest[entry.name];
      if (known && !known.deletedAt && known.size === stat.size && known.modifiedAt === stat.mtimeMs) continue;
      this._manifest[entry.name] = {
        startedAt: startFromName(entry.name, stat.mtimeMs),
        modifiedAt: stat.mtimeMs,
        size: stat.size,
        unchangedSince: now,
      };
      changed = true;
    }
    for (const [name, file] of Object.entries(this._manifest)) {
      if (!file.deletedAt && !found.has(name)) {
        file.deletedAt = now;
        changed = true;
      } else if (file.deletedAt && now - file.deletedAt > REMEMBER_DELETED_MS) {
        delete this._manifest[name];
        changed = true;
      }
    }
    if (changed) await this._save();
  }

  /** Every known file with its end: the next file's start, or its last write. */
  _sorted() {
    const files = Object.entries(this._manifest || {})
      .map(([name, file]) => ({ name, ...file }))
      .sort((a, b) => a.startedAt - b.startedAt);
    return files.map((file, i) => {
      const next = files[i + 1] ? files[i + 1].startedAt : Infinity;
      return { ...file, endedAt: Math.max(file.startedAt, Math.min(next, file.modifiedAt)) };
    });
  }

  /** The real folder. A link in its place could lead deletes anywhere. */
  async _root() {
    const root = await fs.realpath(this.folder);
    const parent = await fs.realpath(path.dirname(this.folder));
    if (path.dirname(root) !== parent || (await fs.lstat(this.folder)).isSymbolicLink()) {
      throw new Error('recordings folder is a link');
    }
    return root;
  }

  async _ownPath(name) {
    if (!FILE_NAME.test(name) || !this._manifest?.[name]) throw new Error('not a camera recording');
    const root = await this._root();
    const file = path.join(root, name);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || (await fs.realpath(file)) !== file) throw new Error('not a camera recording');
    return file;
  }

  async _load() {
    try {
      const saved = JSON.parse(await fs.readFile(this.manifestPath, 'utf8'));
      this._manifest = Object.fromEntries(Object.entries(saved).filter(([name]) => FILE_NAME.test(name)));
    } catch {
      this._manifest = {};
    }
  }

  async _save() {
    const temporary = `${this.manifestPath}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(this._manifest));
    await fs.rename(temporary, this.manifestPath);
  }
}

module.exports = { CameraFiles, startFromName, FILENAME_FORMAT, TOLERANCE_MS };
