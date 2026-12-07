'use strict';

// ── Squirrel.Windows startup events (must run before anything else) ───────────
// electron-squirrel-startup handles install/update/uninstall events, creates
// Desktop and Start Menu shortcuts on install/update, and removes them on
// uninstall. Returns true when it handled an event (app must quit immediately).
if (require('electron-squirrel-startup')) {
  require('electron').app.quit();
  process.exit(0);
}

// ── Startup log (Windows only — helps diagnose silent crashes) ───────────────
if (process.platform === 'win32') {
  const logPath = require('path').join(
    process.env.APPDATA || process.env.LOCALAPPDATA || '.', 'aims-startup.log'
  );
  const logLine = (msg) => {
    try {
      require('fs').appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
    } catch {}
  };
  logLine(`Starting AIMS v${require('../package.json').version}`);
  logLine(`args: ${process.argv.join(' ')}`);
  process.on('uncaughtException',  (e) => { logLine(`CRASH: ${e.stack}`); console.error(e); });
  process.on('unhandledRejection', (e) => { logLine(`REJECTION: ${e}`);   console.error(e); });
} else {
  process.on('uncaughtException',  (e) => console.error('[main] uncaughtException:', e.stack));
  process.on('unhandledRejection', (e) => console.error('[main] unhandledRejection:', e));
}

const { app, BrowserWindow, ipcMain, shell, Notification, screen } = require('electron');
const path = require('path');
const fs   = require('fs');

const store = require('./store');
const PrintAgent = require('./print-agent');
const { createTray, updateTrayState, setUpdateAvailable } = require('./tray');
const updates = require('./update-check');
const { startLocalApi, stopLocalApi } = require('./local-api');
const { setAutoStart } = require('./auto-start');
const { forwardScrollRelease } = require('./swipe-release');
const { printPdf } = require('./pdf-print');

// ── Chromium performance flags (must be set before app is ready) ──────────────
// Prevent Chromium from throttling JS timers / animations when the window loses
// focus (the most common cause of "app feels slow after Alt+Tab").
app.commandLine.appendSwitch('disable-renderer-backgrounding');
// Use the GPU for 2-D canvas and rasterisation — faster painting for MUI / charts.
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-accelerated-2d-canvas');
// macOS: opt into the Metal GPU API for lower-overhead rendering.
if (process.platform === 'darwin') {
  app.commandLine.appendSwitch('enable-features', 'Metal');
}
// Avoid a quirk on some Windows/Linux GPU drivers where Chromium falls back to
// software rendering despite a capable GPU being present.
if (process.platform !== 'darwin') {
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
}

// Updates are announced, never installed behind the user's back — see update-check.js.

// ── Single instance lock ──────────────────────────────────────────────────────
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// ── Global state ──────────────────────────────────────────────────────────────
let mainWin            = null;
let settingsWin        = null;
let customerDisplayWin = null;
const agent = new PrintAgent();

// ── Display helpers ───────────────────────────────────────────────────────────

function getDisplayList() {
  const primary = screen.getPrimaryDisplay();
  return screen.getAllDisplays().map(d => ({
    id:        String(d.id),
    label:     `${d.size.width}×${d.size.height}${d.id === primary.id ? ' (Primary)' : ''}`,
    width:     d.size.width,
    height:    d.size.height,
    isPrimary: d.id === primary.id,
  }));
}

function notifyDisplaysChanged() {
  const displays = getDisplayList();
  if (settingsWin) settingsWin.webContents.send('displays-changed', displays);
  // If the customer display was on a screen that got disconnected, close it
  if (customerDisplayWin && !customerDisplayWin.isDestroyed()) {
    const cfg = store.getConfig();
    if (cfg.customerDisplayId) {
      const still = screen.getAllDisplays().find(d => String(d.id) === cfg.customerDisplayId);
      if (!still) closeCustomerDisplay();
    }
  }
}

function autoOpenCustomerDisplay() {
  if (customerDisplayWin && !customerDisplayWin.isDestroyed()) return;
  const primary = screen.getPrimaryDisplay();
  const extended = screen.getAllDisplays().find(d => d.id !== primary.id);
  if (extended) createCustomerDisplayWindow(String(extended.id));
}

function closeCustomerDisplay() {
  if (customerDisplayWin && !customerDisplayWin.isDestroyed()) customerDisplayWin.destroy();
  customerDisplayWin = null;
}

function createCustomerDisplayWindow(displayId) {
  // If already open, just focus it
  if (customerDisplayWin && !customerDisplayWin.isDestroyed()) {
    customerDisplayWin.focus();
    return;
  }

  const cfg         = store.getConfig();
  const allDisplays = screen.getAllDisplays();
  const primary     = screen.getPrimaryDisplay();

  // Pick target display: explicit id → first non-primary → primary fallback
  let target = displayId
    ? allDisplays.find(d => String(d.id) === displayId)
    : null;
  if (!target) target = allDisplays.find(d => d.id !== primary.id);
  if (!target) target = primary;

  const { x, y, width, height } = target.bounds;
  const baseUrl = cfg.appUrl || 'https://aaimsoft.com';
  const mode    = cfg.customerDisplayMode || 'external';
  const url     = mode === 'duplicate' ? baseUrl : `${baseUrl}/customer-display`;

  const iconP = path.join(__dirname, '..', 'assets', 'icon.png');

  customerDisplayWin = new BrowserWindow({
    x, y, width, height,
    frame:   false,
    title:   'AIMS Customer Display',
    icon:    fs.existsSync(iconP) ? iconP : undefined,
    webPreferences: {
      nodeIntegration:    false,
      contextIsolation:   true,
      backgroundThrottling: false,
      v8CacheOptions:     'code',
      spellcheck:         false,
    },
  });

  customerDisplayWin.setBounds({ x, y, width, height });
  customerDisplayWin.loadURL(url);

  customerDisplayWin.on('closed', () => { customerDisplayWin = null; });
}

// ── App lifecycle ─────────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  screen.on('display-added', () => { notifyDisplaysChanged(); autoOpenCustomerDisplay(); });
  screen.on('display-removed',         notifyDisplaysChanged);
  screen.on('display-metrics-changed', notifyDisplaysChanged);

  // Tray icon — shows agent status, gives access to Settings and Quit
  createTray({
    onShowApp:    showMainWindow,
    onSettings:   openSettings,
    onQuit:       () => app.quit(),
    onCheckUpdates: updates.checkNow,
    onUpdateClick:  updates.promptToDownload,
  });
  updates.start((info) => setUpdateAvailable(info));
  // No print agent configured: show a neutral "not set up" state, not "Disconnected".
  if (!store.hasCredentials()) updateTrayState('not_configured');

  // Start local HTTP API — BrowserWindow callbacks wired directly
  startLocalApi(agent, store, {
    onGetPrinters: (cb) => {
      const win = mainWin || settingsWin || new BrowserWindow({ show: false });
      const owned = !mainWin && !settingsWin;
      win.webContents.getPrintersAsync().then((printers) => {
        if (owned) win.destroy();
        cb(printers.map((p) => ({
          name: p.name, displayName: p.displayName, isDefault: p.isDefault, status: p.status,
        })));
      }).catch(() => { if (owned) win.destroy(); cb([]); });
    },
    onPrintSilent: (payload, cb) => {
      const { printer_name, data_b64 } = payload;
      if (!data_b64) return cb({ ok: false, error: 'Missing data_b64' });
      const win = new BrowserWindow({ show: false });
      const html = `<pre>${Buffer.from(data_b64, 'base64').toString('utf8')}</pre>`;
      win.loadURL(`data:text/html,${encodeURIComponent(html)}`);
      win.webContents.once('did-finish-load', () => {
        win.webContents.print(
          { silent: true, printBackground: false, deviceName: printer_name || '' },
          (success, reason) => { win.destroy(); cb({ ok: success, reason: reason ?? null, printer: printer_name }); }
        );
      });
    },
    onRestartAgent: () => { agent.stop(); if (store.hasCredentials()) startAgent(); },
  });

  // The AIMS window is always the primary screen. Settings (print agent setup)
  // opens only when the user picks "Settings" from the tray menu.
  createMainWindow();
  // Auto-open customer display on extended monitor if one is present
  if (store.hasCredentials()) autoOpenCustomerDisplay();

  // Start print agent if already configured
  if (store.hasCredentials()) startAgent();

  // Apply auto-start preference
  setAutoStart(store.getConfig().autoStart);
});

// Desktop shortcut / Start Menu launched while the app is already running.
app.on('second-instance', showMainWindow);

// macOS: fires on launch AND when clicking the Dock icon.
app.on('activate', () => { if (app.isReady()) showMainWindow(); });

app.on('window-all-closed', () => {
  // Keep the app (and print agent) running when all windows are closed
  // Do NOT call app.quit() here — tray keeps the app alive
});

app.on('before-quit', () => {
  // Lets the main window's close handler know it should really close.
  app.isQuitting = true;
  closeCustomerDisplay();
  agent.stop();
  stopLocalApi();
});

// ── Window helpers ────────────────────────────────────────────────────────────

// Always bring the AIMS window forward — recreate it if it was closed.
function showMainWindow() {
  if (mainWin && !mainWin.isDestroyed()) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
  } else {
    mainWin = null;
    createMainWindow();
  }
}

// ── Main window (AIMS web app) ────────────────────────────────────────────────

function createMainWindow() {
  if (mainWin) { mainWin.show(); mainWin.focus(); return; }

  const iconP   = path.join(__dirname, '..', 'assets', 'icon.png');
  const primary = screen.getPrimaryDisplay();
  const { x: wa_x, y: wa_y, width: wa_w, height: wa_h } = primary.workArea;
  const winW = Math.min(1280, wa_w);
  const winH = Math.min(800,  wa_h);

  mainWin = new BrowserWindow({
    x:         Math.round(wa_x + (wa_w - winW) / 2),
    y:         Math.round(wa_y + (wa_h - winH) / 2),
    width:     winW,
    height:    winH,
    minWidth:  900,
    minHeight: 600,
    title:     'AIMS — Main',
    icon:      fs.existsSync(iconP) ? iconP : undefined,
    // Don't show a blank window while the page loads — paint first, then reveal.
    show:            false,
    // Hide the native menu bar on Windows/Linux (Access key Alt to toggle it).
    autoHideMenuBar: true,
    webPreferences: {
      // Swipe right to go back, like in a browser (two fingers on a touchpad, one or two on a touchscreen).
      preload:            path.join(__dirname, 'swipe-back.js'),
      nodeIntegration:    false,
      contextIsolation:   true,
      allowRunningInsecureContent: false,
      // Keep timers/animations running at full speed even when the window loses focus
      backgroundThrottling: false,
      // Cache compiled V8 bytecode — speeds up JS parse on subsequent loads
      v8CacheOptions: 'code',
      // Disable the background spellcheck thread — useless in a POS app
      spellcheck: false,
    },
  });

  forwardScrollRelease(mainWin.webContents);

  // Show once painted to avoid a white flash — but never rely on ready-to-show
  // alone: on some Windows machines it never fires for the first load, which
  // left the AIMS window hidden (only Settings reachable) until a reload.
  // Whichever comes first shows it: first paint, load finished, load failed,
  // or a short fallback timer.
  const win = mainWin;
  const reveal = () => { if (!win.isDestroyed() && !win.isVisible()) win.show(); };
  win.once('ready-to-show', reveal);
  win.webContents.once('did-finish-load', reveal);
  const revealTimer = setTimeout(reveal, 3000);
  win.once('closed', () => clearTimeout(revealTimer));

  const appUrl = store.getConfig().appUrl || 'https://aaimsoft.com';

  // No internet yet (e.g. auto-start at Windows login before Wi-Fi connects):
  // show the window and keep retrying instead of sitting on a blank page.
  let retryTimer = null;
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = aborted by a newer navigation
    console.warn(`[main] load failed (${code} ${desc}) for ${url}; retrying in 5s`);
    reveal();
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (!win.isDestroyed()) win.loadURL(store.getConfig().appUrl || appUrl).catch(() => {});
    }, 5000);
  });
  win.once('closed', () => clearTimeout(retryTimer));

  // loadURL rejects on a failed load; did-fail-load above already handles it.
  win.loadURL(appUrl).catch(() => {});

  // Open external links (target=_blank) in the system browser, not a new window
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // ── Back / forward keyboard shortcuts ──────────────────────────────────────
  // The app has no browser chrome, so we wire up the standard navigation keys:
  //   macOS : Cmd+[ (back)  / Cmd+] (forward)
  //   Win/Linux: Alt+Left   / Alt+Right
  // These match what Chrome / Firefox use, so muscle memory carries over.
  mainWin.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const isMac = process.platform === 'darwin';
    const isBack = isMac
      ? input.meta && (input.key === '[' || input.key === 'ArrowLeft')
      : input.alt  &&  input.key === 'ArrowLeft';
    const isForward = isMac
      ? input.meta && (input.key === ']' || input.key === 'ArrowRight')
      : input.alt  &&  input.key === 'ArrowRight';

    if (isBack && mainWin.webContents.canGoBack()) {
      event.preventDefault();
      mainWin.webContents.goBack();
    } else if (isForward && mainWin.webContents.canGoForward()) {
      event.preventDefault();
      mainWin.webContents.goForward();
    }
  });

  // Hide to tray on close — print agent keeps running
  mainWin.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWin.hide();
    }
  });

  mainWin.on('closed', () => { mainWin = null; });
}

// ── Settings window (print agent config) ─────────────────────────────────────

function openSettings() {
  if (settingsWin) { settingsWin.show(); settingsWin.focus(); return; }

  const iconP = path.join(__dirname, '..', 'assets', 'icon.png');

  settingsWin = new BrowserWindow({
    width:       520,
    height:      620,
    resizable:   false,
    title:       'AIMS — Settings',
    icon:        fs.existsSync(iconP) ? iconP : undefined,
    alwaysOnTop: true,
    webPreferences: {
      preload:          path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration:  false,
    },
  });

  // Pop to front once, then release always-on-top so the user can move it behind other windows
  settingsWin.once('ready-to-show', () => {
    settingsWin.show();
    settingsWin.focus();
    setTimeout(() => { if (settingsWin && !settingsWin.isDestroyed()) settingsWin.setAlwaysOnTop(false); }, 2000);
  });

  settingsWin.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Settings is a secondary window: closing it really closes it (it is rebuilt
  // on the next "Settings" click) and never affects the AIMS window.
  settingsWin.on('closed', () => { settingsWin = null; });
}

// ── Print agent ───────────────────────────────────────────────────────────────

function startAgent() {
  const { wsUrl } = store.getConfig();
  const token = store.loadToken();
  if (!token || !wsUrl) return;

  agent.removeAllListeners();

  agent.on('state', (state) => {
    updateTrayState(state);
    if (settingsWin) settingsWin.webContents.send('agent-state', state);
  });

  agent.on('log', (level, msg) => {
    if (settingsWin) settingsWin.webContents.send('agent-log', { level, msg });
    console[level === 'warn' ? 'warn' : 'log'](`[agent] ${msg}`);
  });

  agent.on('job-done', ({ ok, printer_name }) => {
    if (Notification.isSupported()) {
      new Notification({
        title: ok ? 'Print successful' : 'Print failed',
        body:  ok ? `Sent to ${printer_name}` : `Could not reach ${printer_name}`,
        silent: true,
      }).show();
    }
  });

  agent.start(wsUrl, token);
}

// ── IPC handlers (settings renderer → main) ───────────────────────────────────

// Manual PDF print from the web app: system dialog, paper sized to the PDF.
ipcMain.handle('print-pdf', (event, bytes) => {
  if (mainWin && event.sender !== mainWin.webContents) return { ok: false, error: 'untrusted sender' };
  return printPdf(bytes);
});

ipcMain.handle('get-config', () => ({
  ...store.getConfig(),
  hasCredentials: store.hasCredentials(),
  agentState:     agent.state,
}));

ipcMain.handle('import-config', (_event, obj) => {
  try {
    store.importAgentConfig(obj);
    agent.stop();
    startAgent();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('save-config', (_event, updates) => {
  store.setConfig(updates);
  if ('autoStart' in updates) setAutoStart(updates.autoStart);
  // If appUrl changed, reload the main window
  if ('appUrl' in updates && mainWin) mainWin.loadURL(updates.appUrl);
  return { ok: true };
});

ipcMain.handle('open-aims', () => showMainWindow());

ipcMain.handle('get-printers', async () => {
  const win = mainWin || settingsWin || new BrowserWindow({ show: false });
  const owned = !mainWin && !settingsWin;
  try {
    const printers = await win.webContents.getPrintersAsync();
    return printers;
  } finally {
    if (owned) win.destroy();
  }
});

ipcMain.handle('restart-agent', () => {
  agent.stop();
  if (store.hasCredentials()) startAgent();
  return { ok: true };
});

ipcMain.handle('get-displays', () => getDisplayList());

ipcMain.handle('get-customer-display-status', () => ({
  open:      !!customerDisplayWin && !customerDisplayWin.isDestroyed(),
  displayId: store.getConfig().customerDisplayId || null,
  mode:      store.getConfig().customerDisplayMode || 'external',
}));

ipcMain.handle('open-customer-display', (_event, displayId) => {
  if (displayId) store.setConfig({ customerDisplayId: displayId });
  createCustomerDisplayWindow(displayId || store.getConfig().customerDisplayId);
  return { ok: true };
});

ipcMain.handle('close-customer-display', () => {
  closeCustomerDisplay();
  return { ok: true };
});

ipcMain.handle('set-customer-display-mode', (_event, mode) => {
  store.setConfig({ customerDisplayMode: mode });
  // Reload if already open so the URL updates immediately
  if (customerDisplayWin && !customerDisplayWin.isDestroyed()) {
    const cfg     = store.getConfig();
    const baseUrl = cfg.appUrl || 'https://aaimsoft.com';
    const url     = mode === 'duplicate' ? baseUrl : `${baseUrl}/customer-display`;
    customerDisplayWin.loadURL(url);
  }
  return { ok: true };
});
