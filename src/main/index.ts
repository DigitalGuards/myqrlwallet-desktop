/**
 * Main process entry point.
 *
 * Trust gradient (lowest -> highest): renderer (sandboxed React) -> preload
 * (contextBridge) -> THIS main broker -> signer utilityProcess. Main holds no
 * plaintext key material; it brokers IPC, draws the trusted confirmation modal,
 * proxies RPC, and owns the encrypted seed file on disk.
 */
import { applyLanguage, onLanguageChanged, t } from './language';
import { startupLanguage } from '../shared/language';
import { installApplicationMenu } from './applicationMenu';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog, nativeTheme, protocol, session } from 'electron';
import { initTheme, onThemeChanged, themeBackground } from './theme';
import { windowIcon } from './appIcon';
import { APP_URLS } from '../shared/appUrls';
import { createAppProtocolHandler } from './appProtocol';
import { installFileAccessPolicy, migrateWalletStorage } from './storageMigration';
import { APP_ID, connectSrcOrigins, migratesLegacyData, pinnedNetwork } from './config';
import {
  DappUriIngress,
  describeDappUriShape,
  describeRefusedDappUriArg,
  extractDappUriFromArgv,
  findDappUriArg,
} from './dappUri';
import { logConsole, logMain } from './log';
import { startupNetwork } from './startupNetwork';
import { registerIpcHandlers } from './ipc';
import {
  buildContentSecurityPolicy,
  buildNativeSurfaceContentSecurityPolicy,
  hardenedWebPreferences,
  installContentSecurityPolicy,
  lockDownNavigation,
} from './security';
import { installPermissionHandlers } from './permissions';
import { SignerBridge } from './signerBridge';
import { showLockAfterDrop } from './sessionDrop';
import {
  closeSettingsView,
  focusSettingsView,
  isSettingsViewShown,
  registerSettingsIpc,
  showSettingsView,
  type SettingsDeps,
} from './settingsView';
import {
  focusUnlockWindow,
  isUnlockWindowShown,
  notifyUnlockedExternally,
  registerUnlockIpc,
  setOnUnlocked,
  setOnUnlockShown,
  showUnlockWindow,
  type UnlockDeps,
} from './unlockWindow';
import { hasAnySeed, migrateLegacySeed } from './seedFile';
import { hasLegacyWalletData } from './legacyData';
import { readSettings, updateSettings } from './settingsFile';
import { createKeyVault, type KeyVault } from '../keyvault';
import { EVENTS } from '../shared/constants';

// First: a build whose network has no pinned chain id and genesis hash
// (mainnet before launch) stops here, before anything below registers a
// protocol, creates a data directory, forks the signer or makes an RPC call.
const NETWORK = startupNetwork(pinnedNetwork, {
  showErrorBox: (title, content) => {
    dialog.showErrorBox(title, content);
  },
  exit: (code) => {
    app.exit(code);
  },
  log: (message) => {
    logConsole.error(message);
  },
  title: t('error.startTitle'),
});

// Register once, before ready. CSP bypass and service workers stay disabled.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      codeCache: true,
    },
  },
]);

let booting = true;
let mainWindow: BrowserWindow | null = null;
let keyVaultRef: KeyVault | null = null;

function ensureMainWindow(): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  return createWindow(false);
}

function buildUnlockDeps(keyVault: KeyVault): UnlockDeps {
  return { getMainWindow: () => mainWindow, ensureMainWindow, signer, keyVault };
}

const signer = new SignerBridge((reason) => {
  // The signer locked (autolock) or crashed: notify the renderer AND surface
  // the native unlock window. A lock shows it synchronously; a crash shows it
  // unless no wallet is left, so a zero-wallet install never gets a dead-end
  // unlock prompt (src/main/sessionDrop.ts).
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(EVENTS.LOCK_STATE_CHANGED, true);
  }
  if (keyVaultRef) {
    const deps = buildUnlockDeps(keyVaultRef);
    void showLockAfterDrop(reason, {
      showLockScreen: () => {
        showUnlockWindow(deps);
      },
      hasAnySeed,
    });
  }
});

/**
 * dApp-connect URI ingress (OS qrlconnect:// protocol handler). Delivery
 * surfaces the window and forwards the shape-validated URI to the renderer,
 * whose consent modal gates any relay contact. Focusing here is correct: the
 * user just clicked a connect link intending to open the wallet.
 */
const dappIngress = new DappUriIngress({
  deliver: (uri) => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) {
      logMain('[ingress] deliver failed: no window (will re-buffer)');
      return false;
    }
    // Live check, not event bookkeeping: delivering into a mid-load document
    // would race the renderer's listener registration, so buffer and let the
    // did-finish-load flush re-deliver.
    if (win.webContents.isLoadingMainFrame()) {
      logMain('[ingress] deliver deferred: renderer mid-load (will flush on load)');
      return false;
    }
    // Single-window lock screen invariant (unlockWindow.ts): while locked the
    // hidden wallet window must never be revealed or focused. A protocol
    // launch while locked would otherwise show the full wallet UI (balances,
    // history, the consent modal) above the unlock window without a password.
    // Buffer instead and surface the unlock window; setOnUnlocked flushes.
    if (isUnlockWindowShown()) {
      focusUnlockWindow();
      logMain('[ingress] deliver deferred: wallet locked (buffered until unlock)');
      return false;
    }
    // The settings panel may be covering the wallet renderer. A connect link
    // needs the wallet's consent modal on screen, so give the surface back
    // before revealing and focusing the wallet window below.
    closeSettingsView();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.webContents.send(EVENTS.DAPP_CONNECT_URI, uri);
    logMain(
      `[ingress] URI delivered to renderer (${uri.length} chars, window visible=${win.isVisible()})`,
    );
    return true;
  },
});

app.setName('MyQRLWallet');
// Keep v2 ciphertext, settings and browser state intact for recovery in v1.0.0.
// Each network has its own directory (testnet: v3-private, mainnet:
// v3-mainnet), so wallets, settings and browser storage never mix.
const legacyUserData = app.getPath('userData');
const currentUserData = path.join(legacyUserData, NETWORK.userDataDir);
mkdirSync(currentUserData, { recursive: true, mode: 0o700 });
app.setPath('userData', currentUserData);
// Earlier releases ran only on testnet, so a mainnet build has no legacy data
// to detect or migrate and skips every legacy step below.
const LEGACY_DATA = migratesLegacyData(NETWORK);

/**
 * Whether to draw the one-time "QRL v3 accounts" notice at startup. All three
 * conditions must hold: the build handles legacy data (testnet), a pre-v3
 * wallet envelope is still on disk, and the notice has not been acknowledged
 * yet. Never throws, so a settings-store problem cannot stop the app from
 * opening.
 */
async function shouldShowLegacyDataNotice(): Promise<boolean> {
  if (!LEGACY_DATA) return false;
  try {
    if ((await readSettings()).legacyNoticeAckV1 === true) return false;
    return await hasLegacyWalletData(legacyUserData);
  } catch (err: unknown) {
    logMain(`[boot] legacy-data check failed: ${String(err)}`);
    return false;
  }
}

// Hardening: a single instance, and no remote-content surprises.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Duplicate instance (protocol launch while running): the lock call already
  // handed our argv to the primary. exit(), not quit(): quit() lets the rest
  // of this module keep booting, which raced whenReady and wrote confusing
  // duplicate registration/boot lines into the primary's log.
  app.exit(0);
}

// Register as the qrlconnect:// handler so dApp "open in desktop wallet"
// links reach us. Packaged builds register the bare exe; unpackaged dev runs
// must pin execPath + the app path or Windows would launch a bare electron.
// Also re-invoked on demand by the settings panel's "Re-register handler"
// action (after OS handler theft by another app).
function registerQrlconnectProtocol(): boolean {
  if (process.defaultApp) {
    if (process.argv.length >= 2 && process.argv[1]) {
      const ok = app.setAsDefaultProtocolClient('qrlconnect', process.execPath, [
        path.resolve(process.argv[1]),
      ]);
      logMain(`[ingress] protocol registration (dev): ${ok ? 'ok' : 'FAILED'}`);
      return ok;
    }
    logMain('[ingress] protocol registration (dev): skipped (no app path in argv)');
    return false;
  }
  const ok = app.setAsDefaultProtocolClient('qrlconnect');
  logMain(`[ingress] protocol registration: ${ok ? 'ok' : 'FAILED'}`);
  return ok;
}
registerQrlconnectProtocol();

app.on('second-instance', (_event, argv) => {
  // While locked, the unlock window is the only surface allowed on screen:
  // focusing the hidden main window here could reveal it on some platforms.
  // While the settings panel covers the wallet renderer, focus keeps landing
  // inside that panel; a URI in argv closes it via deliver().
  if (isUnlockWindowShown()) {
    focusUnlockWindow();
  } else if (isSettingsViewShown()) {
    focusSettingsView();
  } else if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
  // Windows/Linux: a protocol launch while we are running lands in the second
  // instance's argv. Only the first canonical qrlconnect URI is treated as data.
  const uri = extractDappUriFromArgv(argv);
  if (uri) {
    // Log shape validity separately so a 'rejected' distinguishes a malformed
    // URI (clipboard mangling, truncation) from the hostile-flood rate limit.
    const result = dappIngress.offer(uri);
    logMain(
      `[ingress] second-instance URI (${describeDappUriShape(findDappUriArg(argv) ?? uri)}) -> ${result}`,
    );
  } else {
    logMain(
      `[ingress] second-instance without qrlconnect URI (argv len=${argv.length}, refused qrlconnect arg: ${describeRefusedDappUriArg(argv) ?? 'none'})`,
    );
  }
});

// macOS: protocol launches arrive via open-url (register before 'ready').
app.on('open-url', (event, url) => {
  event.preventDefault();
  const result = dappIngress.offer(url);
  logMain(`[ingress] open-url URI (${describeDappUriShape(url)}) -> ${result}`);
});

const RENDERER_DIR = path.join(__dirname, '../renderer');

function rendererDevUrl(): string | undefined {
  // The renderer is the real myqrlwallet-frontend (built into out/renderer by
  // scripts/build-renderer.sh). For live frontend HMR, point QRL_RENDERER_DEV_URL
  // at the frontend's Vite dev server (e.g. http://127.0.0.1:5173). Otherwise
  // the bundled wallet origin is used.
  return !app.isPackaged ? process.env['QRL_RENDERER_DEV_URL'] : undefined;
}

function createWindow(startLocked = false): BrowserWindow {
  const preloadPath = path.join(__dirname, '../preload/index.js');
  const win = new BrowserWindow({
    width: 1100,
    height: 800,
    minWidth: 720,
    minHeight: 560,
    show: false,
    // The resolved theme's page colour, painted before the renderer exists.
    backgroundColor: themeBackground(),
    ...windowIcon,
    title: 'MyQRLWallet',
    autoHideMenuBar: true,
    webPreferences: hardenedWebPreferences(preloadPath),
  });
  mainWindow = win;

  win.once('ready-to-show', () => {
    // Stay hidden if the wallet is locked at startup: the unlock window is the
    // only thing shown until the user unlocks (single-window lock screen). This
    // is a deterministic flag resolved BEFORE the window was created, not a race
    // against showUnlockWindow assigning its window.
    if (!startLocked) win.show();
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  // A cold-start protocol launch reaches us before the renderer exists; the
  // ingress buffers it (deliver() sees the main frame mid-load) and flushes
  // here. Reloads re-fire this event, so a re-buffered URI is re-delivered.
  win.webContents.on('did-finish-load', () => {
    logMain('[ingress] renderer loaded: flushing any buffered URI');
    dappIngress.rendererReady();
  });

  const devUrl = rendererDevUrl();
  if (devUrl) {
    // Development only: keep the existing Vite server URL.
    void win.loadURL(devUrl);
  } else {
    void win.loadURL(APP_URLS.wallet);
  }
  return win;
}

app
  .whenReady()
  .then(async () => {
    // Native windows and menus open before the wallet window reports its
    // language, so start in the saved choice.
    const saved = await readSettings();
    applyLanguage(
      startupLanguage(saved.language, app.getPreferredSystemLanguages(), app.getLocale()),
    );
    // The theme is main's: the stored choice (or the default when the user
    // never chose) drives nativeTheme before any window or dialog exists.
    initTheme(nativeTheme, saved.theme);
    onThemeChanged((state) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.setBackgroundColor(themeBackground(state.resolved));
      mainWindow.webContents.send(EVENTS.THEME_CHANGED, state);
    });
    logMain(`[boot] MyQRLWallet ${app.getVersion()} packaged=${app.isPackaged}`);
    // chromium app user model id (Windows notifications / taskbar grouping).
    if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

    // The reused frontend treats a userAgent containing "MyQRLWallet" as the
    // MOBILE native-app host (it then shows the camera QR scanner, biometric
    // bridge, etc. via isInNativeApp()). Electron's default UA appends the app
    // name + version, which would falsely trip that mobile path. Strip the app
    // (and Electron) token so the frontend runs as the desktop/web build, not the
    // mobile webview. Desktop-specific behavior comes from window.qrlWallet.
    app.userAgentFallback = app.userAgentFallback
      .replace(/\s*MyQRLWallet\/[^\s]+/g, '')
      .replace(/\s*Electron\/[^\s]+/g, '');

    const csp = buildContentSecurityPolicy(connectSrcOrigins());
    const nativeSurfaceCsp = buildNativeSurfaceContentSecurityPolicy();
    // Main-only loader session: no renderer ever receives this session. The
    // default session denies file requests, including requests from workers.
    const bundleReader = session.fromPartition('bundle-reader', { cache: false });
    protocol.handle(
      'app',
      createAppProtocolHandler(
        {
          wallet: RENDERER_DIR,
          unlock: path.join(__dirname, '../unlock'),
          settings: path.join(__dirname, '../settings'),
        },
        {
          wallet: csp,
          unlock: nativeSurfaceCsp,
          settings: nativeSurfaceCsp,
        },
        (url) => bundleReader.fetch(url, { bypassCustomProtocolHandlers: true }),
      ),
    );
    const allowStorageHelper = installFileAccessPolicy(csp);

    // The application menu (with the native Settings entry) is installed
    // further down, once the signer/key-vault deps its click handler needs
    // exist: see installApplicationMenu.

    // Strict CSP on the default session. In dev, also permit the Vite dev server
    // origin + its HMR websocket so the renderer can load with HMR.
    const connect = connectSrcOrigins();
    const devUrl = rendererDevUrl();
    if (devUrl) {
      try {
        const u = new URL(devUrl);
        connect.push(u.origin, `ws://${u.host}`);
      } catch {
        /* ignore */
      }
    }
    installContentSecurityPolicy(session.defaultSession, connect);

    // Deny-by-default for every web permission (camera, mic, geolocation,
    // notifications, WebUSB/HID/Serial/Bluetooth, fileSystem); only clipboard
    // write is allowed. Covers the main window and the modal unlock window, which
    // share the default session.
    installPermissionHandlers(session.defaultSession);

    lockDownNavigation(app);

    if (LEGACY_DATA) {
      if (!devUrl) await migrateWalletStorage(allowStorageHelper);

      // One-shot migration of the legacy single-wallet seed.json into the
      // per-address multi-wallet store, BEFORE anything reads the store.
      await migrateLegacySeed();
    }

    // Fork the signer and resolve the keyvault before exposing IPC.
    await signer.start();
    const keyVault = await createKeyVault({
      // Off by default: the safeStorage convenience layer has no user-presence
      // gate and is same-user readable. Opt in per build if you want it on
      // Windows/Linux; macOS uses the Touch-ID vault regardless.
      allowSafeStorageFallback: process.env.QRL_ALLOW_SAFESTORAGE === '1',
    }).resolve();
    keyVaultRef = keyVault;

    const unlockDeps = buildUnlockDeps(keyVault);
    registerUnlockIpc(unlockDeps);
    const settingsDeps: SettingsDeps = {
      getMainWindow: () => mainWindow,
      signer,
      keyVault,
      reregisterProtocol: registerQrlconnectProtocol,
      showUnlock: () => showUnlockWindow(unlockDeps),
    };
    registerSettingsIpc(settingsDeps);
    installApplicationMenu(() => showSettingsView(settingsDeps));
    onLanguageChanged(() => {
      installApplicationMenu(() => showSettingsView(settingsDeps));
    });
    // A qrlconnect:// URI that arrived while locked was buffered (deliver()
    // refuses to reveal the hidden wallet window); flush it now that the
    // wallet window is visible again.
    setOnUnlocked(() => {
      dappIngress.rendererReady();
    });
    // Single-surface lock screen: whenever the unlock window takes over the
    // display, the settings panel (with its autolock/removal actions) is
    // removed from the wallet window and destroyed.
    setOnUnlockShown(() => {
      closeSettingsView();
    });
    registerIpcHandlers({
      getWindow: () => mainWindow,
      signer,
      keyVault,
      showUnlock: () => showUnlockWindow(unlockDeps),
      notifyUnlocked: () => notifyUnlockedExternally(unlockDeps),
      showSettings: () => showSettingsView(settingsDeps),
    });

    // Resolve the locked-at-startup decision BEFORE creating the window so its
    // ready-to-show is gated deterministically (no race against showUnlockWindow).
    const lockedAtStartup = await hasAnySeed();
    // The v3 storage notice only makes sense when there is pre-v3 wallet data
    // to talk about, so it is gated on an actual envelope still being on disk
    // (a bare leftover directory is not enough), and it is shown ONCE: the
    // acknowledgement is persisted so it cannot nag on every launch while the
    // v3 account is still to be imported. A clean install has no legacy wallet
    // directory at all and therefore never sees it.
    if (!lockedAtStartup && (await shouldShowLegacyDataNotice())) {
      await dialog.showMessageBox({
        type: 'info',
        title: t('legacy.title'),
        message: t('legacy.message'),
        detail: t('legacy.detail'),
        buttons: [t('common.continue')],
      });
      // Best-effort: failing to record the acknowledgement only means the
      // notice appears again next launch, which must never block startup.
      await updateSettings({ legacyNoticeAckV1: true }).catch((err: unknown) => {
        logMain(`[boot] legacy-notice acknowledgement not persisted: ${String(err)}`);
      });
    }
    createWindow(lockedAtStartup);
    booting = false;

    // Cold start via a protocol click (Windows/Linux): the URI is in OUR argv.
    // Buffered by the ingress until the renderer finishes loading.
    const coldStartUri = extractDappUriFromArgv(process.argv.slice(1));
    if (coldStartUri) {
      const result = dappIngress.offer(coldStartUri);
      logMain(
        `[ingress] cold-start URI (${describeDappUriShape(findDappUriArg(process.argv.slice(1)) ?? coldStartUri)}) -> ${result}`,
      );
    } else {
      const refused = describeRefusedDappUriArg(process.argv.slice(1));
      if (refused !== null) logMain(`[ingress] cold-start qrlconnect URI refused (${refused})`);
    }

    // If a wallet already exists, the freshly-forked signer is locked: gate the
    // app behind the native unlock window before the wallet can be touched.
    if (lockedAtStartup) showUnlockWindow(unlockDeps);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length > 0) return;
      void Promise.all([
        hasAnySeed(),
        signer.status().catch(() => ({ unlocked: false, address: null, unlockExpiresAt: null })),
      ])
        .then(([hasSeed, st]) => {
          if (BrowserWindow.getAllWindows().length > 0) return;
          const startLocked = hasSeed && !st.unlocked;
          createWindow(startLocked);
          if (startLocked) showUnlockWindow(unlockDeps);
        })
        .catch(() => {
          if (BrowserWindow.getAllWindows().length === 0) {
            createWindow(true);
            showUnlockWindow(unlockDeps);
          }
        });
    });
  })
  .catch((err: unknown) => {
    // Without this catch a startup failure (e.g. the signer utilityProcess
    // dying before ready: seen in the wild when a cross-built package missed
    // the platform's argon2 binding) leaves a HEADLESS zombie: processes run,
    // no window ever appears, and the only trace is an unhandled-rejection
    // warning nobody sees. Fail loudly instead: native error box, then exit
    // non-zero. showErrorBox is safe before any window exists.
    const message = err instanceof Error ? err.message : String(err);
    // Log the stack, not just the message: the message alone ("signer exited")
    // rarely pinpoints a startup failure, and this log is the only trace when
    // the app dies before a window (see the headless-zombie note above). The
    // stack names non-secret code paths only.
    const detail = err instanceof Error && err.stack ? err.stack : message;
    logMain(`[boot] startup FAILED: ${detail}`);
    dialog.showErrorBox(t('error.startTitle'), `${message}\n\n${t('error.startHelp')}`);
    app.exit(1);
  });

app.on('window-all-closed', () => {
  if (!booting && process.platform !== 'darwin') app.quit();
});

let quitting = false;
app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  // Give the signer a brief chance to zeroize and exit cleanly, but never block
  // quit on it: the signer self-exits ~50ms after acking shutdown and also
  // zeroizes on its own 'exit', so cap the wait well under the request timeout.
  event.preventDefault();
  const deadline = new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 2500);
    if (typeof t.unref === 'function') t.unref();
  });
  void Promise.race([signer.shutdown().catch(() => undefined), deadline]).finally(() => {
    app.exit(0);
  });
});
