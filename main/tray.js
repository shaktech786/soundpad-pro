// Closing the window keeps Deck running in the Windows tray (PRE-916): game
// detection for the dock, OBS crash recovery, stream warnings and hotkeys all
// live in this process, and people without a pad never look at the window.
//
// Electron is injected, so this can be unit-tested with fakes
// (__tests__/tray.test.ts). scripts/ci/tray-smoke.js runs it on real Electron.
//
// Two rules keep Deck from becoming a process nobody can reach:
//   - the window only hides while a tray icon exists; without one, closing quits
//   - everything that means "really quit" (tray Quit, installing an update,
//     Windows shutting down) sets `quitting` before the window is asked to close

const KEEP_RUNNING_KEY = 'keepRunningInTray';
const HINT_SHOWN_KEY = 'trayHintShown';

class TrayController {
  /**
   * @param {object} deps
   * @param {import('electron').App} deps.app
   * @param {typeof import('electron').Tray} deps.Tray
   * @param {typeof import('electron').Menu} deps.Menu
   * @param {{ get: Function, set: Function }} deps.store
   * @param {string} deps.iconPath
   * @param {() => void} deps.openWindow - shows the window, creating it if needed.
   * @param {() => boolean} deps.isWindowVisible
   * @param {() => void} deps.installUpdate - quits, installs and starts again.
   * @param {(body: string) => void} deps.notify
   */
  constructor({ app, Tray, Menu, store, iconPath, openWindow, isWindowVisible, installUpdate, notify }) {
    this._app = app;
    this._Tray = Tray;
    this._Menu = Menu;
    this._store = store;
    this._iconPath = iconPath;
    this._openWindow = openWindow;
    this._isWindowVisible = isWindowVisible;
    this._installUpdate = installUpdate;
    this._notify = notify;
    this._updateVersion = null;
    this._tray = null;
    this._quitting = false;
    app.on('before-quit', () => { this._quitting = true; });
  }

  keepsRunning() {
    return this._store.get(KEEP_RUNNING_KEY, true) !== false;
  }

  start() {
    try {
      this._tray = new this._Tray(this._iconPath);
    } catch (err) {
      console.error('[Tray] No tray icon, closing the window will quit:', err.message);
      return;
    }
    this._tray.setToolTip('Prelive Deck');
    this._tray.on('click', () => this._openWindow());
    this._renderMenu();
  }

  _renderMenu() {
    this._tray.setContextMenu(this._Menu.buildFromTemplate([
      { label: 'Open Prelive Deck', click: () => this._openWindow() },
      ...(this._updateVersion
        ? [{ label: `Restart to update to ${this._updateVersion}`, click: () => this._installUpdate() }]
        : []),
      { type: 'separator' },
      {
        label: 'Keep running when the window is closed',
        type: 'checkbox',
        checked: this.keepsRunning(),
        click: (item) => this._store.set(KEEP_RUNNING_KEY, item.checked),
      },
      { type: 'separator' },
      { label: 'Quit Prelive Deck', click: () => this._app.quit() },
    ]));
  }

  /**
   * Updates install when Deck quits, and in the tray it rarely does. The window
   * has its own "Restart to install" button, so only say it here while hidden.
   */
  updateReady(version) {
    if (!this._tray || !version || version === this._updateVersion) return;
    this._updateVersion = version;
    this._renderMenu();
    if (!this._isWindowVisible()) {
      this._notify(`Prelive Deck ${version} is ready. Right-click its tray icon to restart and update.`);
    }
  }

  /** Makes this window hide instead of close. Call once for each window created. */
  attach(win) {
    win.on('session-end', () => { this._quitting = true; });
    win.on('close', (event) => {
      if (this._quitting || !this._tray || !this.keepsRunning()) return;
      event.preventDefault();
      win.hide();
      if (this._store.get(HINT_SHOWN_KEY, false)) return;
      this._store.set(HINT_SHOWN_KEY, true);
      this._notify('Prelive Deck is still running. Click its icon in the tray to open it, or right-click to quit.');
    });
  }
}

module.exports = { TrayController, KEEP_RUNNING_KEY, HINT_SHOWN_KEY };
