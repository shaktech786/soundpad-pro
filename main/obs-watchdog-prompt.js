// The "OBS crashed" countdown window. It is usually shown over a full screen game,
// so it stays on top and never takes keyboard focus. The page reports a button
// press by changing its title, which needs no preload script.

function countdownHtml(seconds) {
  return `<!doctype html><meta charset="utf-8"><title>OBS crashed</title>
<body style="margin:0;padding:20px;background:#111827;color:#fff;font:15px 'Segoe UI',sans-serif;user-select:none">
<p style="margin:0 0 18px">OBS crashed. Reopening and going live again in <b id="n">${seconds}</b> s.</p>
<div style="display:flex;gap:10px;justify-content:flex-end">
<button style="padding:8px 20px" onclick="document.title='cancel'">Cancel</button>
<button style="padding:8px 20px" onclick="document.title='now'">Now</button>
</div>
<script>let left=${seconds};setInterval(()=>{if(left>0)document.getElementById('n').textContent=--left},1000)</script>`;
}

function showCountdownWindow(BrowserWindow, seconds, { onCancel, onNow }) {
  const win = new BrowserWindow({
    width: 420,
    height: 140,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    focusable: false,
    alwaysOnTop: true,
    show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.once('ready-to-show', () => win.showInactive());
  win.webContents.on('page-title-updated', (_event, title) => {
    if (title === 'cancel') onCancel();
    if (title === 'now') onNow();
  });
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(countdownHtml(seconds))}`);
  return {
    close() {
      if (!win.isDestroyed()) win.destroy();
    },
  };
}

module.exports = { showCountdownWindow, countdownHtml };
