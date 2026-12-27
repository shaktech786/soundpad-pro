// Runs main/tray.js on real Electron. CI only: it opens a window.
//   npx electron scripts/ci/tray-smoke.js
if (!process.env.CI) {
  console.error('This opens a window, so it only runs in CI.');
  process.exit(1);
}

const path = require('path');
const { app, BrowserWindow, Tray, Menu } = require('electron');
const { TrayController } = require('../../main/tray');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function check(ok, what) {
  if (!ok) throw new Error(what);
  console.log(`ok - ${what}`);
}
function fail(err) {
  console.error(`not ok - ${err.message}`);
  app.exit(1);
}

let win = null;
const settings = new Map();
const notices = [];
const tray = new TrayController({
  app,
  Tray,
  Menu,
  store: { get: (key, fallback) => (settings.has(key) ? settings.get(key) : fallback), set: (key, value) => settings.set(key, value) },
  iconPath: path.join(__dirname, '../../main/tray.ico'),
  openWindow: () => win.show(),
  isWindowVisible: () => win.isVisible(),
  installUpdate: () => {},
  notify: (body) => notices.push(body),
});

app.on('window-all-closed', () => app.quit());
app.whenReady().then(async () => {
  tray.start();
  win = new BrowserWindow({ width: 400, height: 300, webPreferences: { backgroundThrottling: false } });
  tray.attach(win);
  await win.loadURL('data:text/html,<script>window.ticks=0;setInterval(()=>window.ticks++,100)</script>');

  win.close();
  await wait(500);
  check(!win.isDestroyed() && !win.isVisible(), 'closing hides the window');
  check(notices.length === 1, 'the first close says Deck is still running');

  const before = await win.webContents.executeJavaScript('window.ticks');
  await wait(3000);
  const ticks = (await win.webContents.executeJavaScript('window.ticks')) - before;
  check(ticks >= 15, `the hidden page keeps its timers (${ticks} of about 30 ticks in 3 s)`);

  win.show();
  check(win.isVisible(), 'the window opens again');
  win.close();
  await wait(300);
  check(!win.isDestroyed(), 'a second close hides it again');

  // Exits 0 by itself; if quitting is blocked, the timer below fails the step.
  setTimeout(() => fail(new Error('quitting while hidden did not end the app')), 10_000);
  app.quit();
}).catch(fail);
