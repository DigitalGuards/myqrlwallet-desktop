/**
 * The desktop unlock window: an app-owned BrowserWindow shown whenever the signer
 * is locked (startup with an existing wallet, signer auto-lock, or an explicit
 * renderer lock). It is NATIVE to the desktop app, not part of the web renderer:
 * the password is collected here and forwarded to the isolated signer over a
 * dedicated IPC surface that ONLY this window may drive.
 *
 * While locked the main wallet window is HIDDEN, so the unlock window is the only
 * thing on screen (a single-window lock screen). The lock cannot be bypassed:
 * dismissing the unlock window while still locked quits the app rather than
 * revealing the wallet behind it.
 */
import { getLanguage, onLanguageChanged, t } from './language';
import { getThemeState, onThemeChanged, themeArgument, themeBackground } from './theme';
import path from 'node:path';
import { APP_URLS, isAppDocument } from '../shared/appUrls';
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { logConsole } from './log';
import {
  getBiometricUnlockEnabled,
  getEffectiveAutolockMs,
  isBiometricUnlockExplicitlyEnabled,
} from './settingsFile';
import {
  getActiveAddress,
  listSeeds,
  readActiveSeed,
  readSeedByAddress,
  setActiveAddress,
} from './seedFile';
import { windowIcon } from './appIcon';
import { hardenedWebPreferences } from './security';
import { EVENTS } from '../shared/constants';
import { isRecord } from '../shared/guards';
import type { EncryptedSeed } from '../shared/protocol';
import type { SignerBridge } from './signerBridge';
import type { KeyVault } from '../keyvault';

export interface UnlockDeps {
  getMainWindow: () => BrowserWindow | null;
  /** Optional factory to recreate the main wallet window if it was closed while locked. */
  ensureMainWindow?: () => BrowserWindow;
  signer: SignerBridge;
  keyVault: KeyVault;
}

let unlockWin: BrowserWindow | null = null;
// Set true the instant a successful unlock asks the window to close, so the
// 'close' handler does not treat that as a user dismissal (which quits).
let unlocked = false;
let ipcRegistered = false;
let onUnlockedCallback: (() => void) | null = null;
let onUnlockShownCallback: (() => void) | null = null;

/**
 * True while the lock screen owns the display (an unlock window is up and the
 * unlock has not completed). Consumers must not reveal or focus the hidden
 * main wallet window while this holds: the single-window lock screen is a
 * documented invariant of this module.
 */
export function isUnlockWindowShown(): boolean {
  return unlockWin !== null && !unlockWin.isDestroyed() && !unlocked;
}

/** Bring the unlock window to the front (protocol launches while locked). */
export function focusUnlockWindow(): void {
  if (unlockWin && !unlockWin.isDestroyed()) {
    if (unlockWin.isMinimized()) unlockWin.restore();
    unlockWin.focus();
  }
}

/**
 * Register a hook that fires after EVERY successful unlock (both the native
 * window flow and a renderer-driven unlock routed through
 * notifyUnlockedExternally), once the main window is visible again. Used by
 * the dApp URI ingress to flush a connection URI that arrived while locked.
 */
export function setOnUnlocked(cb: () => void): void {
  onUnlockedCallback = cb;
}

/**
 * Register a hook that fires whenever the lock screen takes over the display
 * (every showUnlockWindow call). Used by index.ts to tear down the native
 * settings panel: while locked, the unlock window must be the ONLY surface on
 * screen, and settings actions (autolock, wallet removal) must not be
 * reachable.
 */
export function setOnUnlockShown(cb: () => void): void {
  onUnlockShownCallback = cb;
}

function notifyMain(deps: UnlockDeps, locked: boolean): void {
  const win = deps.getMainWindow();
  if (win && !win.isDestroyed()) win.webContents.send(EVENTS.LOCK_STATE_CHANGED, locked);
}

function finishUnlock(deps: UnlockDeps): void {
  // Ensure a live main wallet window exists BEFORE closing the unlock window,
  // so macOS close-while-locked flows recreate it and window-all-closed never
  // fires in the gap.
  let main = deps.getMainWindow();
  if (!main || main.isDestroyed()) {
    main = deps.ensureMainWindow?.() ?? null;
  }
  notifyMain(deps, false);
  unlocked = true;
  if (main && !main.isDestroyed()) main.show();
  if (unlockWin && !unlockWin.isDestroyed()) unlockWin.close();
  onUnlockedCallback?.();
}

/**
 * A renderer-driven unlock succeeded while this native window may be up: tear
 * it down through the same finishUnlock path so the two unlock flows cannot
 * desync (an unlock window lingering over an already-unlocked wallet, whose
 * dismissal would quit the app).
 */
export function notifyUnlockedExternally(deps: UnlockDeps): void {
  if (unlockWin && !unlockWin.isDestroyed() && !unlocked) {
    finishUnlock(deps);
  }
}

/** Resolve which wallet an unlock attempt targets: an explicit address from
 * the picker, else the active wallet. */
async function resolveTarget(address: unknown): Promise<EncryptedSeed | null> {
  if (typeof address === 'string' && address.length > 0) {
    return readSeedByAddress(address);
  }
  return readActiveSeed();
}

/**
 * Register the unlock-window IPC once. Every handler accepts ONLY events whose
 * sender is the live unlock window, so no other web contents can drive unlock.
 */
export function registerUnlockIpc(deps: UnlockDeps): void {
  if (ipcRegistered) return;
  ipcRegistered = true;

  const fromUnlockWindow = (event: IpcMainInvokeEvent): boolean =>
    unlockWin !== null &&
    !unlockWin.isDestroyed() &&
    event.sender === unlockWin.webContents &&
    event.senderFrame === unlockWin.webContents.mainFrame &&
    isAppDocument(event.senderFrame.url, APP_URLS.unlock);

  onLanguageChanged((language) => {
    if (unlockWin && !unlockWin.isDestroyed()) {
      unlockWin.setTitle(t('unlock.title'));
      unlockWin.webContents.send(EVENTS.LANGUAGE_CHANGED, language);
    }
  });
  ipcMain.handle('unlock:getLanguage', (event) => {
    if (!fromUnlockWindow(event)) throw new Error('unauthorized');
    return getLanguage();
  });
  // Colours only: the preload maps the resolved theme to one of two bundled
  // colour sets. Nothing else of this window depends on it.
  onThemeChanged((state) => {
    if (unlockWin && !unlockWin.isDestroyed()) {
      unlockWin.setBackgroundColor(themeBackground(state.resolved));
      unlockWin.webContents.send(EVENTS.THEME_CHANGED, state);
    }
  });
  ipcMain.handle('unlock:getTheme', (event) => {
    if (!fromUnlockWindow(event)) throw new Error('unauthorized');
    return getThemeState();
  });

  ipcMain.handle('unlock:getInfo', async (event) => {
    if (!fromUnlockWindow(event)) throw new Error('unauthorized');
    const [seeds, active, biometricEnabled] = await Promise.all([
      listSeeds(),
      getActiveAddress(),
      getBiometricUnlockEnabled(),
    ]);
    // Resolve keychain backing for all wallets concurrently (keyVault.has
    // shells out to the OS helper on macOS). A stored KEK counts only while
    // the biometric settings preference is on, so the Touch ID button never
    // shows for a user who disabled it.
    const wallets = await Promise.all(
      seeds.map(async (s) => ({
        address: s.address,
        keychainBacked: biometricEnabled && (await deps.keyVault.has(s.address)),
      })),
    );
    return { wallets, active };
  });

  ipcMain.handle('unlock:submit', async (event, arg: unknown) => {
    if (!fromUnlockWindow(event)) throw new Error('unauthorized');
    const body: Record<string, unknown> = isRecord(arg) ? arg : {};
    const { password, address } = body;
    if (typeof password !== 'string' || password.length === 0 || password.length > 1024) {
      return { ok: false, errorKey: 'unlock.enterPassword' };
    }
    const encrypted = await resolveTarget(address);
    if (!encrypted) return { ok: false, errorKey: 'unlock.noWallet' };
    try {
      // Re-provision the OS-vault KEK when the user EXPLICITLY enabled
      // biometric quick unlock in settings and none is stored (mirrors the
      // renderer UNLOCK path; the toggle-off sweep deletes stored KEKs and
      // import-time provisioning alone could never restore them).
      const wantKek =
        (await isBiometricUnlockExplicitlyEnabled()) &&
        (await deps.keyVault.isAvailable()) &&
        !(await deps.keyVault.has(encrypted.address));
      const result = await deps.signer.unlock({
        encrypted,
        autolockMs: await getEffectiveAutolockMs(),
        password,
        wantKek,
      });
      if (wantKek && result.kekHex) {
        // Best-effort: the unlock already succeeded; a vault write failure
        // only means Touch ID stays unavailable until the next try.
        try {
          await deps.keyVault.store(encrypted.address, result.kekHex);
        } catch {
          /* logged nowhere sensitive; never block the unlock */
        }
        delete result.kekHex;
      }
      // Unlocking an account selects it (the picker may have chosen a
      // different wallet than the previously active one). Roll back the
      // unlocked session if persisting the active pointer fails; the
      // password was right, so say the unlock failed.
      try {
        await setActiveAddress(encrypted.address);
      } catch {
        await deps.signer.lock().catch(() => undefined);
        return { ok: false, errorKey: 'unlock.failed' };
      }
      finishUnlock(deps);
      return { ok: true };
    } catch {
      // Never surface crypto detail: a failed decrypt reads as a wrong password.
      return { ok: false, errorKey: 'unlock.incorrect' };
    }
  });

  ipcMain.handle('unlock:biometric', async (event, arg: unknown) => {
    if (!fromUnlockWindow(event)) throw new Error('unauthorized');
    const body: Record<string, unknown> = isRecord(arg) ? arg : {};
    const { address } = body;
    const encrypted = await resolveTarget(address);
    if (!encrypted) return { ok: false, errorKey: 'unlock.noWallet' };
    // The settings preference is authoritative even if the toggle-off sweep
    // failed to delete a stored KEK.
    if (!(await getBiometricUnlockEnabled())) {
      return { ok: false, errorKey: 'unlock.biometricDisabled' };
    }
    const kekHex = await deps.keyVault.retrieve(encrypted.address);
    if (!kekHex) return { ok: false, errorKey: 'unlock.biometricUnavailable' };
    try {
      await deps.signer.unlock({ encrypted, autolockMs: await getEffectiveAutolockMs(), kekHex });
      try {
        await setActiveAddress(encrypted.address);
      } catch {
        await deps.signer.lock().catch(() => undefined);
        return { ok: false, errorKey: 'unlock.biometricFailed' };
      }
      finishUnlock(deps);
      return { ok: true };
    } catch {
      return { ok: false, errorKey: 'unlock.biometricPassword' };
    }
  });
}

/** Show (or focus) the app-owned unlock window; hide the main window while locked. */
export function showUnlockWindow(deps: UnlockDeps): void {
  // The lock screen is taking over: give the registered hook the chance to
  // tear down any other app-owned surface (the settings panel) FIRST, so the
  // unlock window is the only thing on screen. Runs on the focus
  // short-circuit too: it must hold even if the settings panel somehow
  // appeared after the lock.
  onUnlockShownCallback?.();
  // Short-circuit only to an EXISTING, still-locked window. A window mid-close
  // after a successful unlock (unlocked === true) must fall through so a fresh one
  // is built rather than focusing a dying window.
  if (unlockWin && !unlockWin.isDestroyed() && !unlocked) {
    unlockWin.focus();
    return;
  }

  const main = deps.getMainWindow();
  // Snapshot the main window's bounds so the lock screen appears where the wallet
  // was (a full-bleed lock screen, not a small floating dialog).
  const cover = main && !main.isDestroyed() ? main.getBounds() : null;

  // Hide the main window SYNCHRONOUSLY (not deferred to the unlock window's
  // ready-to-show): the signer is already locked, so the wallet must not stay
  // visible during the unlock renderer's paint delay. This is the cardinal
  // "locked => main never visible" invariant and must hold on every autolock.
  if (main && !main.isDestroyed()) main.hide();

  const preload = path.join(__dirname, '../preload/unlock.js');
  unlocked = false;
  // Parentless + non-modal: hiding a modal child's parent is platform-dependent
  // and can orphan/hide the child along with it. Keep the windows independent and
  // rely on the synchronous main.hide() above for the single-window lock screen.
  const win = new BrowserWindow({
    width: cover?.width ?? 1100,
    height: cover?.height ?? 800,
    ...(cover ? { x: cover.x, y: cover.y } : {}),
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    backgroundColor: themeBackground(),
    ...windowIcon,
    title: t('unlock.title'),
    autoHideMenuBar: true,
    // The resolved theme rides along for the first frame (colours only).
    webPreferences: { ...hardenedWebPreferences(preload), additionalArguments: [themeArgument()] },
  });
  unlockWin = win;

  // Recovery: if the unlock renderer never presents (missing/corrupt asset,
  // crash/OOM before first paint, or a load that hangs), the main window is
  // already hidden and the unlock window would never show, stranding the user
  // alive-but-invisible and locked out of their keys. Fail closed: quit so a
  // relaunch can retry (the encrypted seed is safe on disk; the signer holds
  // nothing). Quitting is also the safe outcome for autolock-walked-away.
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const clearWatchdog = (): void => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = undefined;
  };
  const recover = (reason: string): void => {
    clearWatchdog();
    if (unlocked) return; // a successful unlock already tore this window down
    logConsole.error(
      `[unlock] window failed to present (${reason}); quitting to avoid an invisible lock-out`,
    );
    app.quit();
  };

  win.once('ready-to-show', () => {
    clearWatchdog();
    win.show();
  });
  // Only the MAIN frame failing is a present-failure; a sub-resource (e.g. the
  // logo) failing must NOT tear the window down.
  win.webContents.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
    if (isMainFrame) recover(`did-fail-load ${String(code)} ${desc}`);
  });
  win.webContents.on('render-process-gone', (_e, details) =>
    recover(`render-process-gone ${details.reason}`),
  );
  watchdog = setTimeout(() => recover('watchdog timeout'), 15_000);
  if (typeof watchdog.unref === 'function') watchdog.unref();

  // The lock cannot be bypassed: dismissing the unlock window while still locked
  // quits the app rather than revealing the wallet.
  win.on('close', () => {
    if (!unlocked) app.quit();
  });
  // Only clear the module ref if THIS window is still current; a re-lock during a
  // close may have already replaced it with a fresh window.
  win.on('closed', () => {
    if (unlockWin === win) unlockWin = null;
  });

  void win.loadURL(APP_URLS.unlock);
}
