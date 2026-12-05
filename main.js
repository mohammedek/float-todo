const { app, BrowserWindow, ipcMain, globalShortcut, Tray, Menu, nativeImage, screen, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');

let mainWindow;
let overlayWindow;
let tray;
let eyeWindow;
let monitorProcess = null;
let monitorEnabled = true;

// Window dimensions
const EXPANDED_WIDTH = 340;
const EXPANDED_HEIGHT = 440;
const COMPACT_WIDTH = 260;
const COMPACT_HEIGHT = 48;

// Full-screen cat overlay state
let lastCats = [];
let catRects = [];
let overlayInteractive = false;
let cursorWatcher = null;
let lastNotifiedIds = '';
let fileWatcher = null;
let isWritingTodos = false;

const dataPath = path.join(app.getPath('userData'), 'todos.json');

function loadTodos() {
  try {
    if (fs.existsSync(dataPath)) {
      return JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    }
  } catch (e) {
    console.error('Error loading todos:', e);
  }
  return [];
}

function saveTodos(todos) {
  try {
    fs.writeFileSync(dataPath, JSON.stringify(todos, null, 2));
  } catch (e) {
    console.error('Error saving todos:', e);
  }
}

function createWindow() {
  const { width: screenWidth } = screen.getPrimaryDisplay().workAreaSize;

  mainWindow = new BrowserWindow({
    width: EXPANDED_WIDTH,
    height: EXPANDED_HEIGHT,
    x: screenWidth - EXPANDED_WIDTH - 20,
    y: 80,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: true,
    vibrancy: 'under-window',
    visualEffectState: 'active',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  mainWindow.loadFile('index.html');
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  mainWindow.setAlwaysOnTop(true, 'floating', 1);
  mainWindow.setFullScreenable(false);

  // Start watching for external changes (Hermes agent, Telegram)
  watchTodosFile();

  mainWindow.on('blur', () => {
    mainWindow.setOpacity(0.95);
  });

  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow.webContents.send('request-cats-sync');
  });
}

// Small "eye" widget at top center — indicates monitoring status
function createEyeWindow() {
  const { width: screenWidth } = screen.getPrimaryDisplay().workAreaSize;
  eyeWindow = new BrowserWindow({
    width: 60,
    height: 70,
    x: Math.round(screenWidth / 2 - 30),
    y: 8,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false }
  });
  eyeWindow.loadFile('eye.html');
  eyeWindow.setIgnoreMouseEvents(false);
}

function startMonitor() {
  if (monitorProcess) return;
  const monitorDir = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'monitor')
    : path.join(__dirname, 'monitor');
  const scriptPath = path.join(monitorDir, 'monitor.py');
  if (!fs.existsSync(scriptPath)) {
    console.error('monitor.py not found');
    return;
  }
  const env = { ...process.env };
  if (!env.HERMES_PATH) {
    const hermesBin = path.join(process.env.HOME, '.local', 'bin', 'hermes');
    if (fs.existsSync(hermesBin)) env.HERMES_PATH = hermesBin;
  }
  if (!env.HERMES_TARGET) env.HERMES_TARGET = 'telegram:EK';
  // load hermes env
  const hermesEnvPath = path.join(process.env.HOME, '.hermes', '.env');
  if (fs.existsSync(hermesEnvPath)) {
    for (const line of fs.readFileSync(hermesEnvPath, 'utf8').split('\n')) {
      if (line.includes('=') && !line.trim().startsWith('#')) {
        const [k, v] = line.split('=');
        env[k.trim()] = (v || '').trim();
      }
    }
  }
  monitorProcess = require('child_process').spawn('python3', [scriptPath], { env, detached: false });
  monitorProcess.stdout.on('data', (d) => console.log('[monitor]', d.toString().trim()));
  monitorProcess.stderr.on('data', (d) => console.error('[monitor]', d.toString().trim()));
  monitorProcess.on('exit', (code) => { monitorProcess = null; });
  monitorEnabled = true;
  if (eyeWindow) eyeWindow.webContents.send('monitor-status', true);
}

function stopMonitor() {
  if (monitorProcess) {
    monitorProcess.kill();
    monitorProcess = null;
  }
  monitorEnabled = false;
  if (eyeWindow) eyeWindow.webContents.send('monitor-status', false);
}

// Full-screen, transparent, click-through window where the cats roam
function createOverlayWindow() {
  const { x, y, width, height } = screen.getPrimaryDisplay().bounds;

  overlayWindow = new BrowserWindow({
    x,
    y,
    width,
    height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    acceptFirstMouse: true,
    show: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: false
    }
  });

  overlayWindow.webContents.on('did-finish-load', () => {
    overlayWindow.webContents.send('cats-sync', lastCats);
  });

  overlayWindow.loadFile('overlay.html');
  overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWindow.showInactive();

  overlayWindow.on('closed', () => {
    overlayWindow = null;
  });

  startCursorWatcher();
}

// Watch todos.json for external changes (e.g., from Hermes agent via Telegram)
function watchTodosFile() {
  if (fileWatcher) {
    fileWatcher.close();
    fileWatcher = null;
  }
  try {
    fileWatcher = fs.watch(dataPath, { persistent: true }, (eventType) => {
      if (isWritingTodos) return; // ignore our own writes
      // Debounce: notify renderer to reload
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('todos-changed');
      }
    });
  } catch (e) {
    console.error('File watch error:', e);
  }
}
function notifyPendingTasks(cats) {
  if (!Array.isArray(cats) || cats.length === 0) return;

  const ids = cats.map(c => c.id).join(',');
  if (ids === lastNotifiedIds) return; // no change
  lastNotifiedIds = ids;

  const names = cats.slice(0, 5).map(c => c.pet ? `${c.text} (${c.pet})` : c.text).join(', ');
  const body = cats.length === 1
    ? (cats[0].pet ? `${cats[0].text} — ${cats[0].pet} is waiting for you` : cats[0].text)
    : `${cats.length} pending: ${names}${cats.length > 5 ? '…' : ''}`;

  // macOS native notification — motivating, slightly uncomfortable
  try {
    if (Notification.isSupported()) {
      const n = new Notification({
        title: cats.length === 1 ? 'Float Todo — 1 task pending' : `Float Todo — ${cats.length} tasks pending`,
        body: cats.length === 1
          ? `Don't let "${cats[0].text}" sit there. Knock it out now.`
          : `${cats.length} tasks waiting. Pick one and start. No excuses.`,
        silent: true
      });
      n.show();
    }
  } catch (e) {
    console.error('Notification error:', e);
  }

  // Text-to-speech: "Hi Mohammed, you have N pending tasks from [date] to [date]. You have been pending that for X days."
  try {
    const oldestDate = cats.reduce((oldest, t) => {
      const d = new Date(t.createdAt || Date.now());
      return d < oldest ? d : oldest;
    }, new Date());
    const today = new Date();
    const daysPending = Math.max(1, Math.ceil((today - oldestDate) / (1000 * 60 * 60 * 24)));
    const fromDate = oldestDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    const toDate = today.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    const speechText = cats.length === 1
      ? `Hi Mohammed, you have 1 pending task from ${fromDate} to ${toDate}. You have been pending that for ${daysPending} day${daysPending === 1 ? '' : 's'}.`
      : `Hi Mohammed, you have ${cats.length} pending tasks from ${fromDate} to ${toDate}. You have been pending that for ${daysPending} days.`;
    exec(`say "${speechText.replace(/"/g, '\\\"')}"`, { timeout: 15000 }, (err) => {
      if (err) console.error('TTS error:', err.message);
    });
  } catch (e) {
    console.error('TTS error:', e);
  }

  // Share to the Hermes agent (Telegram reminder) — optional, requires HERMES_PATH env var
  const hermes = process.env.HERMES_PATH || '';
  const hermesTarget = process.env.HERMES_TARGET || '';
  const hermesMessage = `Float Todo reminder — ${cats.length} pending task${cats.length === 1 ? '' : 's'}: ${names}. Don't let these sit. Pick one and start now.`;
  if (hermes && hermesTarget) {
    const cmd = `${hermes} send --to ${hermesTarget} ${JSON.stringify(hermesMessage)}`;
    exec(cmd, { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) console.error('Hermes send error:', err.message, stderr);
    });
  }
}
// Everywhere else the overlay stays fully click-through.
function startCursorWatcher() {
  if (cursorWatcher) return;

  cursorWatcher = setInterval(() => {
    if (!overlayWindow || overlayWindow.isDestroyed() || !overlayWindow.isVisible()) {
      setOverlayInteractive(false);
      return;
    }
    const point = screen.getCursorScreenPoint();
    const [winX, winY] = overlayWindow.getPosition();

    const hovering = catRects.some(rect => {
      const left = winX + rect.x;
      const top = winY + rect.y;
      return point.x >= left && point.x <= left + rect.w &&
             point.y >= top && point.y <= top + rect.h;
    });

    setOverlayInteractive(hovering);
  }, 80);
}

function setOverlayInteractive(on) {
  if (on === overlayInteractive) return;
  overlayInteractive = on;
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.setIgnoreMouseEvents(!on, { forward: true });
    if (!on) {
      // Reset hover state on all cats so they resume moving
      overlayWindow.webContents.send('hover-end');
    }
  }
}

function setAppVisible(visible) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (visible) {
      mainWindow.show();
      mainWindow.focus();
    } else {
      mainWindow.hide();
    }
  }

  if (overlayWindow && !overlayWindow.isDestroyed()) {
    // Cats keep wandering 24/7 while there are pending tasks, even when
    // the main window is hidden.
    if (visible || lastCats.length > 0) {
      overlayWindow.showInactive();
    } else {
      overlayWindow.hide();
    }
  }
}

// Resize window from renderer
ipcMain.on('resize-window', (event, { width, height }) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const [currentX, currentY] = mainWindow.getPosition();
    const { width: screenWidth } = screen.getPrimaryDisplay().workAreaSize;

    // Keep right-aligned
    const newX = screenWidth - width - 20;

    mainWindow.setBounds({
      x: newX,
      y: currentY,
      width,
      height
    }, true);
  }
});

// Cats: forward pending tasks to the overlay
ipcMain.on('sync-cats', (event, cats) => {
  lastCats = Array.isArray(cats) ? cats : [];
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.webContents.send('cats-sync', lastCats);
  }
  notifyPendingTasks(lastCats);
});

// Cats: live hit rectangles from the overlay
ipcMain.on('cat-positions', (event, rects) => {
  catRects = Array.isArray(rects) ? rects : [];
});


// Cats: a pet was double-clicked -> show the todo panel
ipcMain.on('show-app', () => {
  setAppVisible(true);
});

// Cats: a cat was clicked, complete its task in the main window
ipcMain.on('cat-complete', (event, id) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('complete-task', id);
  }
});

function createTray() {
  tray = new Tray(nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAABHNCSVQICAgIfAhkiAAAAAlwSFlzAAAAdgAAAHYBTnsmCAAAABl0RVh0U29mdHdhcmUAd3d3Lmlua3NjYXBlLm9yZ5vuPBoAAADFSURBVDiNpZMxDoJAEEXfLhSewITCxsYLeAMPYGHDAWw8gZ7A0ptwAhsbG09gYUFiYcIJaGyMv0AGCCyuTjLJ7sz8+TszuwH/lFjBqwEsgC2wAjJgqPO5Ep0WLoEYmABbYKzzJfCgxG2Ny6kSZzquFLwBX0qcAE8KvmmhDIjUfwQ8K/GMDnJgHxgpcQYgMADOgFPF3gAnCvaAG2CuxBmwSIGpzisB6FO9BqMQuFXiHYD0r3sNRvX3rwZ/kDQH8a3Ef+oL9RJF59d9M88AAAAASUVORK5CYII='
  ));

  tray.setToolTip('Floating Todo');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show/Hide',
      click: () => {
        setAppVisible(!mainWindow.isVisible());
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('click', () => {
    setAppVisible(!mainWindow.isVisible());
  });
}

ipcMain.on('monitor-toggle', (event, enabled) => {
  if (enabled) startMonitor(); else stopMonitor();
});

ipcMain.handle('monitor-status', () => monitorEnabled);

app.whenReady().then(() => {
  createWindow();
  createOverlayWindow();
  createEyeWindow();
  startMonitor();
  createTray();

  // Global shortcut to toggle visibility
  globalShortcut.register('CommandOrControl+Shift+T', () => {
    setAppVisible(!mainWindow.isVisible());
  });

});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (cursorWatcher) {
    clearInterval(cursorWatcher);
    cursorWatcher = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// IPC handlers for todo operations
ipcMain.handle('load-todos', () => {
  return loadTodos();
});

ipcMain.handle('save-todos', (event, todos) => {
  isWritingTodos = true;
  saveTodos(todos);
  // Reset flag after a short delay to allow the watcher to settle
  setTimeout(() => { isWritingTodos = false; }, 200);
  return true;
});

// Game state persistence
const gameDataPath = path.join(app.getPath('userData'), 'game.json');

ipcMain.handle('load-game', () => {
  try {
    if (fs.existsSync(gameDataPath)) {
      return JSON.parse(fs.readFileSync(gameDataPath, 'utf8'));
    }
  } catch (e) {
    console.error('Error loading game:', e);
  }
  return null;
});

ipcMain.handle('save-game', (event, game) => {
  try {
    fs.writeFileSync(gameDataPath, JSON.stringify(game, null, 2));
    return true;
  } catch (e) {
    console.error('Error saving game:', e);
    return false;
  }
});

ipcMain.on('close-app', () => {
  setAppVisible(false);
});

ipcMain.on('minimize-app', () => {
  setAppVisible(false);
});
