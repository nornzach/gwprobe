import { existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";
import { discoverPacks, loadPlugins } from "../dist/packs.js";
import { startUi } from "../dist/ui/server.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..");

let mainWindow = null;
let uiServer = null;
let reportsDir = "";

function resolvePaths() {
  const packaged = app.isPackaged;
  const resourcesRoot = packaged ? process.resourcesPath : repoRoot;
  const dataRoot = packaged ? app.getPath("userData") : repoRoot;
  const outDir = join(dataRoot, "out");
  const baselinesDir = join(dataRoot, "baselines");
  mkdirSync(outDir, { recursive: true });
  mkdirSync(baselinesDir, { recursive: true });
  return {
    resourcesRoot,
    targetsFile: join(dataRoot, "targets.yaml"),
    envFile: join(dataRoot, ".env"),
    outDir,
    baselinesDir,
    probesDir: join(resourcesRoot, "probes"),
    packsRoot: join(resourcesRoot, "packs"),
    profilesDir: join(resourcesRoot, "profiles"),
  };
}

function buildMenu() {
  const isMac = process.platform === "darwin";
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about", label: "关于 gwprobe" },
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit", label: "退出 gwprobe" },
            ],
          },
        ]
      : []),
    {
      label: "文件",
      submenu: [
        {
          label: "打开报告目录",
          accelerator: "CmdOrCtrl+Shift+O",
          click: () => reportsDir && shell.openPath(reportsDir),
        },
        { type: "separator" },
        isMac ? { role: "close", label: "关闭窗口" } : { role: "quit", label: "退出" },
      ],
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "selectAll", label: "全选" },
      ],
    },
    {
      label: "视图",
      submenu: [
        { role: "reload", label: "刷新" },
        { role: "forceReload", label: "强制刷新" },
        { role: "toggleDevTools", label: "开发者工具" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen", label: "全屏" },
      ],
    },
    {
      label: "窗口",
      submenu: [{ role: "minimize" }, ...(isMac ? [{ role: "zoom" }, { role: "front" }] : [{ role: "close" }])],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow() {
  const p = resolvePaths();
  reportsDir = p.outDir;

  if (!uiServer) {
    const packRoots = existsSync(p.packsRoot) ? [p.packsRoot] : [];
    const packs = discoverPacks(packRoots);
    await loadPlugins(packs);
    const profileDirs = [
      ...(existsSync(p.profilesDir) ? [p.profilesDir] : []),
      ...packs.map((pk) => pk.profilesDir).filter(Boolean),
    ];

    uiServer = await startUi({
      port: 0,
      host: "127.0.0.1",
      targetsFile: p.targetsFile,
      probesDir: p.probesDir,
      packs,
      profileDirs,
      outDir: p.outDir,
      baselinesDir: p.baselinesDir,
      envFile: p.envFile,
      evalDir: join(p.resourcesRoot, "eval"),
      ...(process.platform === "darwin" && process.arch === "arm64" && (app.isPackaged || existsSync(join(repoRoot, "dist", "eval-vm", "gwprobe-eval-vm")))
        ? { evalVmDir: app.isPackaged ? join(p.resourcesRoot, "eval-vm") : join(repoRoot, "dist", "eval-vm") }
        : {}),
    });
  }

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#131312",
    title: "gwprobe — LLM 网关兼容性检测台",
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.webContents.on("did-fail-load", (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    dialog.showErrorBox("gwprobe 页面加载失败", `无法加载 ${validatedURL}\n错误 ${errorCode}: ${errorDescription}`);
  });

  mainWindow.webContents.on("render-process-gone", (_ev, details) => {
    dialog.showErrorBox("gwprobe 渲染进程异常退出", `原因: ${details.reason} (exitCode=${details.exitCode})`);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (uiServer && url.startsWith(uiServer.url)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 1220,
          height: 820,
          webPreferences: { contextIsolation: true, nodeIntegration: false },
        },
      };
    }
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  await mainWindow.loadURL(uiServer.url);
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  ipcMain.handle("gwprobe:open-reports", async () => {
    if (!reportsDir) return false;
    mkdirSync(reportsDir, { recursive: true });
    await shell.openPath(reportsDir);
    return true;
  });

  ipcMain.handle("gwprobe:open-external", async (_ev, url) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });

  app.whenReady().then(async () => {
    buildMenu();
    try {
      await createWindow();
    } catch (err) {
      dialog.showErrorBox("gwprobe 启动失败", err instanceof Error ? err.stack || err.message : String(err));
      app.quit();
    }
    app.on("activate", async () => {
      if (BrowserWindow.getAllWindows().length === 0) await createWindow();
    });
  });

  app.on("before-quit", async () => {
    if (uiServer) {
      const s = uiServer;
      uiServer = null;
      await s.close().catch(() => {});
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
