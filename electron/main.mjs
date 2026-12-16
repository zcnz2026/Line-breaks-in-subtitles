import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, safeStorage, session, shell } from "electron";
import { startWorkbenchServer } from "../server/main.mjs";
import { configureNativeSafeStorage } from "../server/secret-store.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow = null;
let httpServer = null;

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      process.env.WORKBENCH_USER_DATA_DIR = app.getPath("userData");
      process.env.WORKBENCH_DIST_DIR = path.resolve(__dirname, "..", "dist");

      // Prefer Electron native safeStorage (Windows DPAPI / macOS Keychain API / Linux Secret Service)
      // avoiding PowerShell subprocess overhead and macOS CLI argument exposure.
      if (safeStorage.isEncryptionAvailable()) {
        configureNativeSafeStorage(safeStorage);
      }

      const { server, url, port } = await startWorkbenchServer({
        openBrowser: false,
        isDev: false,
      });
      httpServer = server;
      const allowedOrigin = `http://127.0.0.1:${port}`;

      // Deny sensitive browser permissions (camera, mic, geolocation, USB, HID, clipboard-read, etc.)
      const ALLOWED_RENDERER_PERMISSIONS = new Set(["clipboard-sanitized-write"]);
      session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
        callback(ALLOWED_RENDERER_PERMISSIONS.has(permission));
      });
      if (typeof session.defaultSession.setPermissionCheckHandler === "function") {
        session.defaultSession.setPermissionCheckHandler((_wc, permission) =>
          ALLOWED_RENDERER_PERMISSIONS.has(permission),
        );
      }

      mainWindow = new BrowserWindow({
        width: 1420,
        height: 880,
        minWidth: 1024,
        minHeight: 680,
        title: `字幕断行工作台 v${app.getVersion()}`,
        autoHideMenuBar: true,
        backgroundColor: "#f8fafc",
        icon: path.resolve(__dirname, "..", "build", "icon.png"),
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });

      mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
        try {
          const parsed = new URL(String(targetUrl || ""));
          if (
            (parsed.protocol === "https:" || parsed.protocol === "http:") &&
            parsed.origin !== allowedOrigin &&
            !/[\r\n\0]/.test(parsed.toString())
          ) {
            shell.openExternal(parsed.toString());
          }
        } catch {
          // ignore invalid URLs
        }
        return { action: "deny" };
      });

      mainWindow.webContents.on("will-navigate", (event, navUrl) => {
        try {
          const parsed = new URL(navUrl);
          if (parsed.origin === allowedOrigin) return;
        } catch {
          // block malformed URL
        }
        event.preventDefault();
      });

      await mainWindow.loadURL(url);

      mainWindow.on("closed", () => {
        mainWindow = null;
      });
    } catch (err) {
      dialog.showErrorBox(
        "字幕断行工作台启动失败",
        err instanceof Error ? err.stack || err.message : String(err),
      );
      app.quit();
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("before-quit", () => {
    if (httpServer) {
      try {
        httpServer.close();
      } catch {
        // ignore
      }
      httpServer = null;
    }
  });
}
