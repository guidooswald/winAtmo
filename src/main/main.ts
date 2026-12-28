/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  Tray,
  Menu,
  Notification,
  nativeImage,
  nativeTheme,
  safeStorage,
  screen,
  session,
} from 'electron';
import os from 'os';
import path from 'path';
import fs from 'fs';
/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import { execFile } from 'child_process';
/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import { fileURLToPath } from 'url';
/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import { AppStore } from './store';
/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import { TimeSeriesDatabase } from './database';
/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import { NetatmoClient } from './netatmoClient';
/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import { NETATMO_PARTITION, WebAuthManager } from './webAuth';
/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import { debugLogger } from './debugLogger';
/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import { securityMediaProxy } from './securityMediaProxy';
/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import {
  initTaskbarIconRenderer,
  resolveTaskbarReading,
  resolveSecondaryTaskbarReading,
  generateTaskbarIcon,
} from './taskbarIcon';
/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import {
  checkCachedRadarUrls,
  getRadarMetadata,
  stopRadarCacheServer,
} from './radarService';
import { getStationForecast } from './forecastService';
import {
  AirQualityAlertManager,
  buildTestNotificationPayload,
  formatAirQualityNotification,
} from './airQualityAlerts';
import { resolveWeathermapUrl } from './weathermapUrl';
/**
 * @module main/main
 * Electron main-process entrypoint managing application lifecycle, BrowserWindows,
 * Chromium security/CSP policies, trusted IPC handlers, background sync, and system tray.
 */
import {
  AccountInfo,
  CustomThemeRecord,
  DbTableQueryOptions,
  MeasureQueryRequest,
  MeasureQueryStatus,
  MeasureSeries,
  NetatmoScale,
  SyncProgress,
  ThemeFamily,
  ThemeId,
  UserSettings,
  WeatherStation,
} from '../renderer/types';

const DESKTOP_APP_USER_MODEL_ID = app.isPackaged
  ? 'guidooswald.winAtmo'
  : 'guidooswald.winAtmo.dev';

app.setName('winAtmo');
app.name = 'winAtmo';
if (process.platform === 'win32' && !process.windowsStore) {
  app.setAppUserModelId(DESKTOP_APP_USER_MODEL_ID);
}

let mainWindow: BrowserWindow | null = null;
let widgetWindow: BrowserWindow | null = null;
let debugWindow: BrowserWindow | null = null;
let themeEditorWindow: BrowserWindow | null = null;
let dbViewerWindow: BrowserWindow | null = null;
let isWidgetExpanded = false;
let widgetExpandDirection: 'up' | 'down' = 'up';
let widgetTargetSize = { width: 420, height: 48 };
let collapsedBoundsBeforeExpand: {
  x: number;
  y: number;
  width: number;
  height: number;
} | null = null;
let tray: Tray | null = null;
let secondaryTray: Tray | null = null;
let trayUpdateSeq = 0;
let isQuitting = false;
let refreshTimer: NodeJS.Timeout | null = null;
let refreshDelayTimer: NodeJS.Timeout | null = null;
const airQualityAlerts = new AirQualityAlertManager();

// Single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
}

let store: AppStore;
let db: TimeSeriesDatabase;
let client: NetatmoClient;
let webAuth: WebAuthManager;

/**
 * Configures the application to launch at OS user login.
 * Supports Linux XDG autostart (`.desktop`), standalone Win32 execution (registry Run key),
 * and packaged Windows Store (MSIX / Centennial windows.startupTask).
 */
function applyStartupRegistration(enabled: boolean): void {
  const isBundledApp =
    fs.existsSync(path.join(process.resourcesPath, 'app.asar')) ||
    fs.existsSync(path.join(process.resourcesPath, 'app'));

  if (process.platform === 'linux') {
    try {
      const configHome =
        process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
      const autostartDir = path.join(configHome, 'autostart');
      const desktopFilePath = path.join(autostartDir, 'winatmo.desktop');

      if (!enabled) {
        if (fs.existsSync(desktopFilePath)) {
          fs.unlinkSync(desktopFilePath);
        }
        return;
      }

      if (!fs.existsSync(autostartDir)) {
        fs.mkdirSync(autostartDir, { recursive: true });
      }

      const execBinary = process.env.APPIMAGE || process.execPath;
      const quoteExecArg = (arg: string) =>
        /[\s"'\\]/.test(arg) ? `"${arg.replace(/(["\\])/g, '\\$1')}"` : arg;
      const execParts = [quoteExecArg(execBinary)];
      if (!process.env.APPIMAGE && !isBundledApp) {
        execParts.push(quoteExecArg(path.resolve(app.getAppPath())));
      }
      execParts.push('--autostart');

      const desktopEntry = [
        '[Desktop Entry]',
        'Type=Application',
        'Version=1.0',
        'Name=winAtmo',
        'Comment=Netatmo Weather Station & Security Desktop Studio',
        `Exec=${execParts.join(' ')}`,
        'Icon=winAtmo',
        'Terminal=false',
        'Categories=Utility;Science;',
        'X-GNOME-Autostart-enabled=true',
        '',
      ].join('\n');

      fs.writeFileSync(desktopFilePath, desktopEntry, {
        encoding: 'utf-8',
        mode: 0o644,
      });
    } catch (err) {
      console.warn('[Startup] Failed to update XDG autostart entry:', err);
    }
    return;
  }

  // 1. Unpackaged / standard Win32 environment (Electron loginItemSettings)
  try {
    const startupArgs = isBundledApp
      ? ['--autostart']
      : [path.resolve(app.getAppPath()), '--autostart'];

    app.setLoginItemSettings({
      openAtLogin: enabled,
      path: process.execPath,
      args: startupArgs,
    });
  } catch (err) {
    console.warn('[Startup] Failed to set electron login item settings:', err);
  }

  // 2. Windows Store / MSIX packaged environment (Desktop Bridge windows.startupTask)
  // When running inside an MSIX container, process.windowsStore is true.
  if (process.windowsStore) {
    try {
      const psScript = `
        Add-Type -AssemblyName System.Runtime.WindowsRuntime
        $type = [System.Type]::GetType('Windows.ApplicationModel.StartupTask, Windows.ApplicationModel, ContentType=WindowsRuntime')
        if ($type -ne $null) {
          $asTaskGeneric = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } | Select-Object -First 1
          if ($asTaskGeneric -ne $null) {
            $asTask = $asTaskGeneric.MakeGenericMethod($type)
            $op = $type.GetMethod('GetAsync', [Type[]]@([string])).Invoke($null, @('winAtmoStartup'))
            $task = $asTask.Invoke($null, @($op))
            $st = $task.Result
            if ($st -ne $null) {
              if ('${enabled ? 'true' : 'false'}' -eq 'true') {
                $st.RequestEnableAsync() | Out-Null
              } else {
                $st.Disable()
              }
            }
          }
        }
      `;
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { windowsHide: true },
        (err) => {
          if (err) {
            console.warn('[Startup] MSIX StartupTask helper note:', err.message);
          }
        }
      );
    } catch (msixErr) {
      console.warn('[Startup] MSIX StartupTask execution error:', msixErr);
    }
  }
}

/** Resolves the renderer HTML file or Vite dev server URL with optional `?mode=` query string. */
function getRendererEntryUrl(queryMode?: string): {
  isDev: boolean;
  url: string;
  filePath: string;
} {
  const isDev =
    !app.isPackaged &&
    (Boolean(process.env.VITE_DEV_SERVER_URL) ||
      process.env.NODE_ENV === 'development');
  const devUrl = process.env.VITE_DEV_SERVER_URL || 'http://127.0.0.1:5173';
  const filePath = path.join(__dirname, '../renderer/index.html');
  const suffix = queryMode ? `?mode=${queryMode}` : '';
  return {
    isDev,
    url: `${devUrl}${suffix}`,
    filePath,
  };
}

/** Verifies that an IPC sender or navigation URL points to this app's own built HTML or Vite dev origin. */
function isTrustedAppUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'file:') {
      const expected = path.resolve(__dirname, '../renderer/index.html');
      const target = path.resolve(fileURLToPath(parsed));
      return process.platform === 'win32'
        ? target.toLowerCase() === expected.toLowerCase()
        : target === expected;
    }
    const entry = getRendererEntryUrl();
    if (entry.isDev && parsed.protocol === 'http:') {
      const devUrl = new URL(entry.url);
      return (
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
        parsed.port === devUrl.port
      );
    }
    return false;
  } catch {
    return false;
  }
}

/** Attaches `will-navigate` and `will-redirect` blocks preventing off-origin navigation in app windows. */
function attachWindowSecurityGuards(win: BrowserWindow): void {
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedAppUrl(targetUrl)) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-redirect', (event, targetUrl) => {
    if (!isTrustedAppUrl(targetUrl)) {
      event.preventDefault();
    }
  });
}

function assertTrustedSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  const url = event.senderFrame?.url;
  return Boolean(url && isTrustedAppUrl(url));
}

/** Wraps `ipcMain.handle` so only trusted renderer frames can invoke privileged main-process handlers. */
function handleTrustedIpc(
  channel: string,
  listener: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => any
): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!assertTrustedSender(event)) {
      throw new Error(`Untrusted IPC sender on ${channel}`);
    }
    return listener(event, ...args);
  });
}

function onTrustedIpc(
  channel: string,
  listener: (event: Electron.IpcMainEvent, ...args: any[]) => void
): void {
  ipcMain.on(channel, (event, ...args) => {
    if (!assertTrustedSender(event)) {
      return;
    }
    listener(event, ...args);
  });
}

const ALLOWED_SETTINGS_KEYS = new Set<string>([
  'language',
  'historyDays',
  'historyMaxMode',
  'defaultScale',
  'refreshIntervalMinutes',
  'temperatureUnit',
  'pressureUnit',
  'windUnit',
  'rainUnit',
  'theme',
  'widgetEnabled',
  'widgetAlwaysOnTop',
  'widgetLocked',
  'widgetOpacity',
  'widgetCompact',
  'widgetPosition',
  'widgetSize',
  'widgetExpanded',
  'widgetExpandedSize',
  'mainWindowBounds',
  'pinnedSensors',
  'taskbarDisplayMode',
  'taskbarSensorTarget',
  'taskbarTextColor',
  'taskbarSecondaryEnabled',
  'taskbarSecondarySensorTarget',
  'taskbarSecondaryTextColor',
  'oauthClientId',
  'storeApiKeysLocally',
  'autoUpdateTokens',
  'storeSecurityData',
  'minimizeToTray',
  'launchOnStartup',
  'airQualityAlertsEnabled',
  'airQualityAlertCo2Enabled',
  'airQualityAlertCo2Threshold',
  'airQualityAlertHumidityEnabled',
  'airQualityAlertHumidityThreshold',
  'airQualityAlertLowTempEnabled',
  'airQualityAlertLowTempThresholdC',
  'airQualityAlertCooldownMinutes',
]);

/** Filters incoming renderer settings updates through an explicit key allowlist (excluding secrets/prototypes). */
function sanitizePartialSettings(input: unknown): Partial<UserSettings> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {};
  }
  const clean: Record<string, any> = {};
  for (const key of Object.keys(input)) {
    if (
      key !== '__proto__' &&
      key !== 'constructor' &&
      key !== 'prototype' &&
      ALLOWED_SETTINGS_KEYS.has(key) &&
      Object.prototype.hasOwnProperty.call(input, key)
    ) {
      clean[key] = (input as Record<string, any>)[key];
    }
  }
  if (clean.refreshIntervalMinutes !== undefined) {
    clean.refreshIntervalMinutes = Math.max(
      10,
      Math.min(60, Math.round(Number(clean.refreshIntervalMinutes) || 10))
    );
  }
  if (clean.airQualityAlertsEnabled !== undefined) {
    clean.airQualityAlertsEnabled = Boolean(clean.airQualityAlertsEnabled);
  }
  if (clean.airQualityAlertCo2Enabled !== undefined) {
    clean.airQualityAlertCo2Enabled = Boolean(clean.airQualityAlertCo2Enabled);
  }
  if (clean.airQualityAlertHumidityEnabled !== undefined) {
    clean.airQualityAlertHumidityEnabled = Boolean(
      clean.airQualityAlertHumidityEnabled
    );
  }
  if (clean.airQualityAlertLowTempEnabled !== undefined) {
    clean.airQualityAlertLowTempEnabled = Boolean(
      clean.airQualityAlertLowTempEnabled
    );
  }
  if (clean.airQualityAlertCo2Threshold !== undefined) {
    const raw = Number(clean.airQualityAlertCo2Threshold);
    clean.airQualityAlertCo2Threshold = Math.max(
      600,
      Math.min(5000, Math.round(Number.isFinite(raw) ? raw : 1600))
    );
  }
  if (clean.airQualityAlertHumidityThreshold !== undefined) {
    const raw = Number(clean.airQualityAlertHumidityThreshold);
    clean.airQualityAlertHumidityThreshold = Math.max(
      50,
      Math.min(95, Math.round(Number.isFinite(raw) ? raw : 70))
    );
  }
  if (clean.airQualityAlertLowTempThresholdC !== undefined) {
    const raw = Number(clean.airQualityAlertLowTempThresholdC);
    const safeVal = Number.isFinite(raw) ? raw : 16;
    clean.airQualityAlertLowTempThresholdC = Math.max(
      0,
      Math.min(25, Math.round(safeVal * 2) / 2)
    );
  }
  if (clean.airQualityAlertCooldownMinutes !== undefined) {
    const raw = Number(clean.airQualityAlertCooldownMinutes);
    clean.airQualityAlertCooldownMinutes = Math.max(
      10,
      Math.min(1440, Math.round(Number.isFinite(raw) ? raw : 60))
    );
  }
  return clean as Partial<UserSettings>;
}

/** Neutralizes spreadsheet formula prefixes and escapes quotes for RFC 4180 CSV export cells. */
function escapeCsvCell(raw: string): string {
  const flat = raw.replace(/\r?\n/g, ' ');
  const neutralized = /^[=+\-@\t]/.test(flat) ? `'${flat}` : flat;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

function bringWindowToFront(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  const wasVisible = win.isVisible();
  if (win.isMinimized()) {
    win.restore();
  }
  if (!wasVisible && store?.getSettings().mainWindowBounds?.isMaximized) {
    win.maximize();
  }
  win.show();
  win.moveTop();
  if (process.platform === 'win32') {
    win.setAlwaysOnTop(true, 'screen-saver');
    win.focus();
    if (typeof app.focus === 'function') {
      app.focus({ steal: true });
    }
    setTimeout(() => {
      if (!win.isDestroyed()) {
        win.setAlwaysOnTop(false);
      }
    }, 150);
  } else {
    win.focus();
  }
}

function showMainWindow(
  focusModuleId?: string,
  focusMetric?: string,
  options?: {
    targetTab?: 'dashboard' | 'charts';
    highlights?: Array<{ moduleId: string; metric: string }>;
  }
): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow(true);
  } else {
    bringWindowToFront(mainWindow);
  }

  if (
    (focusModuleId || options?.targetTab || options?.highlights?.length) &&
    mainWindow &&
    !mainWindow.isDestroyed()
  ) {
    const focusPayload = {
      moduleId: focusModuleId,
      metric: focusMetric,
      targetTab: options?.targetTab || 'charts',
      highlights: options?.highlights,
      token: Date.now(),
    };
    const targetWin = mainWindow;
    if (targetWin.webContents.isLoading()) {
      targetWin.webContents.once('did-finish-load', () => {
        setTimeout(() => {
          if (!targetWin.isDestroyed()) {
            targetWin.webContents.send('sensor:focus', focusPayload);
          }
        }, 150);
      });
    } else {
      targetWin.webContents.send('sensor:focus', focusPayload);
    }
  }
}

const LIGHT_THEME_IDS = new Set([
  'fluent-light',
  'compact-light',
  'terminal-light',
  'nord-light',
  'brutal-light',
  'soft-light',
  // Legacy aliases
  'light',
  'catppuccin-latte',
  'solarized-light',
  'rose-pine-dawn',
  'github-light',
]);

const THEME_BG_COLORS: Record<string, string> = {
  'fluent-dark': '#090d16',
  'fluent-light': '#f8fafc',
  'compact-dark': '#0c1017',
  'compact-light': '#f3f4f6',
  'terminal-dark': '#05080c',
  'terminal-light': '#fcfcfc',
  'nord-dark': '#2e3440',
  'nord-light': '#eceff4',
  'brutal-dark': '#0a0a0a',
  'brutal-light': '#fafafa',
  'soft-dark': '#181622',
  'soft-light': '#fffbeb',
  // Legacy aliases
  dark: '#090d16',
  light: '#f8fafc',
  'catppuccin-mocha': '#090d16',
  'catppuccin-latte': '#f8fafc',
  'tokyo-night': '#05080c',
  dracula: '#090d16',
  'oled-black': '#05080c',
  'solarized-light': '#fffbeb',
  'rose-pine-dawn': '#fffbeb',
  'github-light': '#f8fafc',
};

const ALLOWED_THEME_FAMILIES = new Set<ThemeFamily>([
  'fluent',
  'compact',
  'terminal',
  'nord',
  'brutal',
  'soft',
  'custom',
]);

function normalizeHexColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s;
  const hex3 = /^#([0-9a-fA-F]{3})$/.exec(s);
  if (hex3) {
    return `#${hex3[1][0]}${hex3[1][0]}${hex3[1][1]}${hex3[1][1]}${hex3[1][2]}${hex3[1][2]}`;
  }
  return null;
}

/** Validates and normalizes an imported or edited custom theme record and strips unsafe CSS token values. */
function sanitizeCustomThemeRecord(
  raw: unknown,
  forceNewId = false
): CustomThemeRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, any>;

  const name = typeof src.name === 'string' ? src.name.trim().slice(0, 60) : '';
  if (!name) return null;

  const mode: 'dark' | 'light' = src.mode === 'light' ? 'light' : 'dark';
  const family: ThemeFamily =
    typeof src.family === 'string' && ALLOWED_THEME_FAMILIES.has(src.family as ThemeFamily)
      ? (src.family as ThemeFamily)
      : 'custom';

  const rawId = typeof src.id === 'string' ? src.id.trim() : '';
  const validId = /^custom-[a-z0-9_-]{3,64}$/.test(rawId) ? rawId : '';
  const id =
    forceNewId || !validId
      ? `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
      : validId;

  const cleanVars: Record<string, string> = {};
  if (src.vars && typeof src.vars === 'object' && !Array.isArray(src.vars)) {
    let count = 0;
    for (const [k, v] of Object.entries(src.vars)) {
      if (count >= 80) break;
      if (!/^--[a-z0-9-]{2,64}$/.test(k)) continue;
      if (typeof v !== 'string') continue;
      const val = v.trim();
      if (!val || val.length > 200) continue;
      const lower = val.toLowerCase();
      if (
        val.includes(';') ||
        val.includes('{') ||
        val.includes('}') ||
        val.includes('<') ||
        val.includes('>') ||
        lower.includes('url(') ||
        lower.includes('expression(') ||
        lower.includes('@import')
      ) {
        continue;
      }
      cleanVars[k] = val;
      count++;
    }
  }

  const defaultSwatches: [string, string, string, string] =
    mode === 'light'
      ? ['#f1f5f9', '#ffffff', '#0284c7', '#059669']
      : ['#090d16', '#161f33', '#38bdf8', '#10b981'];
  const rawSwatches = Array.isArray(src.swatches) ? src.swatches : [];
  const swatches: [string, string, string, string] = [
    typeof rawSwatches[0] === 'string' && rawSwatches[0].trim().length <= 40
      ? rawSwatches[0].trim()
      : normalizeHexColor(cleanVars['--bg-base']) || defaultSwatches[0],
    typeof rawSwatches[1] === 'string' && rawSwatches[1].trim().length <= 40
      ? rawSwatches[1].trim()
      : normalizeHexColor(cleanVars['--bg-card']) || defaultSwatches[1],
    typeof rawSwatches[2] === 'string' && rawSwatches[2].trim().length <= 40
      ? rawSwatches[2].trim()
      : normalizeHexColor(cleanVars['--accent-sky']) || defaultSwatches[2],
    typeof rawSwatches[3] === 'string' && rawSwatches[3].trim().length <= 40
      ? rawSwatches[3].trim()
      : normalizeHexColor(cleanVars['--accent-emerald']) || defaultSwatches[3],
  ];

  const widgetBgRaw = typeof src.widgetBgRgb === 'string' ? src.widgetBgRgb.trim() : '';
  const widgetBgRgb = /^\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}$/.test(widgetBgRaw)
    ? widgetBgRaw
    : mode === 'light'
      ? '255, 255, 255'
      : '13, 19, 33';

  return {
    id,
    name,
    family,
    familyTitle:
      typeof src.familyTitle === 'string' && src.familyTitle.trim()
        ? src.familyTitle.trim().slice(0, 60)
        : 'Custom Theme',
    styleLabel:
      typeof src.styleLabel === 'string' && src.styleLabel.trim()
        ? src.styleLabel.trim().slice(0, 90)
        : `${cleanVars['--radius-md'] || '14px'} Radius • ${cleanVars['--font-size-base'] || '13px'} Font`,
    subtitle:
      typeof src.subtitle === 'string'
        ? src.subtitle.trim().slice(0, 140)
        : '',
    mode,
    swatches,
    widgetBgRgb,
    vars: cleanVars,
    isCustom: true,
    createdAt: typeof src.createdAt === 'number' ? src.createdAt : undefined,
    updatedAt: typeof src.updatedAt === 'number' ? src.updatedAt : undefined,
  };
}

function getThemeBgAndMode(themeId?: string): { isLight: boolean; bg: string } {
  const id = themeId || 'fluent-dark';
  if (id.startsWith('custom-') && db) {
    const custom = db.getCustomThemeById(id);
    if (custom) {
      const isLight = custom.mode === 'light';
      const bg =
        normalizeHexColor(custom.vars?.['--bg-base']) ||
        (isLight ? '#f8fafc' : '#090d16');
      return { isLight, bg };
    }
  }
  const isLight = LIGHT_THEME_IDS.has(id);
  const bg = THEME_BG_COLORS[id] || (isLight ? '#f8fafc' : '#090d16');
  return { isLight, bg };
}

/** Syncs Electron `nativeTheme` and window background colors to the active built-in or custom theme. */
function applyNativeWindowTheme(themeId?: string): void {
  const { isLight, bg } = getThemeBgAndMode(themeId);
  nativeTheme.themeSource = isLight ? 'light' : 'dark';
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setBackgroundColor(bg);
  }
  if (debugWindow && !debugWindow.isDestroyed()) {
    debugWindow.setBackgroundColor(bg);
  }
  if (themeEditorWindow && !themeEditorWindow.isDestroyed()) {
    themeEditorWindow.setBackgroundColor(bg);
  }
  if (dbViewerWindow && !dbViewerWindow.isDestroyed()) {
    dbViewerWindow.setBackgroundColor(bg);
  }
}

let mainBoundsSaveTimeout: NodeJS.Timeout | null = null;
function saveMainWindowBounds(): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
  const currentSettings = store.getSettings();
  if (mainWindow.isMaximized()) {
    const curBounds = currentSettings.mainWindowBounds;
    store.updateSettings({
      mainWindowBounds: {
        width: curBounds?.width || 1340,
        height: curBounds?.height || 860,
        x: curBounds?.x,
        y: curBounds?.y,
        isMaximized: true,
      },
    });
  } else {
    const bounds = mainWindow.getBounds();
    store.updateSettings({
      mainWindowBounds: {
        width: bounds.width,
        height: bounds.height,
        x: bounds.x,
        y: bounds.y,
        isMaximized: false,
      },
    });
  }
}

function debouncedSaveMainBounds(): void {
  if (mainBoundsSaveTimeout) clearTimeout(mainBoundsSaveTimeout);
  mainBoundsSaveTimeout = setTimeout(() => {
    saveMainWindowBounds();
  }, 250);
}

let widgetSizeSaveTimeout: NodeJS.Timeout | null = null;
function saveWidgetSize(): void {
  if (!widgetWindow || widgetWindow.isDestroyed()) return;
  const b = widgetWindow.getBounds();
  const settings = store.getSettings();
  const isCompact = settings.theme?.startsWith('compact');
  const defaultCollapsedHeight = isCompact ? 34 : 42;

  if (!isWidgetExpanded) {
    store.updateSettings({
      widgetExpanded: false,
      widgetSize: { width: b.width, height: b.height },
      widgetPosition: { x: b.x, y: b.y },
    });
  } else {
    const cur = settings.widgetSize;
    const collapsedH =
      collapsedBoundsBeforeExpand?.height || cur?.height || defaultCollapsedHeight;
    const colY = widgetExpandDirection === 'down' ? b.y : b.y + b.height - collapsedH;
    store.updateSettings({
      widgetExpanded: true,
      widgetExpandedSize: { width: b.width, height: b.height },
      widgetSize: { width: b.width, height: collapsedH },
      widgetPosition: { x: b.x, y: colY },
    });
  }
}

function debouncedSaveWidgetSize(): void {
  if (widgetSizeSaveTimeout) clearTimeout(widgetSizeSaveTimeout);
  widgetSizeSaveTimeout = setTimeout(() => {
    saveWidgetSize();
  }, 250);
}

/**
 * Creates the primary application window or brings the existing window to focus,
 * applying saved window bounds, theme background color, and security guards.
 *
 * @param shouldShow - Whether to show and focus the window immediately after creation.
 */
function createMainWindow(shouldShow = true): void {
  const settings = store ? store.getSettings() : null;
  const currentTheme = settings ? settings.theme : 'fluent-dark';
  applyNativeWindowTheme(currentTheme);
  const initialBg = THEME_BG_COLORS[currentTheme] || '#090d16';

  const primaryDisplay = screen.getPrimaryDisplay();
  const workArea = primaryDisplay.workArea;

  // 30% larger default startup window (1340 x 860 -> 1742 x 1118), safely clamped to display workArea
  const defaultWidth = Math.min(1742, Math.max(1020, workArea.width - 24));
  const defaultHeight = Math.min(1118, Math.max(680, workArea.height - 24));

  const savedBounds = settings?.mainWindowBounds;
  let targetWidth = defaultWidth;
  let targetHeight = defaultHeight;
  let targetX: number | undefined;
  let targetY: number | undefined;

  if (
    savedBounds &&
    typeof savedBounds.width === 'number' &&
    typeof savedBounds.height === 'number'
  ) {
    let targetDisplay = primaryDisplay;
    if (
      typeof savedBounds.x === 'number' &&
      typeof savedBounds.y === 'number'
    ) {
      const displayCandidate = screen.getDisplayNearestPoint({
        x: Math.round(savedBounds.x + savedBounds.width / 2),
        y: Math.round(savedBounds.y + savedBounds.height / 2),
      });
      if (displayCandidate) {
        targetDisplay = displayCandidate;
      }
    }

    const targetWorkArea = targetDisplay.workArea;
    targetWidth = Math.min(
      targetWorkArea.width,
      Math.max(1020, Math.round(savedBounds.width))
    );
    targetHeight = Math.min(
      targetWorkArea.height,
      Math.max(680, Math.round(savedBounds.height))
    );

    if (
      typeof savedBounds.x === 'number' &&
      typeof savedBounds.y === 'number'
    ) {
      const posX = Math.round(savedBounds.x);
      const posY = Math.round(savedBounds.y);
      if (
        posX + 100 > targetWorkArea.x &&
        posX < targetWorkArea.x + targetWorkArea.width - 100 &&
        posY >= targetWorkArea.y &&
        posY < targetWorkArea.y + targetWorkArea.height - 100
      ) {
        targetX = Math.max(
          targetWorkArea.x,
          Math.min(posX, targetWorkArea.x + targetWorkArea.width - targetWidth)
        );
        targetY = Math.max(
          targetWorkArea.y,
          Math.min(posY, targetWorkArea.y + targetWorkArea.height - targetHeight)
        );
      }
    }
  }

  mainWindow = new BrowserWindow({
    width: targetWidth,
    height: targetHeight,
    x: targetX,
    y: targetY,
    minWidth: 1020,
    minHeight: 680,
    center: targetX === undefined || targetY === undefined,
    backgroundColor: initialBg,
    darkTheme: !LIGHT_THEME_IDS.has(currentTheme),
    autoHideMenuBar: true,
    frame: false, // Completely remove OS title bar; use custom theme-matched top bar
    title: 'winAtmo',
    icon: getAppWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
    show: shouldShow,
  });

  if (savedBounds?.isMaximized && shouldShow) {
    mainWindow.maximize();
  }

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  attachWindowSecurityGuards(mainWindow);

  mainWindow.on('page-title-updated', (e) => {
    e.preventDefault();
  });

  mainWindow.on('resize', debouncedSaveMainBounds);
  mainWindow.on('moved', debouncedSaveMainBounds);

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized-change', true);
    debouncedSaveMainBounds();
  });

  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized-change', false);
    debouncedSaveMainBounds();
  });

  if (shouldShow) {
    // Explicitly call show() & focus() after construction to override Win32 STARTUPINFO SW_HIDE when spawned from IDE terminals
    mainWindow.show();
    mainWindow.focus();

    mainWindow.once('ready-to-show', () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      bringWindowToFront(mainWindow);
    });

    mainWindow.webContents.once('did-finish-load', () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      bringWindowToFront(mainWindow);
    });
  }

  const entry = getRendererEntryUrl();
  if (entry.isDev) {
    mainWindow.loadURL(entry.url);
  } else {
    mainWindow.loadFile(entry.filePath);
  }

  mainWindow.webContents.on('did-fail-load', () => {
    mainWindow?.loadFile(entry.filePath);
  });

  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    debugLogger.log(
      'error',
      'App',
      `Main renderer process gone (${details.reason}, exitCode=${details.exitCode})`
    );
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (!app.isPackaged && input.key === 'F12' && input.type === 'keyDown') {
      mainWindow?.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  mainWindow.on('close', (e) => {
    if (mainBoundsSaveTimeout) clearTimeout(mainBoundsSaveTimeout);
    saveMainWindowBounds();
    const curSettings = store.getSettings();
    if (!isQuitting && curSettings.minimizeToTray) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    if (!store?.getSettings()?.minimizeToTray && isQuitting) {
      if (debugWindow && !debugWindow.isDestroyed()) debugWindow.close();
      if (themeEditorWindow && !themeEditorWindow.isDestroyed()) {
        themeEditorWindow.close();
      }
      if (dbViewerWindow && !dbViewerWindow.isDestroyed()) {
        dbViewerWindow.close();
      }
      if (widgetWindow && !widgetWindow.isDestroyed()) widgetWindow.close();
    }
  });
}

function getDefaultWidgetBounds(expanded = isWidgetExpanded): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const settings = store.getSettings();
  const pinnedCount = Math.max(1, settings.pinnedSensors.length || 3);
  const isCompact = settings.theme?.startsWith('compact');

  // Resolve display: check where the widget currently is, or where its saved position was
  let display: Electron.Display;
  if (widgetWindow && !widgetWindow.isDestroyed()) {
    const [curX, curY] = widgetWindow.getPosition();
    const [curW, curH] = widgetWindow.getContentSize();
    display = screen.getDisplayNearestPoint({
      x: Math.round(curX + curW / 2),
      y: Math.round(curY + curH / 2),
    });
  } else if (settings.widgetPosition) {
    display = screen.getDisplayNearestPoint({
      x: settings.widgetPosition.x,
      y: settings.widgetPosition.y,
    });
  } else {
    display = screen.getPrimaryDisplay();
  }

  const workArea = display.workArea;
  const pillWidth = isCompact ? 80 : 95;
  const extraPad = isCompact ? 40 : 48;

  const minSensorsWidth = Math.max(120, pinnedCount * pillWidth + extraPad);
  const defaultCollapsedHeight = isCompact ? 34 : 42;

  const savedW = settings.widgetSize?.width;
  const savedH = settings.widgetSize?.height;
  const collapsedH = savedH ? Math.max(30, Math.round(savedH)) : defaultCollapsedHeight;

  let width: number;
  let height: number;

  if (expanded) {
    const savedExpH = settings.widgetExpandedSize?.height;
    width = Math.min(
      workArea.width,
      savedW
        ? Math.max(120, Math.round(savedW))
        : settings.widgetExpandedSize?.width
          ? Math.max(120, Math.round(settings.widgetExpandedSize.width))
          : minSensorsWidth
    );
    height = Math.min(
      workArea.height - 8,
      savedExpH ? Math.max(140, Math.round(savedExpH)) : 215
    );
  } else {
    width = Math.min(
      workArea.width,
      savedW ? Math.max(120, Math.round(savedW)) : minSensorsWidth
    );
    height = Math.min(workArea.height - 8, collapsedH);
  }

  // Exact saved position if available
  const saved =
    settings.widgetPosition &&
    settings.widgetPosition.x >= workArea.x - 200 &&
    settings.widgetPosition.x <= workArea.x + workArea.width + 100 &&
    settings.widgetPosition.y >= workArea.y - 200 &&
    settings.widgetPosition.y <= workArea.y + workArea.height + 100
      ? settings.widgetPosition
      : undefined;

  let x = saved ? saved.x : workArea.x + workArea.width - width - 16;
  let y = saved
    ? expanded
      ? ExpandedYAdjustment(saved.y, collapsedH, height, workArea)
      : saved.y
    : workArea.y + workArea.height - height - 8;

  // Ensure inside visible bounds of this specific screen without artificial offsets
  x = Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - width));
  y = Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - height));

  return { x, y, width, height };
}

function getOptimalExpandDirection(
  win: BrowserWindow,
  expandedHeight = store?.getSettings()?.widgetExpandedSize?.height || 215
): 'up' | 'down' {
  const [curX, curY] = win.getPosition();
  const [curW, curH] = win.getContentSize();
  const centerPoint = {
    x: Math.round(curX + curW / 2),
    y: Math.round(curY + curH / 2),
  };
  const display = screen.getDisplayNearestPoint(centerPoint);
  const workArea = display.workArea;

  const centerY = curY + curH / 2;
  const screenMidY = workArea.y + workArea.height / 2;
  const roomAbove = curY - workArea.y;
  const roomBelow = workArea.y + workArea.height - (curY + curH);
  const neededRoom = Math.max(140, expandedHeight) - curH;

  if (centerY < screenMidY) {
    return roomBelow >= neededRoom || roomBelow >= roomAbove ? 'down' : 'up';
  } else {
    return roomAbove >= neededRoom || roomAbove >= roomBelow ? 'up' : 'down';
  }
}

function ExpandedYAdjustment(
  savedY: number,
  collapsedHeight: number,
  targetHeight: number,
  workArea: Electron.Rectangle
): number {
  if (savedY + targetHeight > workArea.y + workArea.height - 4) {
    // Expand upwards keeping the bottom edge aligned with the collapsed bar
    const bottomEdge = savedY + collapsedHeight;
    return Math.max(workArea.y + 4, bottomEdge - targetHeight);
  }
  return savedY;
}

/**
 * Creates, repositions, or refreshes the floating desktop taskbar widget window
 * according to the current widget settings and pinned sensor layout.
 *
 * @param autoSizeForSensors - Whether to recompute widget width/height to fit active sensors.
 */
function createOrUpdateWidgetWindow(autoSizeForSensors = false): void {
  const settings = store.getSettings();

  if (!settings.widgetEnabled) {
    if (widgetWindow && !widgetWindow.isDestroyed()) {
      widgetWindow.close();
      widgetWindow = null;
    }
    return;
  }

  // Restore saved expanded state when creating window cleanly
  if (!widgetWindow || widgetWindow.isDestroyed()) {
    isWidgetExpanded = Boolean(settings.widgetExpanded);
  }

  const bounds = getDefaultWidgetBounds(isWidgetExpanded);

  if (widgetWindow && !widgetWindow.isDestroyed()) {
    widgetWindow.setAlwaysOnTop(settings.widgetAlwaysOnTop, 'pop-up-menu');
    widgetWindow.setMovable(!settings.widgetLocked);
    // Keep OS window opacity at 1.0 so Windows DWM does not draw a layered rectangular box;
    // transparency is controlled per-pixel via CSS rgba() in TaskbarWidget.tsx.
    widgetWindow.setOpacity(1.0);
    if (autoSizeForSensors && !isWidgetExpanded) {
      widgetTargetSize = { width: bounds.width, height: bounds.height };
      const cur = widgetWindow.getBounds();
      const display = screen.getDisplayNearestPoint({
        x: Math.round(cur.x + cur.width / 2),
        y: Math.round(cur.y + cur.height / 2),
      });
      const workArea = display.workArea;
      const nextX = Math.max(
        workArea.x,
        Math.min(cur.x, workArea.x + workArea.width - bounds.width)
      );
      const nextY = Math.max(
        workArea.y,
        Math.min(cur.y, workArea.y + workArea.height - bounds.height)
      );
      widgetWindow.setBounds({
        x: nextX,
        y: nextY,
        width: bounds.width,
        height: bounds.height,
      });
    }
    widgetWindow.showInactive();
    return;
  }

  widgetTargetSize = { width: bounds.width, height: bounds.height };

  widgetWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 120,
    minHeight: 30,
    useContentSize: true,
    frame: false,
    transparent: true,
    resizable: true,
    movable: !settings.widgetLocked,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: settings.widgetAlwaysOnTop,
    hasShadow: false,
    backgroundColor: '#00000000',
    title: 'winAtmo',
    icon: getAppWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
    show: false,
  });

  if (isWidgetExpanded) {
    const isCompact = settings.theme?.startsWith('compact');
    const defaultCollapsedH = isCompact ? 34 : 42;
    const colW = settings.widgetSize?.width || bounds.width;
    const colH = settings.widgetSize?.height || defaultCollapsedH;
    const display = screen.getDisplayNearestPoint({
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
    });
    const workArea = display.workArea;
    widgetExpandDirection = getOptimalExpandDirection(widgetWindow, bounds.height);
    const colY =
      widgetExpandDirection === 'down'
        ? bounds.y
        : Math.max(workArea.y, bounds.y + bounds.height - colH);
    collapsedBoundsBeforeExpand = {
      x: bounds.x,
      y: colY,
      width: colW,
      height: colH,
    };
  } else {
    collapsedBoundsBeforeExpand = null;
  }

  widgetWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  attachWindowSecurityGuards(widgetWindow);

  widgetWindow.setAlwaysOnTop(settings.widgetAlwaysOnTop, 'pop-up-menu');
  widgetWindow.setOpacity(1.0);

  const entry = getRendererEntryUrl('widget');
  if (entry.isDev) {
    widgetWindow.loadURL(entry.url);
  } else {
    widgetWindow.loadFile(entry.filePath, { query: { mode: 'widget' } });
  }

  widgetWindow.webContents.on('did-fail-load', () => {
    widgetWindow?.loadFile(entry.filePath, { query: { mode: 'widget' } });
  });

  widgetWindow.on('page-title-updated', (e) => {
    e.preventDefault();
  });

  widgetWindow.once('ready-to-show', () => {
    widgetWindow?.showInactive();
    widgetWindow?.on('resize', debouncedSaveWidgetSize);
  });

  let moveSaveTimeout: NodeJS.Timeout | null = null;
  widgetWindow.on('moved', () => {
    if (!widgetWindow || widgetWindow.isDestroyed()) return;
    if (moveSaveTimeout) clearTimeout(moveSaveTimeout);
    moveSaveTimeout = setTimeout(() => {
      if (!widgetWindow || widgetWindow.isDestroyed()) return;
      const [x, y] = widgetWindow.getPosition();
      const [curW, curH] = widgetWindow.getContentSize();
      if (!isWidgetExpanded) {
        store.updateSettings({ widgetPosition: { x, y } });
        const dir = getOptimalExpandDirection(widgetWindow);
        widgetExpandDirection = dir;
        widgetWindow.webContents.send('widget:direction-updated', dir);
      } else {
        const curSettings = store.getSettings();
        const isCompact = curSettings.theme?.startsWith('compact');
        const colH =
          collapsedBoundsBeforeExpand?.height ||
          curSettings.widgetSize?.height ||
          (isCompact ? 34 : 42);
        const colY = widgetExpandDirection === 'down' ? y : y + curH - colH;
        store.updateSettings({ widgetPosition: { x, y: colY } });
      }
    }, 250);
  });

  widgetWindow.on('close', () => {
    if (widgetSizeSaveTimeout) clearTimeout(widgetSizeSaveTimeout);
    saveWidgetSize();
  });

  widgetWindow.on('closed', () => {
    widgetWindow = null;
  });
}

/** Opens (or focuses) the frameless API & Sync Debug Console window. */
function createOrShowDebugWindow(): void {
  if (debugWindow && !debugWindow.isDestroyed()) {
    if (debugWindow.isMinimized()) debugWindow.restore();
    debugWindow.show();
    debugWindow.focus();
    return;
  }

  const settings = store ? store.getSettings() : null;
  const currentTheme = settings ? settings.theme : 'fluent-dark';
  const initialBg = THEME_BG_COLORS[currentTheme] || '#090d16';

  const primaryDisplay = screen.getPrimaryDisplay();
  const workArea = primaryDisplay.workArea;
  const width = Math.min(1240, Math.max(820, workArea.width - 80));
  const height = Math.min(820, Math.max(560, workArea.height - 80));

  debugWindow = new BrowserWindow({
    width,
    height,
    minWidth: 800,
    minHeight: 520,
    center: true,
    backgroundColor: initialBg,
    darkTheme: !LIGHT_THEME_IDS.has(currentTheme),
    autoHideMenuBar: true,
    frame: false,
    title: 'winAtmo • API & Sync Debug Console',
    icon: getAppWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
    show: true,
  });

  debugWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  attachWindowSecurityGuards(debugWindow);

  debugWindow.on('page-title-updated', (e) => {
    e.preventDefault();
  });

  debugWindow.on('maximize', () => {
    debugWindow?.webContents.send('window:maximized-change', true);
  });

  debugWindow.on('unmaximize', () => {
    debugWindow?.webContents.send('window:maximized-change', false);
  });

  debugWindow.on('closed', () => {
    debugWindow = null;
  });

  debugWindow.once('ready-to-show', () => {
    if (!debugWindow || debugWindow.isDestroyed()) return;
    if (debugWindow.isMinimized()) debugWindow.restore();
    debugWindow.show();
    debugWindow.focus();
  });

  const entry = getRendererEntryUrl('debug');
  if (entry.isDev) {
    debugWindow.loadURL(entry.url);
  } else {
    debugWindow.loadFile(entry.filePath, { query: { mode: 'debug' } });
  }

  debugWindow.webContents.on('did-fail-load', () => {
    debugWindow?.loadFile(entry.filePath, { query: { mode: 'debug' } });
  });

  debugWindow.webContents.on('before-input-event', (event, input) => {
    if (!app.isPackaged && input.key === 'F12' && input.type === 'keyDown') {
      debugWindow?.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
}

/** Opens (or focuses) the dedicated frameless Theme Editor window, optionally preselecting `initialThemeId`. */
function createOrShowThemeEditorWindow(initialThemeId?: string): void {
  if (themeEditorWindow && !themeEditorWindow.isDestroyed()) {
    if (themeEditorWindow.isMinimized()) themeEditorWindow.restore();
    themeEditorWindow.show();
    themeEditorWindow.focus();
    if (initialThemeId) {
      themeEditorWindow.webContents.send('themes:editor-select', initialThemeId);
    }
    return;
  }

  const settings = store ? store.getSettings() : null;
  const currentTheme = settings ? settings.theme : 'fluent-dark';
  const { isLight, bg: initialBg } = getThemeBgAndMode(currentTheme);

  const primaryDisplay = screen.getPrimaryDisplay();
  const workArea = primaryDisplay.workArea;
  const width = Math.min(1380, Math.max(960, workArea.width - 60));
  const height = Math.min(880, Math.max(620, workArea.height - 60));

  themeEditorWindow = new BrowserWindow({
    width,
    height,
    minWidth: 940,
    minHeight: 600,
    center: true,
    backgroundColor: initialBg,
    darkTheme: !isLight,
    autoHideMenuBar: true,
    frame: false,
    title: 'winAtmo • Theme Editor',
    icon: getAppWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
    show: true,
  });

  themeEditorWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  attachWindowSecurityGuards(themeEditorWindow);

  themeEditorWindow.on('page-title-updated', (e) => {
    e.preventDefault();
  });

  themeEditorWindow.on('maximize', () => {
    themeEditorWindow?.webContents.send('window:maximized-change', true);
  });

  themeEditorWindow.on('unmaximize', () => {
    themeEditorWindow?.webContents.send('window:maximized-change', false);
  });

  themeEditorWindow.on('closed', () => {
    themeEditorWindow = null;
  });

  themeEditorWindow.once('ready-to-show', () => {
    if (!themeEditorWindow || themeEditorWindow.isDestroyed()) return;
    if (themeEditorWindow.isMinimized()) themeEditorWindow.restore();
    themeEditorWindow.show();
    themeEditorWindow.focus();
  });

  if (initialThemeId) {
    themeEditorWindow.webContents.once('did-finish-load', () => {
      if (themeEditorWindow && !themeEditorWindow.isDestroyed()) {
        themeEditorWindow.webContents.send('themes:editor-select', initialThemeId);
      }
    });
  }

  const entry = getRendererEntryUrl('theme-editor');
  if (entry.isDev) {
    themeEditorWindow.loadURL(entry.url);
  } else {
    themeEditorWindow.loadFile(entry.filePath, { query: { mode: 'theme-editor' } });
  }

  themeEditorWindow.webContents.on('did-fail-load', () => {
    themeEditorWindow?.loadFile(entry.filePath, { query: { mode: 'theme-editor' } });
  });

  themeEditorWindow.webContents.on('before-input-event', (event, input) => {
    if (!app.isPackaged && input.key === 'F12' && input.type === 'keyDown') {
      themeEditorWindow?.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
}

/** Opens (or focuses) the frameless SQLite Database Viewer window. */
function createOrShowDbViewerWindow(): void {
  if (dbViewerWindow && !dbViewerWindow.isDestroyed()) {
    if (dbViewerWindow.isMinimized()) dbViewerWindow.restore();
    dbViewerWindow.show();
    dbViewerWindow.focus();
    return;
  }

  const settings = store ? store.getSettings() : null;
  const currentTheme = settings ? settings.theme : 'fluent-dark';
  const initialBg = THEME_BG_COLORS[currentTheme] || '#090d16';

  const primaryDisplay = screen.getPrimaryDisplay();
  const workArea = primaryDisplay.workArea;
  const width = Math.min(1320, Math.max(880, workArea.width - 80));
  const height = Math.min(840, Math.max(580, workArea.height - 80));

  dbViewerWindow = new BrowserWindow({
    width,
    height,
    minWidth: 820,
    minHeight: 520,
    center: true,
    backgroundColor: initialBg,
    darkTheme: !LIGHT_THEME_IDS.has(currentTheme),
    autoHideMenuBar: true,
    frame: false,
    title: 'winAtmo • SQLite Database Viewer',
    icon: getAppWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
    show: true,
  });

  dbViewerWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  attachWindowSecurityGuards(dbViewerWindow);

  dbViewerWindow.on('page-title-updated', (e) => {
    e.preventDefault();
  });

  dbViewerWindow.on('maximize', () => {
    dbViewerWindow?.webContents.send('window:maximized-change', true);
  });

  dbViewerWindow.on('unmaximize', () => {
    dbViewerWindow?.webContents.send('window:maximized-change', false);
  });

  dbViewerWindow.on('closed', () => {
    dbViewerWindow = null;
  });

  dbViewerWindow.once('ready-to-show', () => {
    if (!dbViewerWindow || dbViewerWindow.isDestroyed()) return;
    if (dbViewerWindow.isMinimized()) dbViewerWindow.restore();
    dbViewerWindow.show();
    dbViewerWindow.focus();
  });

  const entry = getRendererEntryUrl('db-viewer');
  if (entry.isDev) {
    dbViewerWindow.loadURL(entry.url);
  } else {
    dbViewerWindow.loadFile(entry.filePath, { query: { mode: 'db-viewer' } });
  }

  dbViewerWindow.webContents.on('did-fail-load', () => {
    dbViewerWindow?.loadFile(entry.filePath, { query: { mode: 'db-viewer' } });
  });

  dbViewerWindow.webContents.on('before-input-event', (event, input) => {
    if (!app.isPackaged && input.key === 'F12' && input.type === 'keyDown') {
      dbViewerWindow?.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
}

/** Sends an IPC push event to all currently alive main, widget, debug, theme editor, and database viewer windows. */
function broadcastToAllWindows(channel: string, payload: any): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
  if (widgetWindow && !widgetWindow.isDestroyed()) {
    widgetWindow.webContents.send(channel, payload);
  }
  if (debugWindow && !debugWindow.isDestroyed()) {
    debugWindow.webContents.send(channel, payload);
  }
  if (themeEditorWindow && !themeEditorWindow.isDestroyed()) {
    themeEditorWindow.webContents.send(channel, payload);
  }
  if (dbViewerWindow && !dbViewerWindow.isDestroyed()) {
    dbViewerWindow.webContents.send(channel, payload);
  }
}

let cachedTrayBrandIcon: Electron.NativeImage | null = null;

function resolveAppIconPath(fileName: 'icon.ico' | 'icon.png'): string | null {
  const candidates = [
    path.join(app.getAppPath(), 'build', fileName),
    path.join(__dirname, '..', '..', 'build', fileName),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {}
  }
  return null;
}

/**
 * Resolves the platform-appropriate application window icon path (`.ico` on Windows,
 * `.png` on Linux/macOS), falling back to {@link createTrayNativeImage} if unavailable.
 */
function getAppWindowIcon(): string | Electron.NativeImage {
  if (process.platform === 'win32') {
    return resolveAppIconPath('icon.ico') || createTrayNativeImage();
  }
  return resolveAppIconPath('icon.png') || createTrayNativeImage();
}

/**
 * Loads the multi-DPI brand logo icon matching the in-app sky-to-emerald CloudSun mark,
 * with a clean bitmap fallback if asset files are unavailable.
 */
function createTrayNativeImage(): Electron.NativeImage {
  if (cachedTrayBrandIcon && !cachedTrayBrandIcon.isEmpty()) {
    return cachedTrayBrandIcon;
  }

  const pngPath = resolveAppIconPath('icon.png');
  if (pngPath) {
    try {
      const source = nativeImage.createFromPath(pngPath);
      if (!source.isEmpty()) {
        const multiDpi = nativeImage.createEmpty();
        multiDpi.addRepresentation({
          scaleFactor: 1,
          dataURL: source
            .resize({ width: 16, height: 16, quality: 'best' })
            .toDataURL(),
        });
        multiDpi.addRepresentation({
          scaleFactor: 1.5,
          dataURL: source
            .resize({ width: 24, height: 24, quality: 'best' })
            .toDataURL(),
        });
        multiDpi.addRepresentation({
          scaleFactor: 2,
          dataURL: source
            .resize({ width: 32, height: 32, quality: 'best' })
            .toDataURL(),
        });
        if (!multiDpi.isEmpty()) {
          cachedTrayBrandIcon = multiDpi;
          return multiDpi;
        }
      }
    } catch {}
  }

  const icoPath = resolveAppIconPath('icon.ico');
  if (icoPath) {
    try {
      const icoImg = nativeImage.createFromPath(icoPath);
      if (!icoImg.isEmpty()) {
        cachedTrayBrandIcon = icoImg;
        return icoImg;
      }
    } catch {}
  }

  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  const pad = 1.5;
  const half = size / 2 - pad;
  const radius = 6.5;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dx = Math.max(Math.abs(x + 0.5 - size / 2) - (half - radius), 0);
      const dy = Math.max(Math.abs(y + 0.5 - size / 2) - (half - radius), 0);
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= radius) {
        const t = Math.min(1, Math.max(0, (x + y) / (2 * size)));
        const r = Math.round(56 * (1 - t) + 16 * t);
        const g = Math.round(189 * (1 - t) + 185 * t);
        const b = Math.round(248 * (1 - t) + 129 * t);
        buf[idx] = b;
        buf[idx + 1] = g;
        buf[idx + 2] = r;
        buf[idx + 3] = dist > radius - 1 ? Math.round((radius - dist) * 255) : 255;
      } else {
        buf[idx + 3] = 0;
      }
    }
  }

  const fallback = nativeImage.createFromBitmap(buf, { width: size, height: size });
  cachedTrayBrandIcon = fallback;
  return fallback;
}

function updateTrayTooltipAndMenu(): void {
  if (!tray) return;

  const updateSeq = ++trayUpdateSeq;
  const stations = store.getCachedStations();
  const settings = store.getSettings();
  const defaultIcon = createTrayNativeImage();
  const reading = resolveTaskbarReading(stations, settings);
  const secondaryEnabled =
    settings.taskbarDisplayMode !== 'icon' &&
    Boolean(settings.taskbarSecondaryEnabled);
  const secondaryReading = secondaryEnabled
    ? resolveSecondaryTaskbarReading(stations, settings)
    : null;

  if (secondaryEnabled) {
    if (!secondaryTray || secondaryTray.isDestroyed()) {
      secondaryTray = new Tray(defaultIcon);
      secondaryTray.setTitle('winAtmo');
      secondaryTray.setToolTip('winAtmo');
      secondaryTray.on('click', () => {
        showMainWindow();
      });
    }
  } else if (secondaryTray) {
    if (!secondaryTray.isDestroyed()) {
      secondaryTray.destroy();
    }
    secondaryTray = null;
  }

  // Update System Tray icon(s) and Window Taskbar Overlay sequentially
  void (async () => {
    const primaryImg = await generateTaskbarIcon(reading, defaultIcon);
    if (updateSeq !== trayUpdateSeq) return;
    if (tray && !tray.isDestroyed()) {
      tray.setImage(primaryImg);
    }
    if (process.platform === 'win32' && mainWindow && !mainWindow.isDestroyed()) {
      if (reading) {
        mainWindow.setOverlayIcon(primaryImg, reading.fullLabel);
      } else {
        mainWindow.setOverlayIcon(null, '');
      }
    }
    if (secondaryEnabled && secondaryTray && !secondaryTray.isDestroyed()) {
      const secondaryImg = await generateTaskbarIcon(
        secondaryReading,
        defaultIcon
      );
      if (updateSeq !== trayUpdateSeq) return;
      if (secondaryTray && !secondaryTray.isDestroyed()) {
        secondaryTray.setImage(secondaryImg);
      }
    }
  })();

  const summaryLines: string[] = [];
  if (settings.pinnedSensors.length > 0 && stations.length > 0) {
    for (const pin of settings.pinnedSensors) {
      const st = stations.find((s) => s.id === pin.stationId);
      const mod = st?.modules.find((m) => m.id === pin.moduleId);
      if (mod?.dashboard) {
        const valStr = formatPinnedReadingForTray(
          mod.dashboard,
          pin.metric,
          settings
        );
        summaryLines.push(`${mod.moduleName}: ${valStr}`);
      }
    }
  } else if (stations.length > 0) {
    const first = stations[0];
    for (const mod of first.modules.slice(0, 3)) {
      if (mod.dashboard?.Temperature !== undefined) {
        summaryLines.push(
          `${mod.moduleName}: ${mod.dashboard.Temperature.toFixed(1)}°C`
        );
      }
    }
  } else {
    summaryLines.push('Not connected — Open to sign in');
  }

  const primaryLines: string[] = [];
  if (reading) {
    primaryLines.push(`${reading.fullLabel} • winAtmo`);
    if (secondaryReading) {
      primaryLines.push(secondaryReading.fullLabel);
    }
    primaryLines.push('─────────────────────');
  } else {
    primaryLines.push('winAtmo');
  }
  primaryLines.push(...summaryLines);
  tray.setToolTip(primaryLines.join('\n'));

  if (secondaryTray && !secondaryTray.isDestroyed()) {
    const secondaryLines: string[] = [
      `${secondaryReading ? secondaryReading.fullLabel : 'Second Sensor'} • winAtmo`,
      '─────────────────────',
      ...summaryLines,
    ];
    secondaryTray.setToolTip(secondaryLines.join('\n'));
  }

  const menuItems: Electron.MenuItemConstructorOptions[] = [];

  if (reading || secondaryReading) {
    if (reading) {
      menuItems.push({
        label: `Current: ${reading.fullLabel}`,
        enabled: false,
      });
    }
    if (secondaryReading) {
      menuItems.push({
        label: `Second: ${secondaryReading.fullLabel}`,
        enabled: false,
      });
    }
    menuItems.push({ type: 'separator' });
  }

  menuItems.push(
    {
      label: 'Open winAtmo Studio',
      click: () => showMainWindow(),
    },
    {
      label: settings.widgetEnabled
        ? 'Hide Taskbar Widget'
        : 'Show Taskbar Widget',
      click: () => {
        store.updateSettings({
          widgetEnabled: !settings.widgetEnabled,
        });
        createOrUpdateWidgetWindow();
        broadcastToAllWindows('settings:updated', store.getPublicSettings());
        updateTrayTooltipAndMenu();
      },
    },
    {
      label: 'Reset Taskbar Widget Position',
      click: () => {
        isWidgetExpanded = false;
        collapsedBoundsBeforeExpand = null;
        store.updateSettings({
          widgetPosition: undefined,
          widgetSize: undefined,
          widgetExpanded: false,
          widgetExpandedSize: undefined,
        });
        if (widgetWindow && !widgetWindow.isDestroyed()) {
          const b = getDefaultWidgetBounds(false);
          widgetTargetSize = { width: b.width, height: b.height };
          widgetWindow.setBounds(b);
        }
        broadcastToAllWindows('settings:updated', store.getPublicSettings());
      },
    },
    { type: 'separator' },
    {
      label: 'Sync Sensors Now',
      click: async () => {
        await client.syncHistoricalData();
        broadcastToAllWindows('stations:updated', store.getCachedStations());
        updateTrayTooltipAndMenu();
      },
    },
    { type: 'separator' },
    {
      label: process.platform === 'win32' ? 'Start with Windows' : 'Start on Login',
      type: 'checkbox',
      checked: Boolean(settings.launchOnStartup),
      click: () => {
        const nextVal = !settings.launchOnStartup;
        store.updateSettings({
          launchOnStartup: nextVal,
        });
        applyStartupRegistration(nextVal);
        broadcastToAllWindows('settings:updated', store.getPublicSettings());
        updateTrayTooltipAndMenu();
      },
    },
    { type: 'separator' },
    {
      label: 'Quit winAtmo',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    }
  );

  const contextMenu = Menu.buildFromTemplate(menuItems);
  tray.setContextMenu(contextMenu);
  if (secondaryTray && !secondaryTray.isDestroyed()) {
    secondaryTray.setContextMenu(contextMenu);
  }
}

function formatPinnedReadingForTray(
  d: any,
  metric: string,
  settings: UserSettings
): string {
  switch (metric) {
    case 'temperature': {
      if (d.Temperature === undefined) return '--';
      const v =
        settings.temperatureUnit === 'F'
          ? (d.Temperature * 9) / 5 + 32
          : d.Temperature;
      return `${v.toFixed(1)}°${settings.temperatureUnit}`;
    }
    case 'humidity':
      return d.Humidity !== undefined ? `${d.Humidity}%` : '--';
    case 'co2':
      return d.CO2 !== undefined ? `${d.CO2} ppm` : '--';
    case 'pressure':
      return d.Pressure !== undefined
        ? `${d.Pressure.toFixed(1)} ${settings.pressureUnit}`
        : '--';
    case 'noise':
      return d.Noise !== undefined ? `${d.Noise} dB` : '--';
    case 'rain':
      return d.Rain !== undefined ? `${d.Rain.toFixed(1)} mm` : '--';
    case 'windstrength':
      return d.WindStrength !== undefined ? `${d.WindStrength} km/h` : '--';
    default:
      return '--';
  }
}

let tokenAutoUpdateTimer: NodeJS.Timeout | null = null;

/**
 * Schedules periodic background token refreshes and scheduled full data syncs
 * based on the user's configured sync interval.
 */
function setupTokenAutoUpdate(): void {
  if (tokenAutoUpdateTimer) {
    clearInterval(tokenAutoUpdateTimer);
    tokenAutoUpdateTimer = null;
  }
  // Check token every 3 minutes
  tokenAutoUpdateTimer = setInterval(async () => {
    const session = store.getSession();
    if (!session.loggedIn || session.authMethod === 'demo') return;
    if (store.getSettings().autoUpdateTokens !== false) {
      try {
        const res = await client.autoRefreshToken();
        if (res.refreshed) {
          console.log('[winAtmo] Background token auto-updated successfully.');
          broadcastToAllWindows('account:updated', store.getAccountInfo());
          updateTrayTooltipAndMenu();
        }
      } catch (err) {
        console.warn(
          '[winAtmo] Background token auto-update check failed:',
          err
        );
      }
    }
  }, 3 * 60 * 1000);
}

function setRegistryStringValue(
  keyPath: string,
  valueName: string,
  valueData: string
): Promise<void> {
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['add', keyPath, '/v', valueName, '/t', 'REG_SZ', '/d', valueData, '/f'],
      { windowsHide: true },
      () => resolve()
    );
  });
}

/**
 * Registers the `winAtmo` AppUserModelID display metadata and Start Menu shortcut on
 * non-Store Windows builds so toast notifications show "winAtmo" instead of "Electron".
 */
async function ensureWindowsNotificationIdentity(aumid: string): Promise<void> {
  if (process.platform !== 'win32' || process.windowsStore) {
    return;
  }

  try {
    const regKey = `HKCU\\Software\\Classes\\AppUserModelId\\${aumid}`;
    const iconUri = resolveAppIconPath('icon.png') || resolveAppIconPath('icon.ico');
    await setRegistryStringValue(regKey, 'DisplayName', 'winAtmo');
    await setRegistryStringValue(regKey, 'IconBackgroundColor', '0');
    if (iconUri) {
      await setRegistryStringValue(regKey, 'IconUri', iconUri);
    }
  } catch (err) {
    console.warn('[Main] Failed to register AppUserModelId metadata:', err);
  }

  try {
    const programsDir = path.join(
      app.getPath('appData'),
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs'
    );
    if (!fs.existsSync(programsDir)) {
      return;
    }

    const shortcutPath = path.join(programsDir, 'winAtmo.lnk');
    const appPath = app.getAppPath();
    const mainScript = path.join(appPath, 'dist', 'main', 'main.js');
    shell.writeShortcutLink(shortcutPath, 'replace', {
      target: process.execPath,
      args: !app.isPackaged ? `"${mainScript}"` : '',
      cwd: app.isPackaged ? path.dirname(process.execPath) : appPath,
      description: 'winAtmo',
      icon: resolveAppIconPath('icon.ico') || process.execPath,
      iconIndex: 0,
      appUserModelId: aumid,
    });

    const staleElectronShortcut = path.join(programsDir, 'Electron.lnk');
    if (fs.existsSync(staleElectronShortcut)) {
      try {
        const existing = shell.readShortcutLink(staleElectronShortcut);
        if (
          existing?.target &&
          path.normalize(existing.target).toLowerCase() ===
            path.normalize(process.execPath).toLowerCase()
        ) {
          fs.unlinkSync(staleElectronShortcut);
        }
      } catch {}
    }
  } catch (err) {
    console.warn('[Main] Failed to update Start Menu notification shortcut:', err);
  }
}

interface NotificationClickTarget {
  focusModuleId?: string;
  focusMetric?: string;
  highlights?: Array<{ moduleId: string; metric: string }>;
}

const MAX_RETAINED_NOTIFICATIONS = 25;
const activeNotifications = new Map<
  string,
  { notification: Notification; target: NotificationClickTarget }
>();
let lastNotificationTarget: NotificationClickTarget | null = null;
let notificationSeq = 0;
let pendingFallbackActivationTimer: NodeJS.Timeout | null = null;
let lastNotificationActivation: {
  at: number;
  signature: string;
  exact: boolean;
} = {
  at: 0,
  signature: '',
  exact: false,
};

/** Returns a stable signature string identifying a notification's focus and highlight targets. */
function getNotificationTargetSignature(
  target: NotificationClickTarget | null
): string {
  if (!target) return 'none';
  return JSON.stringify({
    focusModuleId: target.focusModuleId || null,
    focusMetric: target.focusMetric || null,
    highlights: Array.isArray(target.highlights)
      ? target.highlights.map((h) => `${h.moduleId}::${h.metric}`)
      : [],
  });
}

/** Opens the main window on the Sensors tab and highlights the notification's target metric(s). */
function activateNotificationTarget(
  target: NotificationClickTarget | null,
  source: string,
  exact = true
): void {
  if (exact && pendingFallbackActivationTimer) {
    clearTimeout(pendingFallbackActivationTimer);
    pendingFallbackActivationTimer = null;
  }

  const now = Date.now();
  const signature = getNotificationTargetSignature(target);

  if (!exact && now - lastNotificationActivation.at < 400) {
    return;
  }
  if (
    exact &&
    lastNotificationActivation.exact &&
    lastNotificationActivation.signature === signature &&
    now - lastNotificationActivation.at < 400
  ) {
    return;
  }

  lastNotificationActivation = { at: now, signature, exact };

  const targetSummary = target?.highlights?.length
    ? target.highlights.map((h) => `${h.moduleId} (${h.metric})`).join(', ')
    : target?.focusModuleId
      ? `${target.focusModuleId} (${target.focusMetric || 'dashboard'})`
      : 'Sensors overview';

  debugLogger?.log(
    'info',
    'AirQualityAlert',
    `Windows notification clicked (${source})`,
    targetSummary
  );

  showMainWindow(target?.focusModuleId, target?.focusMetric, {
    targetTab: 'dashboard',
    highlights: target?.highlights,
  });
}

/** Displays a native Windows toast notification and focuses the relevant sensor if clicked. */
function showWindowsNotification(payload: {
  title: string;
  body: string;
  focusModuleId?: string;
  focusMetric?: string;
  highlights?: Array<{ moduleId: string; metric: string }>;
}): { sent: boolean; error?: string } {
  try {
    if (!Notification.isSupported()) {
      return {
        sent: false,
        error: 'System notifications are not supported in this environment.',
      };
    }

    const id = `winatmo-aq-${Date.now()}-${++notificationSeq}`;
    const target: NotificationClickTarget = {
      focusModuleId: payload.focusModuleId,
      focusMetric: payload.focusMetric,
      highlights: payload.highlights,
    };

    const notification = new Notification({
      id,
      title: payload.title,
      body: payload.body,
      icon: resolveAppIconPath('icon.png') || createTrayNativeImage(),
    });

    activeNotifications.set(id, { notification, target });
    if (activeNotifications.size > MAX_RETAINED_NOTIFICATIONS) {
      const oldestKey = activeNotifications.keys().next().value;
      if (oldestKey) {
        activeNotifications.delete(oldestKey);
      }
    }
    lastNotificationTarget = target;

    notification.on('click', () => {
      activateNotificationTarget(target, 'instance-click', true);
    });
    notification.on('failed', (_event, error) => {
      activeNotifications.delete(id);
      debugLogger?.log(
        'warn',
        'AirQualityAlert',
        `Windows notification failed: ${error}`
      );
    });

    notification.show();
    return { sent: true };
  } catch (err: any) {
    return {
      sent: false,
      error: err?.message || 'Failed to display Windows notification.',
    };
  }
}

/** Evaluates live indoor readings against alert thresholds and shows a Windows notification if needed. */
function evaluateAndNotifyAirQuality(stations: WeatherStation[]): void {
  if (!store || !Array.isArray(stations) || stations.length === 0) return;
  const settings = store.getSettings();
  const events = airQualityAlerts.evaluate(stations, settings);
  if (events.length === 0) return;

  const payload = formatAirQualityNotification(events, settings);
  if (!payload) return;

  const res = showWindowsNotification(payload);
  if (res.sent) {
    debugLogger.log(
      'info',
      'AirQualityAlert',
      `Sent Windows notification: ${payload.title}`,
      payload.body
    );
  } else {
    debugLogger.log(
      'warn',
      'AirQualityAlert',
      `Could not send Windows notification: ${res.error || 'unknown error'}`
    );
  }
}

/**
 * Executes a full weather, security, and historical measurement synchronization
 * cycle and broadcasts updated data and taskbar icons.
 *
 * @param trigger - Whether the sync was initiated on startup or by the background timer.
 */
async function runFullSync(trigger: 'startup' | 'scheduled'): Promise<void> {
  const session = store.getSession();
  if (!session.loggedIn) return;

  if (trigger === 'scheduled' && client.isRateLimited()) {
    debugLogger.log(
      'warn',
      'Sync',
      'Skipping scheduled background sync during Netatmo API rate-limit cooldown.'
    );
    return;
  }

  if (store.getSettings().autoUpdateTokens !== false) {
    try {
      await client.autoRefreshToken();
    } catch {}
  }

  try {
    await client.syncHistoricalData();
    const updatedStations = store.getCachedStations();
    broadcastToAllWindows('stations:updated', updatedStations);
    updateTrayTooltipAndMenu();
    evaluateAndNotifyAirQuality(updatedStations);
  } catch (err) {
    console.warn(`[Main] ${trigger} station sync error:`, err);
  }

  if (client.isRateLimited()) {
    debugLogger.log(
      'warn',
      'Sync',
      'Skipping security refresh in current sync cycle due to Netatmo API rate-limit cooldown.'
    );
    return;
  }

  try {
    const securityPayload = await client.fetchSecurityData({
      size: 40,
      force: true,
      forceTopology: false,
    });
    broadcastToAllWindows('security:updated', securityPayload);
  } catch (secErr) {
    console.warn(`[Main] ${trigger} security refresh error:`, secErr);
  }
}

function formatDurationShort(ms: number): string {
  const totalSecs = Math.max(1, Math.round(ms / 1000));
  if (totalSecs < 60) return `${totalSecs}s`;
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

interface StartupSyncDecision {
  skip: boolean;
  reason?: string;
  remainingMs?: number;
  lastSyncMs?: number;
  intervalMs: number;
}

/**
 * Checks SQLite sync history on startup to avoid redundant API syncs when the database
 * was already updated within the configured refresh interval.
 */
function evaluateStartupSync(): StartupSyncDecision {
  const session = store.getSession();
  const intervalMinutes = Math.max(
    10,
    store.getSettings().refreshIntervalMinutes || 10
  );
  const intervalMs = intervalMinutes * 60 * 1000;

  if (!session.loggedIn) {
    return { skip: true, reason: 'not logged in', intervalMs };
  }
  if (session.authMethod === 'demo') {
    return { skip: false, intervalMs };
  }
  if (store.getCachedStations().length === 0) {
    return { skip: false, reason: 'no cached stations', intervalMs };
  }

  const dbSync = db.getLastSyncState();
  if (dbSync.syncLogCount === 0) {
    return {
      skip: false,
      reason: 'no historical sync coverage in SQLite',
      intervalMs,
    };
  }
  if (!dbSync.lastWeatherSyncMs || !Number.isFinite(dbSync.lastWeatherSyncMs)) {
    return {
      skip: false,
      reason: 'no previous sync timestamp in SQLite',
      intervalMs,
    };
  }

  const elapsedMs = Date.now() - dbSync.lastWeatherSyncMs;
  if (elapsedMs < -60_000) {
    return { skip: false, reason: 'clock skew detected', intervalMs };
  }

  const clampedElapsedMs = Math.max(0, elapsedMs);
  if (clampedElapsedMs < intervalMs) {
    const remainingMs = Math.max(5_000, intervalMs - clampedElapsedMs);
    return {
      skip: true,
      remainingMs,
      lastSyncMs: dbSync.lastWeatherSyncMs,
      intervalMs,
      reason: `last sync was ${formatDurationShort(clampedElapsedMs)} ago (refresh interval: ${intervalMinutes}m; next sync in ${formatDurationShort(remainingMs)})`,
    };
  }

  return {
    skip: false,
    lastSyncMs: dbSync.lastWeatherSyncMs,
    intervalMs,
  };
}

/**
 * Schedules background refresh syncs, optionally delaying the first cycle when a recent
 * startup sync was skipped so cadence stays aligned with the SQLite last-sync timestamp.
 */
function setupRefreshSchedule(initialDelayMs?: number): void {
  if (refreshDelayTimer) {
    clearTimeout(refreshDelayTimer);
    refreshDelayTimer = null;
  }
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }

  const minutes = Math.max(10, store.getSettings().refreshIntervalMinutes || 10);
  const intervalMs = minutes * 60 * 1000;

  if (
    typeof initialDelayMs === 'number' &&
    Number.isFinite(initialDelayMs) &&
    initialDelayMs > 0 &&
    initialDelayMs < intervalMs
  ) {
    refreshDelayTimer = setTimeout(() => {
      refreshDelayTimer = null;
      void runFullSync('scheduled');
      refreshTimer = setInterval(async () => {
        await runFullSync('scheduled');
      }, intervalMs);
    }, initialDelayMs);
    return;
  }

  refreshTimer = setInterval(async () => {
    await runFullSync('scheduled');
  }, intervalMs);
}

/**
 * Registers all trusted IPC request/invoke handlers bridging renderer UI actions
 * to window controls, storage, Netatmo API calls, media downloads, and radar metadata.
 */
function registerIpcHandlers(): void {
  onTrustedIpc('window:minimize', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    win?.minimize();
  });

  onTrustedIpc('window:maximize', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  });

  onTrustedIpc('window:close', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    win?.close();
  });

  handleTrustedIpc('window:is-maximized', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    return win ? win.isMaximized() : false;
  });

  onTrustedIpc(
    'window:open-main',
    (_e, payload?: { focusModuleId?: string; focusMetric?: string }) => {
      showMainWindow(payload?.focusModuleId, payload?.focusMetric);
    }
  );

  // Taskbar Widget IPC
  handleTrustedIpc('widget:toggle', (_e, enabled?: boolean) => {
    const current = store.getSettings().widgetEnabled;
    const nextVal = enabled !== undefined ? enabled : !current;
    store.updateSettings({ widgetEnabled: nextVal });
    createOrUpdateWidgetWindow();
    const publicSettings = store.getPublicSettings();
    broadcastToAllWindows('settings:updated', publicSettings);
    updateTrayTooltipAndMenu();
    return publicSettings;
  });

  handleTrustedIpc('widget:reset-position', () => {
    isWidgetExpanded = false;
    collapsedBoundsBeforeExpand = null;
    store.updateSettings({
      widgetPosition: undefined,
      widgetSize: undefined,
      widgetExpanded: false,
      widgetExpandedSize: undefined,
    });
    if (widgetWindow && !widgetWindow.isDestroyed()) {
      const b = getDefaultWidgetBounds(false);
      widgetTargetSize = { width: b.width, height: b.height };
      widgetWindow.setContentSize(b.width, b.height);
      widgetWindow.setPosition(b.x, b.y);
    }
    const publicSettings = store.getPublicSettings();
    broadcastToAllWindows('settings:updated', publicSettings);
    return publicSettings;
  });

  handleTrustedIpc('widget:get-expand-direction', (): 'up' | 'down' => {
    if (!widgetWindow || widgetWindow.isDestroyed()) {
      return widgetExpandDirection;
    }
    return getOptimalExpandDirection(widgetWindow);
  });

  handleTrustedIpc('widget:set-expanded', (_e, expanded: boolean): 'up' | 'down' => {
    if (!widgetWindow || widgetWindow.isDestroyed()) {
      isWidgetExpanded = expanded;
      store.updateSettings({ widgetExpanded: expanded });
      return widgetExpandDirection;
    }

    const curBounds = widgetWindow.getBounds();
    const display = screen.getDisplayNearestPoint({
      x: Math.round(curBounds.x + curBounds.width / 2),
      y: Math.round(curBounds.y + curBounds.height / 2),
    });
    const workArea = display.workArea;
    const curSettings = store.getSettings();

    if (expanded) {
      // Save exact collapsed bounds before expanding so we can restore them when closing charts
      if (!isWidgetExpanded) {
        collapsedBoundsBeforeExpand = {
          x: curBounds.x,
          y: curBounds.y,
          width: curBounds.width,
          height: curBounds.height,
        };
      }

      const savedExp = curSettings.widgetExpandedSize;
      const expandedHeight = savedExp?.height
        ? Math.min(workArea.height - 8, Math.max(140, Math.round(savedExp.height)))
        : 215;
      // Keep X width strictly unchanged when clicking expand
      const targetWidth = curBounds.width;

      if (!isWidgetExpanded) {
        widgetExpandDirection = getOptimalExpandDirection(widgetWindow, expandedHeight);
      }

      isWidgetExpanded = true;
      widgetTargetSize = { width: targetWidth, height: expandedHeight };

      let newY: number;
      if (widgetExpandDirection === 'down') {
        // Towards top of display: keep top edge fixed and expand downwards
        newY = curBounds.y;
        if (newY + expandedHeight > workArea.y + workArea.height) {
          newY = Math.max(workArea.y, workArea.y + workArea.height - expandedHeight);
        }
      } else {
        // Towards bottom of display: keep bottom edge fixed and expand upwards
        const bottomEdge = curBounds.y + curBounds.height;
        newY = Math.max(workArea.y, bottomEdge - expandedHeight);
      }

      const newX = Math.max(
        workArea.x,
        Math.min(curBounds.x, workArea.x + workArea.width - targetWidth)
      );

      // Atomically set position and bounds keeping width strictly unchanged
      widgetWindow.setBounds({
        x: newX,
        y: newY,
        width: targetWidth,
        height: expandedHeight,
      });

      store.updateSettings({
        widgetExpanded: true,
        widgetSize: collapsedBoundsBeforeExpand
          ? {
              width: collapsedBoundsBeforeExpand.width,
              height: collapsedBoundsBeforeExpand.height,
            }
          : curSettings.widgetSize,
        widgetExpandedSize: { width: targetWidth, height: expandedHeight },
      });
      broadcastToAllWindows('settings:updated', store.getPublicSettings());
    } else {
      // Closing charts: persist current expanded height while keeping X width unchanged
      const prevExpandedSize = isWidgetExpanded
        ? { width: curBounds.width, height: curBounds.height }
        : curSettings.widgetExpandedSize;

      const savedCollapsed = collapsedBoundsBeforeExpand;
      const isCompact = curSettings.theme?.startsWith('compact');
      const defaultH = isCompact ? 34 : 42;
      const collapsedH =
        savedCollapsed?.height || curSettings.widgetSize?.height || defaultH;
      const targetWidth = curBounds.width;

      isWidgetExpanded = false;
      widgetTargetSize = { width: targetWidth, height: collapsedH };

      let restoreY: number;
      if (
        savedCollapsed &&
        Math.abs(curBounds.x - savedCollapsed.x) <= 12 &&
        (widgetExpandDirection === 'down'
          ? Math.abs(curBounds.y - savedCollapsed.y) <= 12
          : Math.abs(
              curBounds.y + curBounds.height - (savedCollapsed.y + savedCollapsed.height)
            ) <= 16)
      ) {
        // Widget wasn't dragged elsewhere while expanded -> restore exact initial Y
        restoreY = savedCollapsed.y;
      } else if (widgetExpandDirection === 'down') {
        // Minimize upwards to current top edge
        restoreY = curBounds.y;
      } else {
        // Minimize downwards to current bottom edge
        restoreY = curBounds.y + curBounds.height - collapsedH;
      }

      restoreY = Math.max(
        workArea.y,
        Math.min(restoreY, workArea.y + workArea.height - collapsedH)
      );
      const newX = Math.max(
        workArea.x,
        Math.min(curBounds.x, workArea.x + workArea.width - targetWidth)
      );

      collapsedBoundsBeforeExpand = null;
      widgetWindow.setBounds({
        x: newX,
        y: restoreY,
        width: targetWidth,
        height: collapsedH,
      });
      store.updateSettings({
        widgetExpanded: false,
        widgetExpandedSize: prevExpandedSize,
        widgetPosition: { x: newX, y: restoreY },
        widgetSize: { width: targetWidth, height: collapsedH },
      });
      broadcastToAllWindows('settings:updated', store.getPublicSettings());
    }

    return widgetExpandDirection;
  });

  onTrustedIpc('widget:move-by', (_e, delta: { dx: number; dy: number }) => {
    if (!widgetWindow || widgetWindow.isDestroyed()) return;
    if (store.getSettings().widgetLocked) return;
    const [curX, curY] = widgetWindow.getPosition();
    const nextX = Math.round(curX + delta.dx);
    const nextY = Math.round(curY + delta.dy);
    widgetWindow.setBounds({
      x: nextX,
      y: nextY,
      width: widgetTargetSize.width,
      height: widgetTargetSize.height,
    });
  });

  onTrustedIpc(
    'widget:resize',
    (_e, size: { width: number; height: number }) => {
      if (!widgetWindow || widgetWindow.isDestroyed()) return;
      const [curX, curY] = widgetWindow.getPosition();
      const [curW, curH] = widgetWindow.getContentSize();
      const display = screen.getDisplayNearestPoint({
        x: Math.round(curX + curW / 2),
        y: Math.round(curY + curH / 2),
      });
      const workArea = display.workArea;
      const maxW = Math.max(120, workArea.width);
      const minH = isWidgetExpanded ? 140 : 30;
      const w = Math.min(maxW, Math.max(120, Math.round(size.width)));
      const h = Math.min(
        Math.max(minH, workArea.height - 8),
        Math.max(minH, Math.round(size.height))
      );
      widgetTargetSize = { width: w, height: h };

      let nextX = curX;
      if (curX + w > workArea.x + workArea.width) {
        nextX = Math.max(workArea.x, workArea.x + workArea.width - w);
      } else if (curX < workArea.x) {
        nextX = workArea.x;
      }

      let nextY = curY;
      if (nextY + h > workArea.y + workArea.height) {
        nextY = Math.max(workArea.y, workArea.y + workArea.height - h);
      } else if (nextY < workArea.y) {
        nextY = workArea.y;
      }

      widgetWindow.setBounds({
        x: nextX,
        y: nextY,
        width: w,
        height: h,
      });

      debouncedSaveWidgetSize();
    }
  );

  // Authentication IPC
  handleTrustedIpc('auth:get-account', () => {
    return store.getAccountInfo();
  });

  handleTrustedIpc('auth:web-login', async () => {
    const res = await webAuth.startWebLogin(mainWindow || undefined);
    if (res.success) {
      client.resetApiCaches();
      broadcastToAllWindows('stations:updated', store.getCachedStations());
      updateTrayTooltipAndMenu();
      createOrUpdateWidgetWindow();
      // Start initial 14-day (or configured) historical data load in background
      client.syncHistoricalData().then(() => {
        broadcastToAllWindows('stations:updated', store.getCachedStations());
      });
    }
    return res;
  });

  handleTrustedIpc(
    'auth:oauth-login',
    async (
      _e,
      payload: {
        clientId: string;
        clientSecret: string;
        storeLocally?: boolean;
      }
    ) => {
      const res = await webAuth.startOAuthLogin(
        payload.clientId,
        payload.clientSecret,
        mainWindow || undefined,
        payload.storeLocally !== false
      );
      if (res.success) {
        client.resetApiCaches();
        broadcastToAllWindows('stations:updated', store.getCachedStations());
        broadcastToAllWindows('account:updated', store.getAccountInfo());
        broadcastToAllWindows('settings:updated', store.getPublicSettings());
        updateTrayTooltipAndMenu();
        createOrUpdateWidgetWindow();
        client.syncHistoricalData().then(() => {
          broadcastToAllWindows('stations:updated', store.getCachedStations());
        });
      }
      return res;
    }
  );

  handleTrustedIpc(
    'auth:token-login',
    async (
      _e,
      payload: {
        accessToken: string;
        refreshToken?: string;
        clientId?: string;
        clientSecret?: string;
        storeLocally?: boolean;
      }
    ) => {
      const res = await client.verifyAndSaveWebToken(
        payload.accessToken,
        payload.refreshToken,
        [],
        'token',
        payload.clientId,
        payload.clientSecret,
        payload.storeLocally
      );
      if (res.valid) {
        client.resetApiCaches();
        broadcastToAllWindows('stations:updated', store.getCachedStations());
        broadcastToAllWindows('account:updated', store.getAccountInfo());
        broadcastToAllWindows('settings:updated', store.getPublicSettings());
        updateTrayTooltipAndMenu();
        createOrUpdateWidgetWindow();
        client.syncHistoricalData().then(() => {
          broadcastToAllWindows('stations:updated', store.getCachedStations());
        });
        return { success: true, account: res.account };
      }
      return { success: false, error: res.error };
    }
  );

  handleTrustedIpc(
    'auth:save-api-keys',
    async (
      _e,
      payload: {
        clientId: string;
        clientSecret?: string;
        accessToken?: string;
        refreshToken?: string;
        autoUpdate?: boolean;
      }
    ) => {
      const res = await store.saveApiKeys(payload);
      if (res.success) {
        broadcastToAllWindows('settings:updated', store.getPublicSettings());
        broadcastToAllWindows('account:updated', store.getAccountInfo());
      }
      return res;
    }
  );

  handleTrustedIpc('auth:get-stored-keys-info', () => {
    return store.getStoredApiKeysInfo();
  });

  handleTrustedIpc('auth:clear-stored-keys', async () => {
    await store.clearStoredApiKeys(true);
    broadcastToAllWindows('settings:updated', store.getPublicSettings());
    broadcastToAllWindows('account:updated', store.getAccountInfo());
    return { success: true };
  });

  handleTrustedIpc('auth:refresh-token-now', async () => {
    const res = await client.autoRefreshToken(true);
    if (res.refreshed) {
      broadcastToAllWindows('account:updated', store.getAccountInfo());
      updateTrayTooltipAndMenu();
    }
    return res;
  });

  handleTrustedIpc('auth:demo-mode', async () => {
    const res = await client.enableDemoMode();
    broadcastToAllWindows('stations:updated', res.stations);
    broadcastToAllWindows('settings:updated', store.getPublicSettings());
    updateTrayTooltipAndMenu();
    createOrUpdateWidgetWindow();
    return res;
  });

  handleTrustedIpc(
    'auth:logout',
    async (
      _e,
      payload?: { eraseDatabase?: boolean; clearStoredKeys?: boolean }
    ) => {
      const wasDemo = store.getSession().authMethod === 'demo';
      await webAuth.clearWebSession();
      client.resetApiCaches();
      airQualityAlerts.reset();
      store.clearSession(
        Boolean(payload?.eraseDatabase || payload?.clearStoredKeys)
      );
      if (payload?.eraseDatabase) {
        db.clearAllHistory();
        db.clearSecurityData();
      } else if (wasDemo) {
        db.clearDemoHistory();
      }
      broadcastToAllWindows('stations:updated', []);
      broadcastToAllWindows('account:updated', store.getAccountInfo());
      updateTrayTooltipAndMenu();
      createOrUpdateWidgetWindow();
      return { success: true };
    }
  );

  // Stations & History IPC
  handleTrustedIpc('stations:get-cached', () => {
    return {
      stations: store.getCachedStations(),
      lastSyncAt: store.getLastSyncAt(),
    };
  });

  handleTrustedIpc('stations:refresh', async () => {
    const stations = await client.fetchStations({ force: true });
    broadcastToAllWindows('stations:updated', stations);
    updateTrayTooltipAndMenu();
    evaluateAndNotifyAirQuality(stations);
    return stations;
  });

  handleTrustedIpc('stations:get-tile-order', () => {
    return db.getSensorTileOrder();
  });

  handleTrustedIpc(
    'stations:set-tile-order',
    (_e, payload: { stationId: string; moduleIds: string[] }) => {
      if (
        !payload ||
        typeof payload.stationId !== 'string' ||
        payload.stationId.trim().length === 0 ||
        payload.stationId.length > 128 ||
        !Array.isArray(payload.moduleIds) ||
        payload.moduleIds.length > 200
      ) {
        return db.getSensorTileOrder();
      }
      const safeIds = payload.moduleIds.filter(
        (id): id is string =>
          typeof id === 'string' && id.trim().length > 0 && id.length <= 128
      );
      return db.setSensorTileOrder(payload.stationId, safeIds);
    }
  );

  handleTrustedIpc('stations:reset-tile-order', (_e, stationId?: string) => {
    if (
      stationId !== undefined &&
      (typeof stationId !== 'string' || stationId.length > 128)
    ) {
      return db.getSensorTileOrder();
    }
    return db.resetSensorTileOrder(stationId);
  });

  handleTrustedIpc(
    'history:sync',
    async (
      _e,
      options?: {
        forceFull?: boolean;
        customDays?: number;
        scale?: NetatmoScale;
      }
    ) => {
      const progress = await client.syncHistoricalData(options);
      const updatedStations = store.getCachedStations();
      broadcastToAllWindows('stations:updated', updatedStations);
      updateTrayTooltipAndMenu();
      evaluateAndNotifyAirQuality(updatedStations);
      return progress;
    }
  );

  handleTrustedIpc('history:get-progress', () => {
    return client.getSyncProgress();
  });

  handleTrustedIpc('history:query', async (_e, req: MeasureQueryRequest) => {
    return client.queryMeasureSeries(req);
  });

  // Storage & CSV Export IPC
  handleTrustedIpc('storage:stats', async () => {
    return new Promise((resolve) => {
      setImmediate(() => {
        try {
          resolve(db.getStorageStats());
        } catch {
          resolve({
            dbPath: '',
            fileSizeBytes: 0,
            totalPoints: 0,
            moduleCount: 0,
            oldestTimestamp: null,
            newestTimestamp: null,
            securityEventsCount: 0,
            securityCamerasCount: 0,
            securityPersonsCount: 0,
            byScale: [],
          });
        }
      });
    });
  });

  handleTrustedIpc('storage:clear', () => {
    client.resetApiCaches();
    return db.clearAllHistory();
  });

  handleTrustedIpc('storage:clear-security', () => {
    client.resetApiCaches();
    const stats = db.clearSecurityData();
    broadcastToAllWindows('security:cleared', true);
    return stats;
  });

  handleTrustedIpc('storage:optimize', () => {
    return db.optimizeDatabase();
  });

  handleTrustedIpc(
    'storage:export-csv',
    async (
      _e,
      payload: { series: MeasureSeries[]; defaultFileName?: string }
    ) => {
      if (!payload.series || payload.series.length === 0) {
        return { success: false, error: 'No chart series data to export.' };
      }

      const { canceled, filePath } = await dialog.showSaveDialog(
        mainWindow || undefined!,
        {
          title: 'Export Sensor History to CSV',
          defaultPath:
            payload.defaultFileName ||
            `winAtmo-export-${new Date().toISOString().slice(0, 10)}.csv`,
          filters: [{ name: 'CSV File', extensions: ['csv'] }],
        }
      );

      if (canceled || !filePath) {
        return { success: false, error: 'Export cancelled' };
      }

      try {
        // Merge timestamps across all exported series
        const tsSet = new Set<number>();
        const seriesMaps = payload.series.map((s) => {
          const map = new Map<number, number>();
          for (const p of s.points) {
            tsSet.add(p.ts);
            map.set(p.ts, p.value);
          }
          return {
            header: escapeCsvCell(
              `${s.stationName} - ${s.moduleName} (${s.metric})`
            ),
            map,
          };
        });

        const sortedTs = Array.from(tsSet).sort((a, b) => a - b);
        const lines: string[] = [];
        lines.push(
          ['Timestamp_UTC', 'ISO_DateTime', ...seriesMaps.map((s) => s.header)].join(',')
        );

        for (const ts of sortedTs) {
          const iso = new Date(ts * 1000).toISOString();
          const vals = seriesMaps.map((sm) => {
            const v = sm.map.get(ts);
            return v !== undefined && Number.isFinite(Number(v))
              ? String(Number(v))
              : '';
          });
          lines.push([String(Math.floor(ts)), iso, ...vals].join(','));
        }

        fs.writeFileSync(filePath, lines.join('\n'), 'utf-8');
        return { success: true, filePath };
      } catch (err: any) {
        return {
          success: false,
          error: err?.message || 'Failed to write CSV file.',
        };
      }
    }
  );

  // Settings IPC
  handleTrustedIpc('settings:get', () => {
    const s = store.getPublicSettings();
    applyNativeWindowTheme(s.theme);
    return s;
  });

  handleTrustedIpc('settings:update', async (_e, rawPartial: Partial<UserSettings>) => {
    const partial = sanitizePartialSettings(rawPartial);
    const prev = store.getSettings();
    const isThemeChange = Boolean(partial.theme && partial.theme !== prev.theme);

    if (isThemeChange) {
      // Reset stored widgetSize so the new theme automatically recalculates minimal fit for sensors
      delete partial.widgetSize;
      store.updateSettings({ widgetSize: undefined });
    }

    store.updateSettings(partial);
    const updatedPublic = store.getPublicSettings();

    applyNativeWindowTheme(updatedPublic.theme);

    if (
      isThemeChange ||
      partial.widgetEnabled !== undefined ||
      partial.widgetAlwaysOnTop !== undefined ||
      partial.widgetOpacity !== undefined ||
      partial.widgetLocked !== undefined ||
      partial.pinnedSensors !== undefined
    ) {
      createOrUpdateWidgetWindow(partial.pinnedSensors !== undefined || isThemeChange);
    }

    if (partial.refreshIntervalMinutes !== undefined) {
      setupRefreshSchedule();
    }

    if (
      partial.launchOnStartup !== undefined &&
      partial.launchOnStartup !== prev.launchOnStartup
    ) {
      applyStartupRegistration(Boolean(partial.launchOnStartup));
    }

    broadcastToAllWindows('settings:updated', updatedPublic);
    updateTrayTooltipAndMenu();

    if (partial.airQualityAlertsEnabled === false) {
      airQualityAlerts.reset();
    }
    if (
      partial.airQualityAlertCo2Threshold !== undefined ||
      partial.airQualityAlertCo2Enabled === false
    ) {
      airQualityAlerts.reset('co2');
    }
    if (
      partial.airQualityAlertHumidityThreshold !== undefined ||
      partial.airQualityAlertHumidityEnabled === false
    ) {
      airQualityAlerts.reset('humidity');
    }
    if (
      partial.airQualityAlertLowTempThresholdC !== undefined ||
      partial.airQualityAlertLowTempEnabled === false
    ) {
      airQualityAlerts.reset('low_temp');
    }

    // If user increased historyDays or turned on historyMaxMode, trigger background sync automatically!
    const historyExpanded =
      (updatedPublic.historyMaxMode && !prev.historyMaxMode) ||
      (!updatedPublic.historyMaxMode && updatedPublic.historyDays > prev.historyDays) ||
      updatedPublic.defaultScale !== prev.defaultScale;

    if (historyExpanded && store.getSession().loggedIn) {
      client.syncHistoricalData().then(() => {
        broadcastToAllWindows('stations:updated', store.getCachedStations());
      });
    }

    return updatedPublic;
  });

const MICROSOFT_STORE_REVIEW_URI =
  'ms-windows-store://review/?ProductId=9P5LDB7WCKFG';
const MICROSOFT_STORE_WEB_URL =
  'https://apps.microsoft.com/detail/9P5LDB7WCKFG';

  handleTrustedIpc('shell:open-external', async (_e, url: string) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        await shell.openExternal(parsed.toString());
      }
    } catch {}
  });

  handleTrustedIpc(
    'weather:get-forecast',
    async (_e, options: { lat: number; lon: number; force?: boolean }) => {
      const lat = Number(options?.lat);
      const lon = Number(options?.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return {
          provider: 'open-meteo',
          lat,
          lon,
          fetchedAt: Date.now(),
          days: [],
          attribution: 'Weather data by Open-Meteo.com (CC BY 4.0)',
          error: 'Invalid station coordinates',
        };
      }
      return getStationForecast(lat, lon, Boolean(options?.force));
    }
  );

  handleTrustedIpc(
    'shell:open-weathermap',
    async (
      _e,
      payload?: {
        stationId?: string;
        lat?: number;
        lon?: number;
        zoom?: number;
      }
    ) => {
      try {
        const url = await resolveWeathermapUrl(payload ?? {});
        const parsed = new URL(url);
        if (
          parsed.protocol === 'https:' &&
          parsed.hostname === 'weathermap.netatmo.com'
        ) {
          await shell.openExternal(parsed.toString());
        }
      } catch {}
    }
  );

  handleTrustedIpc('shell:open-store-review', async () => {
    if (process.platform !== 'win32') {
      try {
        await shell.openExternal('https://github.com/guidooswald/winAtmo');
      } catch {}
      return;
    }
    try {
      await shell.openExternal(MICROSOFT_STORE_REVIEW_URI);
    } catch {
      try {
        await shell.openExternal(MICROSOFT_STORE_WEB_URL);
      } catch {}
    }
  });

  // Netatmo Security (Cameras & Event List) IPC
  handleTrustedIpc(
    'security:get-cached',
    (_e, homeId?: string) => {
      return client.getCachedSecurityData(homeId);
    }
  );

  handleTrustedIpc(
    'security:get-data',
    async (
      _e,
      options?: {
        homeId?: string;
        size?: number;
        offsetEventId?: string;
        force?: boolean;
        forceTopology?: boolean;
      }
    ) => {
      return client.fetchSecurityData({
        ...options,
        forceTopology: options?.forceTopology ?? Boolean(options?.force),
      });
    }
  );

  handleTrustedIpc(
    'security:refresh-event-image',
    async (
      _e,
      options: {
        homeId: string;
        eventId: string;
        cameraId?: string;
        videoId?: string;
        candidateUrls?: string[];
      }
    ) => {
      return client.refreshSecurityEventImage(options);
    }
  );

  handleTrustedIpc(
    'security:get-event-video',
    async (
      _e,
      options: {
        homeId: string;
        cameraId?: string;
        eventId?: string;
        videoId?: string;
      }
    ) => {
      return client.getSecurityEventVideo(options);
    }
  );

  handleTrustedIpc(
    'security:get-live-stream',
    async (
      _e,
      options: {
        homeId: string;
        cameraId: string;
      }
    ) => {
      return client.getCameraLiveStream(options);
    }
  );

  handleTrustedIpc(
    'security:set-home-empty',
    async (_e, options: { homeIds: string[] }) => {
      return client.setHomeEmpty(options);
    }
  );

  handleTrustedIpc(
    'security:set-floodlight',
    async (
      _e,
      options: {
        homeId: string;
        cameraId: string;
        mode: 'auto' | 'on' | 'off';
      }
    ) => {
      if (
        !options ||
        typeof options.homeId !== 'string' ||
        typeof options.cameraId !== 'string' ||
        (options.mode !== 'auto' &&
          options.mode !== 'on' &&
          options.mode !== 'off')
      ) {
        return { ok: false, error: 'Invalid floodlight request parameters.' };
      }
      return client.setCameraFloodlight({
        homeId: options.homeId,
        cameraId: options.cameraId,
        mode: options.mode,
      });
    }
  );

  handleTrustedIpc(
    'security:download-snapshot',
    async (
      _e,
      options: {
        homeId: string;
        eventId: string;
        cameraId?: string;
        videoId?: string;
        imageUrl?: string;
        candidateUrls?: string[];
        defaultFileName?: string;
      }
    ) => {
      const resolved = await client.resolveEventSnapshotBuffer(options);
      if (!resolved.ok || !resolved.buffer) {
        return {
          success: false,
          error: resolved.error || 'Snapshot could not be downloaded.',
        };
      }

      const ext = resolved.ext || 'jpg';
      const safeBase = (options.defaultFileName || `netatmo-snapshot-${options.eventId}`)
        .replace(/[<>:"/\\|?*]+/g, '-')
        .replace(/\.[a-z0-9]+$/i, '');

      const { canceled, filePath } = await dialog.showSaveDialog(
        mainWindow || undefined!,
        {
          title: 'Save Camera Snapshot',
          defaultPath: `${safeBase}.${ext}`,
          filters: [
            {
              name: 'Image Files',
              extensions: ext === 'jpg' ? ['jpg', 'jpeg', 'png'] : [ext, 'jpg', 'png'],
            },
          ],
        }
      );

      if (canceled || !filePath) {
        return { success: false, canceled: true };
      }

      try {
        await fs.promises.writeFile(filePath, resolved.buffer);
        return {
          success: true,
          filePath,
          bytesWritten: resolved.buffer.byteLength,
        };
      } catch (err: any) {
        return {
          success: false,
          error: err?.message || 'Failed to save snapshot file.',
        };
      }
    }
  );

  handleTrustedIpc(
    'security:download-video',
    async (
      _e,
      options: {
        homeId: string;
        cameraId?: string;
        eventId?: string;
        videoId?: string;
        defaultFileName?: string;
      }
    ) => {
      return client.downloadSecurityEventVideo(
        options,
        async (suggestedExt) => {
          const safeBase = (
            options.defaultFileName ||
            `netatmo-video-${options.eventId || options.videoId || 'clip'}`
          )
            .replace(/[<>:"/\\|?*]+/g, '-')
            .replace(/\.[a-z0-9]+$/i, '');

          const { canceled, filePath } = await dialog.showSaveDialog(
            mainWindow || undefined!,
            {
              title: 'Save Camera Video Clip',
              defaultPath: `${safeBase}.${suggestedExt}`,
              filters: [
                {
                  name: 'Video Files',
                  extensions: suggestedExt === 'mp4' ? ['mp4', 'ts'] : ['ts', 'mp4'],
                },
              ],
            }
          );
          if (canceled || !filePath) return null;
          return filePath;
        },
        async (filePath, data) => {
          await fs.promises.writeFile(filePath, data);
        },
        (progress) => {
          broadcastToAllWindows('security:video-download-progress', progress);
        }
      );
    }
  );

  handleTrustedIpc(
    'security:download-replay',
    async (
      _e,
      options: {
        homeId: string;
        cameraId: string;
        cameraName?: string;
        defaultFileName?: string;
      }
    ) => {
      return client.downloadCameraReplay(
        options,
        async (suggestedExt) => {
          const safeBase = (
            options.defaultFileName ||
            `${options.cameraName || 'outdoor-camera'}-24h-replay`
          )
            .replace(/[<>:"/\\|?*]+/g, '-')
            .replace(/\.[a-z0-9]+$/i, '');

          const { canceled, filePath } = await dialog.showSaveDialog(
            mainWindow || undefined!,
            {
              title: 'Save 24h Camera Replay',
              defaultPath: `${safeBase}.${suggestedExt}`,
              filters: [
                {
                  name: 'Video Files',
                  extensions: suggestedExt === 'mp4' ? ['mp4', 'ts'] : ['ts', 'mp4'],
                },
              ],
            }
          );
          if (canceled || !filePath) return null;
          return filePath;
        },
        async (filePath, data) => {
          await fs.promises.writeFile(filePath, data);
        },
        (progress) => {
          broadcastToAllWindows('security:video-download-progress', progress);
        }
      );
    }
  );

  // Rain Radar Weather Map IPC
  handleTrustedIpc(
    'radar:get-metadata',
    async (
      _e,
      options?: { provider?: 'dwd' | 'rainviewer'; force?: boolean }
    ) => {
      return getRadarMetadata(
        options?.provider || 'rainviewer',
        Boolean(options?.force)
      );
    }
  );
  handleTrustedIpc('radar:check-cached-urls', (_e, urls: string[]) => {
    return checkCachedRadarUrls(Array.isArray(urls) ? urls : []);
  });

  // Debug Console Window & Telemetry IPC
  onTrustedIpc('debug:open-window', () => {
    createOrShowDebugWindow();
  });

  handleTrustedIpc('debug:get-snapshot', () => {
    return debugLogger.getSnapshot();
  });

  handleTrustedIpc('debug:clear', () => {
    debugLogger.clear();
    return debugLogger.getSnapshot();
  });

  // SQLite Database Viewer IPC
  onTrustedIpc('db:open-viewer', () => {
    createOrShowDbViewerWindow();
  });

  handleTrustedIpc('db:list-tables', () => {
    return db.getDatabaseBrowserOverview();
  });

  handleTrustedIpc('db:query-table', (_e, options: DbTableQueryOptions) => {
    return db.queryTableRows(options);
  });

  handleTrustedIpc('notifications:test-air-quality', () => {
    const res = showWindowsNotification(
      buildTestNotificationPayload(
        store.getSettings(),
        store.getCachedStations()
      )
    );
    return { success: res.sent, error: res.error };
  });

  // Theme Editor & Custom Themes IPC
  onTrustedIpc('themes:open-editor', (_e, themeId?: string) => {
    createOrShowThemeEditorWindow(
      typeof themeId === 'string' ? themeId : undefined
    );
  });

  handleTrustedIpc('themes:list', () => {
    return db.getCustomThemes();
  });

  handleTrustedIpc('themes:save', (_e, rawTheme: unknown) => {
    const clean = sanitizeCustomThemeRecord(rawTheme, false);
    if (!clean) {
      return { ok: false, themes: db.getCustomThemes(), error: 'Invalid theme definition.' };
    }
    const themes = db.upsertCustomTheme(clean);
    const saved = themes.find((t) => t.id === clean.id) || clean;
    broadcastToAllWindows('themes:updated', themes);
    const curTheme = store.getSettings().theme;
    if (curTheme === saved.id) {
      applyNativeWindowTheme(saved.id);
    }
    return { ok: true, theme: saved, themes };
  });

  handleTrustedIpc('themes:delete', (_e, themeId: unknown) => {
    if (typeof themeId !== 'string' || !/^custom-[a-z0-9_-]{3,64}$/.test(themeId.trim())) {
      return { ok: false, themes: db.getCustomThemes(), error: 'Invalid custom theme ID.' };
    }
    const tid = themeId.trim();
    const themes = db.deleteCustomTheme(tid);
    broadcastToAllWindows('themes:updated', themes);

    if (store.getSettings().theme === tid) {
      store.updateSettings({ theme: 'fluent-dark' as ThemeId });
      applyNativeWindowTheme('fluent-dark');
      const updatedPublic = store.getPublicSettings();
      broadcastToAllWindows('settings:updated', updatedPublic);
      createOrUpdateWidgetWindow(true);
    }
    return { ok: true, themes };
  });

  handleTrustedIpc('themes:export', async (e, rawTheme: unknown) => {
    const clean = sanitizeCustomThemeRecord(rawTheme, false);
    if (!clean) {
      return { success: false, error: 'Invalid theme definition.' };
    }
    const safeName = clean.name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'winatmo-theme';
    const parentWin =
      BrowserWindow.fromWebContents(e.sender) || themeEditorWindow || mainWindow || undefined;
    const { canceled, filePath } = await dialog.showSaveDialog(parentWin as any, {
      title: 'Export winAtmo Theme',
      defaultPath: `${safeName}.winatmo-theme.json`,
      filters: [{ name: 'winAtmo Theme JSON', extensions: ['json'] }],
    });
    if (canceled || !filePath) {
      return { success: false, canceled: true };
    }
    try {
      const payload = {
        format: 'winatmo-theme',
        schemaVersion: 1,
        theme: clean,
      };
      await fs.promises.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
      return { success: true, filePath };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to export theme file.' };
    }
  });

  handleTrustedIpc('themes:import', async (e) => {
    const parentWin =
      BrowserWindow.fromWebContents(e.sender) || themeEditorWindow || mainWindow || undefined;
    const { canceled, filePaths } = await dialog.showOpenDialog(parentWin as any, {
      title: 'Import winAtmo Theme',
      properties: ['openFile'],
      filters: [{ name: 'winAtmo Theme JSON', extensions: ['json'] }],
    });
    if (canceled || !filePaths || filePaths.length === 0) {
      return { success: false, canceled: true };
    }
    const filePath = filePaths[0];
    try {
      const stat = await fs.promises.stat(filePath);
      if (stat.size > 256 * 1024) {
        return { success: false, error: 'Theme file exceeds 256 KB limit.' };
      }
      const rawText = await fs.promises.readFile(filePath, 'utf8');
      const parsed = JSON.parse(rawText);
      const rawThemeObj =
        parsed && typeof parsed === 'object' && parsed.format === 'winatmo-theme' && parsed.theme
          ? parsed.theme
          : parsed;
      const existingCheck = sanitizeCustomThemeRecord(rawThemeObj, false);
      if (!existingCheck) {
        return { success: false, error: 'Invalid or unsupported winAtmo theme JSON format.' };
      }
      const alreadyExists = Boolean(db.getCustomThemeById(existingCheck.id));
      const clean = alreadyExists
        ? sanitizeCustomThemeRecord(rawThemeObj, true)!
        : existingCheck;
      const themes = db.upsertCustomTheme(clean);
      const imported = themes.find((t) => t.id === clean.id) || clean;
      broadcastToAllWindows('themes:updated', themes);
      return { success: true, theme: imported, themes };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to import theme file.' };
    }
  });
}

app.whenReady().then(async () => {
  // Deny unneeded Chromium permission prompts & checks across default + Netatmo web auth partitions
  for (const ses of [
    session.defaultSession,
    session.fromPartition(NETATMO_PARTITION),
  ]) {
    ses.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
    ses.setPermissionCheckHandler(() => false);
  }

  // Enforce strict Content-Security-Policy on all main application HTML frames
  const cspIsDev = getRendererEntryUrl().isDev;
  const appCspPolicy = [
    "default-src 'self'",
    cspIsDev
      ? "script-src 'self' 'unsafe-inline'"
      : "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: http://127.0.0.1:* https://*.netatmo.com https://*.netatmo.net https://*.blob.core.windows.net https://tile.opentopomap.org https://*.tile.opentopomap.org https://tile.openstreetmap.org https://*.tile.openstreetmap.org https://server.arcgisonline.com https://services.arcgisonline.com https://maps.dwd.de https://*.rainviewer.com",
    "media-src 'self' blob: http://127.0.0.1:*",
    cspIsDev
      ? "connect-src 'self' blob: http://127.0.0.1:* http://localhost:* ws://localhost:* ws://127.0.0.1:*"
      : "connect-src 'self' blob: http://127.0.0.1:*",
    "font-src 'self' data:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'none'",
  ].join('; ');

  session.defaultSession.webRequest.onHeadersReceived(
    { urls: ['file://*/*', 'http://localhost:*/*', 'http://127.0.0.1:*/*'] },
    (details, callback) => {
      if (
        details.resourceType !== 'mainFrame' &&
        details.resourceType !== 'subFrame'
      ) {
        callback({ responseHeaders: details.responseHeaders });
        return;
      }
      callback({
        responseHeaders: {
          ...(details.responseHeaders || {}),
          'Content-Security-Policy': [appCspPolicy],
        },
      });
    }
  );

  debugLogger.attachConsoleCapture();
  debugLogger.subscribe((event) => {
    broadcastToAllWindows('debug:stream', event);
  });

  store = new AppStore();
  await store.init();
  if (process.platform === 'linux') {
    const encryptionAvailable =
      typeof safeStorage.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable();
    const backend =
      typeof safeStorage.getSelectedStorageBackend === 'function'
        ? safeStorage.getSelectedStorageBackend()
        : 'unknown';
    if (encryptionAvailable) {
      debugLogger.log(
        'info',
        'Security',
        `Linux safeStorage keyring active (backend: ${backend}).`
      );
    } else {
      debugLogger.log(
        'warn',
        'Security',
        `Linux OS keyring unavailable (backend: ${backend}). Install/unlock gnome-keyring (libsecret) or kwallet to persist encrypted credentials.`
      );
    }
  }
  db = new TimeSeriesDatabase();
  debugLogger.attachApiCallPersistence({
    recordApiCall: (record) => db.recordApiCall(record),
    getRecentNetatmoApiCallTimestamps: (sinceMs) =>
      db.getRecentNetatmoApiCallTimestamps(sinceMs),
    pruneOldApiCalls: (olderThanMs) => db.pruneApiCallLog(olderThanMs),
  });
  client = new NetatmoClient(store, db);
  webAuth = new WebAuthManager(store, client);

  client.setSilentRefreshHandler(() => webAuth.silentWebRefresh());
  client.setAccountUpdatedHandler((account: AccountInfo) => {
    broadcastToAllWindows('account:updated', account);
    updateTrayTooltipAndMenu();
  });
  client.setProgressHandler((progress: SyncProgress) => {
    broadcastToAllWindows('sync:progress', progress);
  });
  client.setQueryStatusHandler((status: MeasureQueryStatus) => {
    broadcastToAllWindows('measure:query-status', status);
  });

  registerIpcHandlers();
  await ensureWindowsNotificationIdentity(DESKTOP_APP_USER_MODEL_ID);
  await initTaskbarIconRenderer();

  if (
    process.platform === 'win32' &&
    typeof Notification.handleActivation === 'function'
  ) {
    Notification.handleActivation((details) => {
      const argsStr =
        typeof details?.arguments === 'string' ? details.arguments : '';
      let matchedTarget: NotificationClickTarget | null = null;
      if (argsStr) {
        for (const [id, entry] of activeNotifications.entries()) {
          if (argsStr === id || argsStr.includes(id)) {
            matchedTarget = entry.target;
            break;
          }
        }
      }

      if (matchedTarget) {
        if (pendingFallbackActivationTimer) {
          clearTimeout(pendingFallbackActivationTimer);
          pendingFallbackActivationTimer = null;
        }
        activateNotificationTarget(
          matchedTarget,
          `handleActivation:${details?.type || 'unknown'}:matched`,
          true
        );
        return;
      }

      if (pendingFallbackActivationTimer) {
        clearTimeout(pendingFallbackActivationTimer);
      }
      const fallbackSource = `handleActivation:${details?.type || 'unknown'}:fallback`;
      pendingFallbackActivationTimer = setTimeout(() => {
        pendingFallbackActivationTimer = null;
        activateNotificationTarget(
          lastNotificationTarget,
          fallbackSource,
          false
        );
      }, 120);
    });
  }

  // Create System Tray
  tray = new Tray(createTrayNativeImage());
  tray.setTitle('winAtmo');
  tray.setToolTip('winAtmo');
  tray.on('click', () => {
    showMainWindow();
  });
  updateTrayTooltipAndMenu();

  const isAutostart = process.argv.includes('--autostart');

  // Launch Main Window & Taskbar Widget (if autostarted by Windows, start hidden in tray/widget)
  createMainWindow(!isAutostart);
  createOrUpdateWidgetWindow();
  const startupSyncDecision = evaluateStartupSync();
  setupRefreshSchedule(
    startupSyncDecision.skip ? startupSyncDecision.remainingMs : undefined
  );
  setupTokenAutoUpdate();

  if (
    !app.isPackaged &&
    process.env.WINATMO_CAPTURE_STORE_SCREENSHOTS === '1'
  ) {
    setTimeout(async () => {
      try {
        console.log('[Store Screenshots] Enabling demo mode for screenshots...');
        await client.enableDemoMode();
        if (mainWindow) {
          mainWindow.setContentSize(1920, 1080);
          mainWindow.center();
          mainWindow.show();
        }
        const outDir = path.join(process.cwd(), 'dist/store-assets/screenshots');
        fs.mkdirSync(outDir, { recursive: true });

        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
        await sleep(3000);

        // 1. Dashboard
        console.log('[Store Screenshots] Capturing 01-dashboard.png (1920x1080)...');
        let rawImage = await mainWindow!.webContents.capturePage();
        let exactImage = rawImage.resize({ width: 1920, height: 1080, quality: 'best' });
        fs.writeFileSync(path.join(outDir, '01-dashboard.png'), exactImage.toPNG());

        // 2. Diagnostics
        console.log('[Store Screenshots] Switching to Diagnostics and capturing 02-diagnostics.png...');
        await mainWindow!.webContents.executeJavaScript(`
          const pills = document.querySelectorAll('.pill-btn');
          if (pills && pills[3]) pills[3].click();
        `);
        await sleep(1500);
        rawImage = await mainWindow!.webContents.capturePage();
        exactImage = rawImage.resize({ width: 1920, height: 1080, quality: 'best' });
        fs.writeFileSync(path.join(outDir, '02-diagnostics.png'), exactImage.toPNG());

        // 3. Charts
        console.log('[Store Screenshots] Switching to Charts and capturing 03-charts.png...');
        await mainWindow!.webContents.executeJavaScript(`
          const tabs = document.querySelectorAll('.nav-tab-btn');
          if (tabs && tabs[1]) tabs[1].click();
        `);
        await sleep(3000);
        rawImage = await mainWindow!.webContents.capturePage();
        exactImage = rawImage.resize({ width: 1920, height: 1080, quality: 'best' });
        fs.writeFileSync(path.join(outDir, '03-charts.png'), exactImage.toPNG());

        // 4. Settings
        console.log('[Store Screenshots] Switching to Settings and capturing 04-settings.png...');
        await mainWindow!.webContents.executeJavaScript(`
          (() => {
            const tabs = document.querySelectorAll('.nav-tab-btn');
            if (tabs && tabs[2]) {
              tabs[2].click();
              return true;
            }
            return false;
          })()
        `);
        await sleep(2000);
        rawImage = await mainWindow!.webContents.capturePage();
        exactImage = rawImage.resize({ width: 1920, height: 1080, quality: 'best' });
        fs.writeFileSync(path.join(outDir, '04-settings.png'), exactImage.toPNG());

        console.log('[Store Screenshots] All 1920x1080 store screenshots captured successfully!');
        isQuitting = true;
        app.quit();
      } catch (err) {
        console.error('[Store Screenshots] Error capturing screenshots:', err);
        isQuitting = true;
        app.quit();
      }
    }, 1500);
    return;
  }

  // Ensure OS startup registration reflects current user setting
  if (store.getSettings().launchOnStartup) {
    applyStartupRegistration(true);
  }

  // Kick off an immediate startup sync once the renderer has loaded (with a fallback timer for hidden/autostart launches)
  if (store.getSession().loggedIn) {
    if (startupSyncDecision.skip) {
      debugLogger.log(
        'info',
        'Sync',
        `Skipping startup sync: ${startupSyncDecision.reason}.`
      );
      evaluateAndNotifyAirQuality(store.getCachedStations());
    } else {
      let startupSyncTriggered = false;
      let fallbackTimer: NodeJS.Timeout | null = null;

      const triggerStartupSync = () => {
        if (startupSyncTriggered) return;
        startupSyncTriggered = true;
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        void runFullSync('startup');
      };

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.once('did-finish-load', () => {
          setTimeout(triggerStartupSync, 250);
        });
      }
      fallbackTimer = setTimeout(triggerStartupSync, 2000);
    }
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  if (pendingFallbackActivationTimer) {
    clearTimeout(pendingFallbackActivationTimer);
    pendingFallbackActivationTimer = null;
  }
  if (refreshDelayTimer) {
    clearTimeout(refreshDelayTimer);
    refreshDelayTimer = null;
  }
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  if (secondaryTray && !secondaryTray.isDestroyed()) {
    secondaryTray.destroy();
  }
  secondaryTray = null;
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
  }
  tray = null;
  securityMediaProxy.stop();
  stopRadarCacheServer();
  saveMainWindowBounds();
  saveWidgetSize();
  store?.flushSync();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && isQuitting) {
    app.quit();
  }
});
