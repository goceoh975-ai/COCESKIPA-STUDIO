const { app, BrowserWindow, shell } = require('electron');
const fs = require('fs');
const path = require('path');

// Prevent ghost background instances on Windows
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

let mainWindow = null;

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    show: true,
    autoHideMenuBar: true,
    backgroundColor: '#111214',
    title: 'COCESKI GA STUDIO v3',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false,
    },
  });

  mainWindow = win;

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url && /^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  const distIndexPath = path.join(__dirname, 'dist', 'index.html');
  const rootIndexPath = path.join(__dirname, 'index.html');
  const targetHtml = fs.existsSync(distIndexPath) ? distIndexPath : rootIndexPath;

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    console.error('Failed to load UI:', errorCode, errorDescription, validatedURL);
    if (!fs.existsSync(distIndexPath)) {
      const errorHtml = `
        <!doctype html>
        <html>
          <body style="margin:0;background:#111214;color:#f4f4f5;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;">
            <div style="max-width:520px;padding:28px;border:1px solid #343840;border-radius:16px;background:#1c1e22;">
              <h2 style="margin:0 0 10px;color:#eab308;">COCESKI GA STUDIO v3</h2>
              <p style="margin:0 0 8px;">Failed to load application bundle (${errorCode}: ${errorDescription}).</p>
              <p style="margin:0;font-size:12px;color:#a1a1aa;">Expected: ${distIndexPath}</p>
            </div>
          </body>
        </html>
      `;
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(errorHtml)}`);
    }
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('Renderer process gone:', details.reason);
    if (!win.isDestroyed()) {
      win.loadFile(targetHtml).catch(() => {});
    }
  });

  win.loadFile(targetHtml).catch((err) => {
    console.error('loadFile error:', err);
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
