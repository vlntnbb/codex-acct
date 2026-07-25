import { app, dialog, Menu, nativeImage, Notification, shell, Tray } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { preserveActiveAccount, switchTo } from './accounts.js';
import { isCodexDesktopRunning } from './codex.js';
import { accountsDir, indexFilePath } from './config.js';
import { repairCodexConfig } from './codexConfig.js';
import {
  distinctDisplayWindows,
  fetchAllAccountLimitStatuses,
  isAuthenticationError,
} from './limits.js';
import { buildAddAccountScript, createTerminalCommandFile } from './terminal.js';
import { humanizeExp } from './ui.js';

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const BLINK_INTERVAL_MS = 5 * 60 * 1000;
const BLINK_STEP_MS = 350;
const USAGE_SETTINGS_URL = 'https://chatgpt.com/codex/settings/usage';
const PROJECT_ROOT = app.isPackaged ? path.join(process.resourcesPath, 'app') : fileURLToPath(new URL('..', import.meta.url));
const CLI_BIN = path.join(PROJECT_ROOT, 'bin/codex-acct.js');
const ICON_COLORS = {
  green: '#46e6a4',
  yellow: '#f6c343',
  red: '#ef4444',
  neutral: '#8b949e',
};

let tray = null;
let statuses = [];
let refreshing = false;
let refreshPromise = null;
let switchingAlias = null;
let savingLogin = false;
let lastError = null;
let refreshTimer = null;
let accountWatcher = null;
let blinkInterval = null;
let blinkTimer = null;
let blinking = false;
let currentIconColor = ICON_COLORS.neutral;
let currentShouldBlink = false;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data = Buffer.alloc(0)) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const scanlines = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const sourceStart = y * width * 4;
    const targetStart = y * (width * 4 + 1);
    scanlines[targetStart] = 0;
    rgba.copy(scanlines, targetStart + 1, sourceStart, sourceStart + width * 4);
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(scanlines)),
    pngChunk('IEND'),
  ]);
}

function hexToRgb(hex) {
  const normalized = hex.replace('#', '');
  return {
    r: Number.parseInt(normalized.slice(0, 2), 16),
    g: Number.parseInt(normalized.slice(2, 4), 16),
    b: Number.parseInt(normalized.slice(4, 6), 16),
  };
}

function roundedRectContains(px, py, x, y, width, height, radius) {
  const left = x + radius;
  const right = x + width - radius;
  const top = y + radius;
  const bottom = y + height - radius;
  if (px >= left && px <= right && py >= y && py <= y + height) return true;
  if (py >= top && py <= bottom && px >= x && px <= x + width) return true;

  const cx = px < left ? left : right;
  const cy = py < top ? top : bottom;
  return (px - cx) ** 2 + (py - cy) ** 2 <= radius ** 2;
}

function drawRoundedRect(rgba, imageWidth, scale, rect, color, opacity) {
  const x = rect.x * scale;
  const y = rect.y * scale;
  const width = rect.width * scale;
  const height = rect.height * scale;
  const radius = rect.radius * scale;
  const alpha = Math.round(255 * opacity);
  for (let py = Math.floor(y); py < Math.ceil(y + height); py += 1) {
    for (let px = Math.floor(x); px < Math.ceil(x + width); px += 1) {
      if (!roundedRectContains(px + 0.5, py + 0.5, x, y, width, height, radius)) continue;
      const offset = (py * imageWidth + px) * 4;
      rgba[offset] = color.r;
      rgba[offset + 1] = color.g;
      rgba[offset + 2] = color.b;
      rgba[offset + 3] = alpha;
    }
  }
}

function trayIcon(color = ICON_COLORS.neutral, opacity = 1) {
  const scale = 2;
  const width = 22 * scale;
  const height = 22 * scale;
  const rgba = Buffer.alloc(width * height * 4);
  const rgb = hexToRgb(color);
  const rects = [
    { x: 4, y: 10, width: 4.8, height: 8, radius: 1.4 },
    { x: 10, y: 7, width: 4.8, height: 11, radius: 1.4 },
    { x: 16, y: 4, width: 4.8, height: 14, radius: 1.4 },
  ];
  for (const rect of rects) drawRoundedRect(rgba, width, scale, rect, rgb, opacity);

  const image = nativeImage.createFromBuffer(encodePng(width, height, rgba), { scaleFactor: scale });
  image.setTemplateImage(false);
  return image;
}

function percent(window) {
  if (!window || typeof window.remainingPercent !== 'number') return null;
  return Math.round(window.remainingPercent);
}

function bar(window) {
  const value = percent(window);
  if (value === null) return '[----------] --';
  const filled = Math.max(0, Math.min(10, Math.round(value / 10)));
  return `[${'#'.repeat(filled)}${'-'.repeat(10 - filled)}] ${value}% left`;
}

function durationLabel(window) {
  const mins = window?.windowDurationMins;
  if (!mins) return 'window';
  if (mins % (7 * 24 * 60) === 0) return `${mins / (7 * 24 * 60)}w`;
  if (mins % (24 * 60) === 0) return `${mins / (24 * 60)}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function resetLabel(window) {
  return window?.resetsAt ? `resets ${humanizeExp(window.resetsAt, Date.now(), { maxUnits: 2 })}` : 'reset unknown';
}

function infoItem(label) {
  return { label, enabled: true };
}

async function openAccountLogin(alias = null) {
  try {
    const script = buildAddAccountScript({
      execPath: process.execPath,
      cliBin: CLI_BIN,
      projectRoot: PROJECT_ROOT,
      alias,
    });
    const commandFile = createTerminalCommandFile(script, { tempRoot: app.getPath('temp') });
    const error = await shell.openPath(commandFile);
    if (error) throw new Error(error);
  } catch (err) {
    dialog.showErrorBox(
      'codex-acct',
      `Could not open the ${alias ? `re-login flow for “${alias}”` : 'account login flow'}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

async function saveCurrentLogin() {
  if (savingLogin) return;
  savingLogin = true;
  rebuildMenu();
  try {
    if (refreshPromise) await refreshPromise;
    const result = preserveActiveAccount();
    if (!result) {
      dialog.showErrorBox('codex-acct', 'No active Codex login found. Run `codex login` or use "Add another account...".');
      return;
    }
    await dialog.showMessageBox({
      type: 'info',
      buttons: ['OK'],
      defaultId: 0,
      title: 'codex-acct',
      message: result.created
        ? `Saved current login as “${result.alias}”.`
        : `Updated saved login “${result.alias}”.`,
    });
    await refreshStatuses({ notify: false });
  } catch (err) {
    dialog.showErrorBox('codex-acct', err instanceof Error ? err.message : String(err));
  } finally {
    savingLogin = false;
    rebuildMenu();
  }
}

function statusSummary(status) {
  if (status.error) return isAuthenticationError(status.error) ? 'login expired' : 'error';
  const parts = distinctDisplayWindows(status.windows)
    .map(({ window }) => {
      const value = percent(window);
      return value === null ? null : `${durationLabel(window)} ${value}%`;
    })
    .filter(Boolean);
  return parts.join(' ') || 'limits n/a';
}

function activeStatus() {
  return statuses.find((status) => status.isActive) || null;
}

function iconColorForStatus(status) {
  const weekly = percent(status?.windows.weekly);
  if (weekly === null) return ICON_COLORS.neutral;
  if (weekly >= 50) return ICON_COLORS.green;
  if (weekly >= 25) return ICON_COLORS.yellow;
  return ICON_COLORS.red;
}

function shouldBlinkStatus(status) {
  const weekly = percent(status?.windows.weekly);
  return weekly !== null && weekly < 10;
}

function blinkIconOnce() {
  if (!tray || !currentShouldBlink || blinking) return;
  blinking = true;
  let step = 0;
  const tick = () => {
    if (!tray || !currentShouldBlink) {
      blinking = false;
      return;
    }
    const visible = step % 2 === 0;
    tray.setImage(trayIcon(currentIconColor, visible ? 1 : 0.16));
    step += 1;
    if (step < 8) {
      blinkTimer = setTimeout(tick, BLINK_STEP_MS);
      blinkTimer.unref?.();
      return;
    }
    blinking = false;
    tray.setImage(trayIcon(currentIconColor));
  };
  tick();
}

function configureBlinking(shouldBlink) {
  currentShouldBlink = shouldBlink;
  if (!shouldBlink) {
    clearInterval(blinkInterval);
    clearTimeout(blinkTimer);
    blinkInterval = null;
    blinkTimer = null;
    blinking = false;
    return;
  }
  if (!blinkInterval) {
    blinkInterval = setInterval(blinkIconOnce, BLINK_INTERVAL_MS);
    blinkInterval.unref?.();
  }
}

function updateTrayAppearance() {
  if (!tray) return;
  const active = activeStatus();
  currentIconColor = iconColorForStatus(active);
  tray.setTitle('');
  if (!blinking) tray.setImage(trayIcon(currentIconColor));
  configureBlinking(shouldBlinkStatus(active));
}

function windowItems(status) {
  if (status.error) {
    return [infoItem(`Error: ${status.error}`)];
  }

  const windows = distinctDisplayWindows(status.windows);
  const items = windows.map(({ kind, window }) => {
    let label = `${kind === 'primary' ? 'Primary' : 'Secondary'} ${durationLabel(window)}`;
    if (kind === 'fiveHour') label = '5h';
    if (kind === 'weekly') label = 'Weekly';
    return infoItem(`${label}: ${bar(window)}`);
  });
  if (items.length === 0) items.push(infoItem('Usage windows unavailable'));

  for (const { window } of windows) {
    const line = `${durationLabel(window)} ${resetLabel(window)}`;
    items.push(infoItem(line));
  }

  if (Number(status.resetCredits) > 0) {
    items.push(infoItem(`Rate-limit resets: ${status.resetCredits} available`));
  }

  return items;
}

function accountMenu(status) {
  const disabled = Boolean(switchingAlias) || status.isActive;
  const reloginItems = isAuthenticationError(status.error)
    ? [
        {
          label: 'Re-login this account...',
          enabled: !switchingAlias,
          click: () => openAccountLogin(status.alias),
        },
        { type: 'separator' },
      ]
    : [];
  return {
    label: `${status.isActive ? '[active] ' : ''}${status.alias}  ${statusSummary(status)}`,
    submenu: [
      infoItem(status.email || 'No email'),
      infoItem(`Plan: ${status.plan || 'unknown'}`),
      { type: 'separator' },
      ...windowItems(status),
      { type: 'separator' },
      ...reloginItems,
      {
        label: switchingAlias === status.alias ? 'Switching...' : 'Switch to this account',
        enabled: !disabled,
        click: () => switchAccount(status.alias),
      },
    ],
  };
}

function rebuildMenu() {
  updateTrayAppearance();
  const template = [
    infoItem(refreshing ? 'Refreshing limits...' : 'codex-acct'),
  ];

  if (lastError) {
    template.push(infoItem(`Last error: ${lastError}`));
  }

  if (statuses.length === 0) {
    template.push(infoItem('No saved accounts'));
  } else {
    template.push({ type: 'separator' }, ...statuses.map(accountMenu));
  }

  template.push(
    { type: 'separator' },
    {
      label: savingLogin ? 'Saving current Codex login...' : 'Save current Codex login',
      enabled: !switchingAlias && !savingLogin,
      click: () => saveCurrentLogin(),
    },
    {
      label: 'Add another account...',
      enabled: !switchingAlias,
      click: () => openAccountLogin(),
    },
    { type: 'separator' },
    {
      label: 'Refresh now',
      enabled: !refreshing && !switchingAlias,
      click: () => refreshStatuses({ notify: true }),
    },
    {
      label: 'Open usage settings',
      click: () => shell.openExternal(USAGE_SETTINGS_URL),
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  );

  tray.setContextMenu(Menu.buildFromTemplate(template));
}

async function refreshStatuses({ notify = false } = {}) {
  if (refreshPromise) return refreshPromise;
  const run = (async () => {
    refreshing = true;
    rebuildMenu();
    try {
      statuses = await fetchAllAccountLimitStatuses({ refreshTokens: true });
      lastError = null;
      if (notify) {
        new Notification({ title: 'codex-acct', body: 'Limits refreshed' }).show();
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      refreshing = false;
      rebuildMenu();
    }
  })();
  refreshPromise = run;
  try {
    await run;
  } finally {
    if (refreshPromise === run) refreshPromise = null;
  }
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => refreshStatuses(), 400);
}

function watchAccountsIndex() {
  try {
    accountWatcher?.close();
  } catch {}

  try {
    fs.mkdirSync(accountsDir(), { recursive: true, mode: 0o700 });
    accountWatcher = fs.watch(accountsDir(), (eventType, filename) => {
      if (!filename || filename === 'index.json' || filename.endsWith('.auth.json')) {
        scheduleRefresh();
      }
    });
  } catch {
    try {
      accountWatcher = fs.watchFile(indexFilePath(), { interval: 1000 }, scheduleRefresh);
    } catch {}
  }
}

async function switchAccount(alias) {
  switchingAlias = alias;
  rebuildMenu();
  try {
    repairCodexConfig();
    const result = switchTo(alias, { killCodex: true, restartCodexDesktop: true });
    const killed = (result.terminated || []).reduce((sum, item) => sum + (Number(item.killed) || 0), 0);
    const desktopNote = result.desktopOpen?.opened
      ? '; ChatGPT desktop app restarted'
      : isCodexDesktopRunning()
        ? '; restart ChatGPT desktop app to pick it up'
        : '';
    new Notification({
      title: 'codex-acct',
      body: `Switched to ${alias}${killed ? ` after terminating ${killed} Codex CLI process(es)` : ''}${desktopNote}`,
    }).show();
    await refreshStatuses();
  } catch (err) {
    dialog.showErrorBox('codex-acct', err instanceof Error ? err.message : String(err));
  } finally {
    switchingAlias = null;
    rebuildMenu();
  }
}

app.setName('codex-acct');
app.whenReady().then(async () => {
  app.dock?.hide();
  repairCodexConfig();
  tray = new Tray(trayIcon());
  tray.setToolTip('codex-acct');
  watchAccountsIndex();
  rebuildMenu();
  await refreshStatuses();
  setInterval(() => refreshStatuses(), REFRESH_INTERVAL_MS).unref?.();
});

app.on('window-all-closed', (event) => {
  event.preventDefault();
});

app.on('before-quit', () => {
  clearInterval(blinkInterval);
  clearTimeout(blinkTimer);
  try {
    accountWatcher?.close();
  } catch {}
});
