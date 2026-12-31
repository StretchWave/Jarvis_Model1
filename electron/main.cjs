// Electron is a reconnectable client. Closing it leaves the local service running.
const {
  app,
  BrowserWindow,
  ipcMain,
  powerMonitor,
  Tray,
  Menu,
  globalShortcut,
  Notification,
  dialog,
  nativeImage,
  shell,
} = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const execFile = require("node:util").promisify(require("node:child_process").execFile);
const { waitForServerReady } = require("./readiness.cjs");

let mainWindow = null;
let backend = null;
let tray = null;
let isQuitting = false;
let backendRestarting = false;

const DEFAULT_PORT = process.env.JARVIS_PORT ? parseInt(process.env.JARVIS_PORT, 10) : 31415;
const platform = require("../src/platform.cjs");
const { connect } = require("../src/client.cjs");
let SERVER_URL;
function profileDirectory() {
  return app.isPackaged && !fs.existsSync(path.join(process.cwd(), ".jarvis_data", "jarvis.db"))
    ? app.getPath("userData") : process.cwd();
}
async function startBackend() {
  const cwd=profileDirectory();
  try { backend=await connect(cwd); }
  catch {
    const child=platform.startDetached(path.join(__dirname,"backend-entry.cjs"),cwd,{
      ...process.env,JARVIS_PORT:String(DEFAULT_PORT),JARVIS_HOST:"127.0.0.1",
      JARVIS_MODEL_GATEWAY:process.env.JARVIS_MODEL_GATEWAY || require("../package.json").jarvisDefaultGateway || "opencode"
    });
    let failure;
    child.on("error",error=>{failure=error;});
    const deadline=Date.now()+20000;
    while(Date.now()<deadline) {
      if(failure) throw failure;
      await new Promise(resolve=>setTimeout(resolve,250));
      try {backend=await connect(cwd);break;} catch {}
      if(child.exitCode!==null) throw new Error("Local service exited. Check the profile and port.");
    }
    if(!backend) throw new Error("Service startup timed out");
  }
  SERVER_URL=backend.url;
  await waitForServerReady(SERVER_URL+"/api/health",5000,200);
  await backend.post("/api/power?event="+(powerMonitor.isOnBatteryPower()?"battery":"ac"));
}
async function restartBackend() {
  if(backendRestarting) return;
  backendRestarting=true;
  try {
    const old=backend;
    backend=null;
    if(old) {
      await old.post("/api/shutdown").catch(()=>{});
      for(let i=0;i<50;i++) {
        try {await connect(profileDirectory());} catch {break;}
        await new Promise(resolve=>setTimeout(resolve,100));
      }
    }
    await startBackend();
    if(mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(SERVER_URL);
    else createWindow();
  } catch(error) {handleBackendCrash(-1,error.message);}
  finally {backendRestarting=false;}
}

function handleBackendCrash(code, details = "") {
  console.error(`[Electron] Backend unexpected termination (code=${code}): ${details}`);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("desktop:backend-error", {
      code,
      message: details || `Backend terminated unexpectedly (exit code: ${code}).`,
    });
  } else {
    dialog.showMessageBox({
      type: "error",
      title: "JARVIS Backend Error",
      message: "The JARVIS Core background service encountered an error.",
      detail: details || `Exit code: ${code}. You can restart the backend service.`,
      buttons: ["Restart Backend", "Quit Application"],
    }).then(({ response }) => {
      if (response === 0) {
        restartBackend();
      } else {
        app.quit();
      }
    });
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 680,
    minHeight: 480,
    title: "JARVIS",
    backgroundColor: "#07090e",
    frame: false,
    titleBarStyle: "hidden",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
    show: false,
  });

  mainWindow.webContents.session.webRequest.onBeforeSendHeaders((details,callback)=>{
    const target=new URL(details.url);
    if(backend && target.origin===backend.url && target.pathname.startsWith("/api/") &&
       details.webContentsId===mainWindow?.webContents.id) {
      details.requestHeaders.Authorization=backend.authorization;
    }
    callback({requestHeaders:details.requestHeaders});
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(console.error);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== SERVER_URL) event.preventDefault();
  });
  mainWindow.loadURL(SERVER_URL);

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function createTray() {
  try {
    // Generate minimal clean tray icon
    const iconPath = path.join(__dirname, "../public/favicon.ico");
    const trayIcon = fs.existsSync(iconPath)
      ? nativeImage.createFromPath(iconPath)
      : nativeImage.createEmpty();

    tray = new Tray(trayIcon);
    tray.setToolTip("JARVIS Desktop Assistant");

    const contextMenu = Menu.buildFromTemplate([
      {
        label: "Open JARVIS",
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      { type: "separator" },
      {
        label: "Local push-to-talk",
        click: () => mainWindow?.webContents.send("desktop:tray-action", "start-voice"),
      },
      {
        label: "Stop microphone",
        click: () => mainWindow?.webContents.send("desktop:tray-action", "stop-voice"),
      },
      {
        label: "Mute Speech",
        click: () => mainWindow?.webContents.send("desktop:tray-action", "mute-speech"),
      },
      {
        label: "New Session",
        click: () => mainWindow?.webContents.send("desktop:tray-action", "new-session"),
      },
      { type: "separator" },
      {
        label: "Restart Backend",
        click: () => restartBackend(),
      },
      {
        label: "Stop service and quit",
        click: async () => {
          if (backendRestarting || isQuitting) return;
          const { response } = await dialog.showMessageBox({
            type: "warning",
            message: "Stop the local service?",
            detail: "Active work may be interrupted. Phone updates will stop until you reopen JARVIS.",
            buttons: ["Keep running", "Stop service and quit"],
            defaultId: 0,
            cancelId: 0,
          });
          if (response !== 1 || backendRestarting || isQuitting) return;
          isQuitting = true;
          try {
            const client = await connect(profileDirectory());
            await client.post("/api/shutdown");
            app.quit();
          } catch {
            isQuitting = false;
            dialog.showErrorBox("JARVIS", "Could not confirm service shutdown. Check the service before closing.");
          }
        },
      },
      {
        label: "Quit desktop only (keep service running)",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);

    tray.setContextMenu(contextMenu);
    tray.on("double-click", () => {
      if (mainWindow) {
        if (mainWindow.isVisible()) {
          mainWindow.focus();
        } else {
          mainWindow.show();
        }
      }
    });
  } catch (err) {
    console.warn("[Electron] Tray creation note:", err.message);
  }
}

function registerShortcuts() {
  try {
    // Register global shortcut Ctrl+Space (or Cmd+Space on macOS)
    const shortcut = process.platform === "darwin" ? "Command+Shift+Space" : "CommandOrControl+Space";
    globalShortcut.register(shortcut, () => {
      if (!mainWindow) return;
      if (!mainWindow.isVisible() || mainWindow.isMinimized()) {
        mainWindow.show();
        mainWindow.restore();
        mainWindow.focus();
      } else {
        mainWindow.focus();
      }
      mainWindow.webContents.send("desktop:global-shortcut", "toggle");
    });
  } catch (err) {
    console.warn("[Electron] Failed to register global shortcut:", err.message);
  }
}

// IPC Handlers
const codingAppNames = ["OpenCode", "Antigravity", "Codex", "Freebuff", "DeepAI Code", "ADCode"];
let codingApps;
async function installedCodingApps() {
  if (process.platform !== "win32") return [];
  codingApps ??= (async () => {
    const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const { stdout } = await execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      "Get-StartApps | Where-Object Name -in 'OpenCode','Antigravity','Codex','Freebuff','DeepAI Code','ADCode' | Select-Object Name,AppID | ConvertTo-Json -Compress"],
      { windowsHide: true, timeout: 15000 });
    const apps = [JSON.parse(stdout.trim() || "[]")].flat();
    return codingAppNames.flatMap(name => {
      const match = apps.find(a => a.Name === name && a.AppID === "Google.Antigravity") || apps.find(a => a.Name === name);
      return match ? [{ name, appId: match.AppID }] : [];
    });
  })().catch(error => { codingApps = undefined; throw error; });
  return codingApps;
}
ipcMain.handle("dialog:pick-folder", async (event) => {
  if (event.senderFrame !== mainWindow?.webContents.mainFrame || !mainWindow || mainWindow.isDestroyed()) {
    throw new Error("Unavailable window");
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select project folder",
    properties: ["openDirectory", "createDirectory"],
  });
  return result.canceled || !result.filePaths.length ? null : result.filePaths[0];
});
ipcMain.handle("coding-apps:list", async () => (await installedCodingApps()).map(app => app.name));
ipcMain.handle("coding-apps:open", async (event, name) => {
  if (event.senderFrame !== mainWindow?.webContents.mainFrame || !codingAppNames.includes(name)) throw new Error("Unknown coding app.");
  const entry = (await installedCodingApps()).find(app => app.name === name);
  if (!entry) throw new Error("This app is unavailable.");
  const explorer = path.join(process.env.SystemRoot, "explorer.exe");
  // Windows resolves registered desktop shortcuts and packaged apps using the same AppsFolder identifier.
  const child = require("node:child_process").spawn(explorer, ["shell:AppsFolder\\" + entry.appId], { windowsHide: true, stdio: "ignore" });
  await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  child.unref();
});
ipcMain.on("window-minimize", () => mainWindow?.minimize());
ipcMain.on("window-maximize", () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow.maximize();
  }
});
ipcMain.on("window-close", () => mainWindow?.close());
ipcMain.handle("window-is-maximized", () => mainWindow?.isMaximized() || false);

ipcMain.on("desktop:restart-backend", () => {
  restartBackend();
});

ipcMain.on("desktop:notify", (_, payload = {}) => {
  const { title, body, urgency } = payload || {};
  const isAttention = urgency === "attention";
  if (isAttention) {
    try { shell.beep(); } catch {}
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
      try { mainWindow.flashFrame(true); } catch {}
    }
  }
  if (Notification.isSupported()) {
    const note = new Notification({
      title: title || "JARVIS",
      body: body || "",
      silent: false,
      urgency: isAttention ? "critical" : "normal",
    });
    note.on("click", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
    note.show();
  }
});

// App Lifecycle
app.whenReady().then(async () => {
  try { await startBackend(); }
  catch(error) {handleBackendCrash(-1,error.message);return;}
  for(const [name,event] of [["on-ac","ac"],["on-battery","battery"],["suspend","suspend"],["resume","resume"]]) {
    powerMonitor.on(name,()=>backend?.post("/api/power?event="+event).catch(()=>{}));
  }
  const monitor=setInterval(async()=>{
    if(!backend || backendRestarting || isQuitting) return;
    try {
      const ping=await fetch(backend.url+"/api/health",{signal:AbortSignal.timeout(3000)});
      if(!ping.ok) throw new Error("Health check failed");
    } catch {
      if(!backendRestarting && !isQuitting) {backend=null;handleBackendCrash(-1,"Connection lost");}
    }
  },10000);
  monitor.unref();
  createWindow();
  createTray();
  registerShortcuts();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("before-quit", () => {
  isQuitting = true;
  globalShortcut.unregisterAll();

});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    isQuitting = true;
    app.quit();
  }
});
