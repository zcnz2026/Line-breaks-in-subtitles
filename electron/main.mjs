import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, shell } from "electron";
import { startWorkbenchServer } from "../server/main.mjs";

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

      const { server, url } = await startWorkbenchServer({
        openBrowser: false,
        isDev: false,
      });
      httpServer = server;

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
        if (/^https?:\/\//i.test(targetUrl) && !targetUrl.startsWith("http://127.0.0.1:")) {
          shell.openExternal(targetUrl);
          return { action: "deny" };
        }
        return { action: "allow" };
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
