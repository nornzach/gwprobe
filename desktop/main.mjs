import { existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell } from "electron";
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

function buildMenu(locale = "zh") {
  const isMac = process.platform === "darwin";
  const isEn = locale === "en";
  const t = (zh, en) => (isEn ? en : zh);
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about", label: t("关于 gwprobe", "About gwprobe") },
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide", label: t("隐藏 gwprobe", "Hide gwprobe") },
              { role: "hideOthers", label: t("隐藏其他", "Hide Others") },
              { role: "unhide", label: t("全部显示", "Show All") },
              { type: "separator" },
              { role: "quit", label: t("退出 gwprobe", "Quit gwprobe") },
            ],
          },
        ]
      : []),
    {
      label: t("文件", "File"),
      submenu: [
        {
          label: t("打开报告目录", "Open Reports Folder"),
          accelerator: "CmdOrCtrl+Shift+O",
          click: () => reportsDir && shell.openPath(reportsDir),
        },
        { type: "separator" },
        isMac ? { role: "close", label: t("关闭窗口", "Close Window") } : { role: "quit", label: t("退出", "Quit") },
      ],
    },
    {
      label: t("编辑", "Edit"),
      submenu: [
        { role: "undo", label: t("撤销", "Undo") },
        { role: "redo", label: t("重做", "Redo") },
        { type: "separator" },
        { role: "cut", label: t("剪切", "Cut") },
        { role: "copy", label: t("复制", "Copy") },
        { role: "paste", label: t("粘贴", "Paste") },
        { role: "selectAll", label: t("全选", "Select All") },
      ],
    },
    {
      label: t("视图", "View"),
      submenu: [
        { role: "reload", label: t("刷新", "Reload") },
        { role: "forceReload", label: t("强制刷新", "Force Reload") },
        { role: "toggleDevTools", label: t("开发者工具", "Toggle Developer Tools") },
        { type: "separator" },
        { role: "resetZoom", label: t("实际大小", "Actual Size") },
        { role: "zoomIn", label: t("放大", "Zoom In") },
        { role: "zoomOut", label: t("缩小", "Zoom Out") },
        { type: "separator" },
        { role: "togglefullscreen", label: t("全屏", "Toggle Full Screen") },
      ],
    },
    {
      label: t("窗口", "Window"),
      submenu: [{ role: "minimize", label: t("最小化", "Minimize") }, ...(isMac ? [{ role: "zoom", label: t("缩放", "Zoom") }, { role: "front", label: t("前置全部窗口", "Bring All to Front") }] : [{ role: "close", label: t("关闭", "Close") }])],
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
      ...(process.platform === "darwin" && process.arch === "arm64" && existsSync(join(app.isPackaged ? join(p.resourcesRoot, "eval-vm") : join(repoRoot, "dist", "eval-vm"), "gwprobe-eval-vm"))
        ? { evalVmDir: app.isPackaged ? join(p.resourcesRoot, "eval-vm") : join(repoRoot, "dist", "eval-vm") }
        : {}),
    });
  }

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#f5f7fb",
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

  const isLocalUiUrl = (raw) => {
    if (!uiServer || typeof raw !== "string") return false;
    try {
      return new URL(raw).origin === new URL(uiServer.url).origin;
    } catch {
      return false;
    }
  };

  mainWindow.webContents.on("will-navigate", (ev, navUrl) => {
    if (isLocalUiUrl(navUrl)) return;
    ev.preventDefault();
    if (/^https?:\/\//i.test(navUrl)) shell.openExternal(navUrl);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isLocalUiUrl(url)) {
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

  const isTrustedSender = (ev) => {
    const senderUrl = ev?.senderFrame?.url;
    if (!uiServer || typeof senderUrl !== "string") return false;
    try {
      return new URL(senderUrl).origin === new URL(uiServer.url).origin;
    } catch {
      return false;
    }
  };

  ipcMain.handle("gwprobe:open-reports", async (ev) => {
    if (!isTrustedSender(ev) || !reportsDir) return false;
    mkdirSync(reportsDir, { recursive: true });
    await shell.openPath(reportsDir);
    return true;
  });

  ipcMain.handle("gwprobe:open-external", async (ev, url) => {
    if (!isTrustedSender(ev)) return false;
    if (typeof url === "string" && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });

  ipcMain.handle("gwprobe:set-locale", async (ev, lang) => {
    if (!isTrustedSender(ev)) return false;
    const normalized = lang === "en" ? "en" : "zh";
    buildMenu(normalized);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(
        normalized === "en" ? "gwprobe — LLM Gateway Compatibility Bench" : "gwprobe — LLM 网关兼容性检测台"
      );
    }
    return true;
  });

  let creatingWindow = null;
  const ensureWindow = () => {
    if (creatingWindow) return creatingWindow;
    creatingWindow = createWindow().finally(() => {
      creatingWindow = null;
    });
    return creatingWindow;
  };

  app.whenReady().then(async () => {
    const sysLocale = (app.getLocale() || "").toLowerCase();
    buildMenu(sysLocale.startsWith("zh") ? "zh" : "en");
    try {
      await ensureWindow();
    } catch (err) {
      dialog.showErrorBox("gwprobe 启动失败", err instanceof Error ? err.stack || err.message : String(err));
      app.quit();
    }
    app.on("activate", async () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        try {
          await ensureWindow();
        } catch (err) {
          dialog.showErrorBox("gwprobe 恢复窗口失败", err instanceof Error ? err.message : String(err));
        }
      }
    });
  });

  let isQuitting = false;
  app.on("before-quit", (ev) => {
    if (isQuitting || !uiServer) return;
    ev.preventDefault();
    isQuitting = true;
    const s = uiServer;
    uiServer = null;
    s.close().catch(() => {}).finally(() => app.exit(0));
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
