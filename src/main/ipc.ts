/**
 * IPC handler registration: the renderer's entire reachable surface.
 *
 * Every handler enforces, in order:
 *   1. sender validation (live wallet web contents and main frame at its app entry point), then
 *   2. zod parse of the argument (reject malformed/oversized/extra-keyed), then
 *   3. the action, with key material confined to the signer.
 *
 * REQUEST_SIGNATURE additionally routes through the trusted main-drawn
 * confirmation modal before any signing occurs.
 *
 * MULTI-WALLET MODEL: any number of wallets live on disk (one encrypted
 * envelope per address, each under its own password), but the signer holds at
 * most ONE unlocked session at a time. An `active` pointer selects which
 * wallet the session/unlock flows target; switching to a different account
 * drops the session and raises the native unlock window for the new account.
 */
import { app, type BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { z } from 'zod';
import { setLanguage } from './language';
import { getThemeState, setTheme } from './theme';
import type { ThemePreference } from '../shared/theme';
import { logConsole, logMain } from './log';
import { confirmRemoveWallet, confirmSignature } from './confirm';
import { signWithConfirmation } from './signatureRequest';
import * as rpc from './rpc';
import {
  getBiometricUnlockEnabled,
  getEffectiveAutolockMs,
  isBiometricUnlockExplicitlyEnabled,
} from './settingsFile';
import {
  deleteSeed,
  getActiveAddress,
  hasAnySeed,
  readSeedListing,
  readActiveSeed,
  readSeedByAddress,
  setActiveAddress,
  writeSeed,
} from './seedFile';
import { isTrustedSender } from './security';
import { closeSettingsView } from './settingsView';
import { isUnlockWindowShown } from './unlockWindow';
import { removeWalletFlow } from './walletRemoval';
import type { SignerBridge } from './signerBridge';
import { EVENTS, IPC, SYNC } from '../shared/constants';
import {
  LanguageSchema,
  ThemePreferenceSchema,
  BuildTransactionRequestSchema,
  CreateWalletRequestSchema,
  GetBalanceRequestSchema,
  ImportWalletRequestSchema,
  RemoveWalletRequestSchema,
  SendRawTransactionRequestSchema,
  SetActiveWalletRequestSchema,
  SignatureRequestSchema,
  UnlockRequestSchema,
  type WalletInfo,
  type WalletListResult,
  type WalletStatus,
} from '../shared/schemas';
import type { KeyVault } from '../keyvault';

interface Deps {
  getWindow: () => BrowserWindow | null;
  signer: SignerBridge;
  keyVault: KeyVault;
  /** Show the native unlock window (called when the renderer requests a lock). */
  showUnlock: () => void;
  /** Tear down a live native unlock window after a renderer-driven unlock, so
   * the two unlock paths cannot desync (window shown while already unlocked). */
  notifyUnlocked: () => void;
  /** Show/focus the native desktop settings panel inside the wallet window
   * (no data crosses; the panel itself refuses to open while locked). */
  showSettings: () => void;
}

const sameAccount = (a: string | null | undefined, b: string | null | undefined): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

// Bounded map of the most recently signed raw txs to their signer-computed
// hash. Populated when main brokers a transaction signature, read when the
// renderer then broadcasts it, so a duplicate-known broadcast rejection can
// resolve to the real hash. Bounded (FIFO) so it cannot grow unboundedly over
// a long session; a miss just means no duplicate-known shortcut (safe).
const SIGNED_TX_HASH_LIMIT = 32;
const signedTxHashes = new Map<string, string>();
function rememberSignedTxHash(rawTx: string, hash: string): void {
  if (signedTxHashes.has(rawTx)) signedTxHashes.delete(rawTx);
  signedTxHashes.set(rawTx, hash);
  while (signedTxHashes.size > SIGNED_TX_HASH_LIMIT) {
    const oldest = signedTxHashes.keys().next().value;
    if (oldest === undefined) break;
    signedTxHashes.delete(oldest);
  }
}
function recallSignedTxHash(rawTx: string): string | undefined {
  return signedTxHashes.get(rawTx);
}

/** The renderer's theme choice. A failed settings write is logged here with
 * its detail; the renderer gets a fixed message, because the file-system error
 * names the profile path and the temp file. The new error carries no cause, so
 * the detail stays in main. */
async function saveTheme(theme: ThemePreference): Promise<void> {
  await setTheme(theme).catch((err: unknown) => {
    logMain(`[theme] choice not saved: ${err instanceof Error ? err.message : 'error'}`);
    throw new Error('theme not saved');
  });
}

export function registerIpcHandlers(deps: Deps): void {
  const { getWindow, signer, keyVault, showUnlock, notifyUnlocked, showSettings } = deps;

  /** Wrap a handler with sender validation + schema parse. */
  function handle<S extends z.ZodType, R>(
    channel: string,
    schema: S,
    fn: (arg: z.infer<S>, event: IpcMainInvokeEvent) => Promise<R>,
  ): void {
    ipcMain.handle(channel, async (event, raw: unknown) => {
      if (!isTrustedSender(event, getWindow())) {
        throw new Error('unauthorized sender');
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(`invalid request: ${parsed.error.issues[0]?.message ?? 'schema'}`);
      }
      return fn(parsed.data, event);
    });
  }

  handle(IPC.SET_LANGUAGE, LanguageSchema, setLanguage);
  handle(IPC.SET_THEME, ThemePreferenceSchema, saveTheme);

  // The wallet preload's one synchronous read: the theme at document start.
  // Registered here, before main creates the wallet window, and answered on
  // every path: a synchronous call left without a return value (or without a
  // listener) would hang the renderer. A foreign sender gets null, which the
  // preload treats as no theme.
  ipcMain.on(SYNC.GET_THEME, (event) => {
    let state: ReturnType<typeof getThemeState> | null = null;
    try {
      if (isTrustedSender(event, getWindow())) state = getThemeState();
    } catch {
      state = null;
    }
    event.returnValue = state;
  });

  /** Wrap a handler for a channel that takes no argument: sender validation
   * only, and whatever the renderer sent is ignored. */
  function handleNoArg<R>(
    channel: string,
    fn: (event: IpcMainInvokeEvent) => R | Promise<R>,
  ): void {
    ipcMain.handle(channel, async (event) => {
      if (!isTrustedSender(event, getWindow())) {
        throw new Error('unauthorized sender');
      }
      return fn(event);
    });
  }

  /** Return the live wallet window or throw (fail closed). */
  function requireWindow(): BrowserWindow {
    const win = getWindow();
    if (!win || win.isDestroyed()) throw new Error('window unavailable');
    return win;
  }

  function emitLockState(locked: boolean): void {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(EVENTS.LOCK_STATE_CHANGED, locked);
  }

  async function walletList(): Promise<WalletListResult> {
    const [{ seeds, complete }, active, biometricEnabled] = await Promise.all([
      readSeedListing(),
      getActiveAddress(),
      getBiometricUnlockEnabled(),
    ]);
    // keyVault.has shells out to the OS keychain helper on macOS, so resolve
    // all wallets concurrently rather than one blocking call at a time.
    // keychainBacked reflects the USABLE state: a stored KEK counts only while
    // the biometric preference is on (the settings toggle is authoritative
    // even if its delete sweep failed).
    const wallets: WalletInfo[] = await Promise.all(
      seeds.map(async (s) => ({
        address: s.address,
        keychainBacked: biometricEnabled && (await keyVault.has(s.address)),
      })),
    );
    return { wallets, active, complete };
  }

  async function buildStatus(): Promise<WalletStatus> {
    const [{ wallets, active }, st] = await Promise.all([walletList(), signer.status()]);
    const address = st.address ?? active;
    const keychainBacked = address
      ? (wallets.find((w) => sameAccount(w.address, address))?.keychainBacked ?? false)
      : false;
    return {
      hasWallet: wallets.length > 0,
      locked: !st.unlocked,
      address,
      unlockExpiresAt: st.unlockExpiresAt,
      keychainBacked,
      wallets,
      activeAddress: active,
    };
  }

  // ---- read-only ----------------------------------------------------------
  handle(IPC.GET_BALANCE, GetBalanceRequestSchema, async (req) => ({
    address: req.address,
    balance: await rpc.getBalance(req.address),
  }));

  handle(IPC.BUILD_TRANSACTION, BuildTransactionRequestSchema, (req) => rpc.buildTransaction(req));

  // ---- spend path ---------------------------------------------------------
  handle(IPC.REQUEST_SIGNATURE, SignatureRequestSchema, async (req) => {
    const result = await signWithConfirmation(req, {
      signer,
      confirm: (request, context) => confirmSignature(requireWindow(), request, context),
    });
    // Remember the signer-computed hash for THIS raw tx so the subsequent
    // SEND_RAW_TRANSACTION can resolve an "already known" broadcast rejection
    // to a success. Kept in main from the signer's own output: the renderer
    // never supplies a hash, so it cannot forge a "successful" broadcast.
    if (result.kind === 'transaction' && result.rawTransaction && result.transactionHash) {
      rememberSignedTxHash(result.rawTransaction, result.transactionHash);
    }
    return result;
  });

  // ---- session ------------------------------------------------------------
  handle(IPC.UNLOCK, UnlockRequestSchema, async (req) => {
    if (isUnlockWindowShown()) throw new Error('wallet is locked');
    const encrypted = req.address ? await readSeedByAddress(req.address) : await readActiveSeed();
    if (!encrypted) throw new Error('no wallet to unlock');
    const autolockMs = await getEffectiveAutolockMs();
    if (req.password) {
      // Re-provision the OS-vault KEK when the user EXPLICITLY enabled
      // biometric quick unlock in settings and no KEK is stored (the
      // toggle-off sweep deletes it; import-time provisioning alone could
      // never restore it). The untouched default keeps the original
      // import-time-only behavior: a password unlock never pushes the KEK
      // into the vault without that opt-in.
      const wantKek =
        (await isBiometricUnlockExplicitlyEnabled()) &&
        (await keyVault.isAvailable()) &&
        !(await keyVault.has(encrypted.address));
      const result = await signer.unlock({
        encrypted,
        autolockMs,
        password: req.password,
        wantKek,
      });
      if (wantKek && result.kekHex) {
        // Best-effort: the password unlock already succeeded; a vault write
        // failure only means Touch ID stays unavailable until the next try.
        await keyVault
          .store(encrypted.address, result.kekHex)
          .catch((err: unknown) => logConsole.error('unlock: keychain provisioning failed', err));
        delete result.kekHex;
      }
    } else {
      // No password: unlock via a KEK retrieved from the OS keychain. The
      // settings preference is authoritative even if the toggle-off sweep
      // failed to delete a stored KEK.
      if (!(await getBiometricUnlockEnabled())) {
        throw new Error('keychain unlock unavailable; password required');
      }
      const kekHex = await keyVault.retrieve(encrypted.address);
      if (!kekHex) throw new Error('keychain unlock unavailable; password required');
      await signer.unlock({ encrypted, autolockMs, kekHex });
    }
    // Unlocking an account selects it. Roll back the unlocked signer session if
    // persisting the active pointer fails so disk and signer stay consistent.
    try {
      await setActiveAddress(encrypted.address);
    } catch (err) {
      await signer.lock().catch(() => undefined);
      throw err;
    }
    emitLockState(false);
    // Keep the native unlock window coherent with a renderer-driven unlock.
    notifyUnlocked();
    return buildStatus();
  });

  handleNoArg(IPC.LOCK, async () => {
    await signer.lock();
    emitLockState(true);
    // Renderer-initiated lock (auto-lock timer / logout): surface the native
    // unlock window so the session can be reopened with a password. Only when a
    // wallet actually exists, otherwise locking is a no-op and we must not show a
    // dead-end "No wallet to unlock" screen (e.g. right after a wipe).
    if (await hasAnySeed()) showUnlock();
    return buildStatus();
  });

  // Destructive removal of ONE wallet (the active one when no address is
  // given, mirroring the old single-wallet wipe): delete its encrypted seed
  // from disk and clear its OS-keychain entry. Reachable only behind the
  // renderer's confirmation UI, and gated by the trusted main-drawn
  // confirmation (default Cancel), exactly like the signing path. The flow
  // itself (ordering invariants) is shared with the native settings panel:
  // src/main/walletRemoval.ts.
  handle(IPC.REMOVE_WALLET, RemoveWalletRequestSchema, async (req) => {
    if (isUnlockWindowShown()) throw new Error('wallet is locked');
    await removeWalletFlow(
      {
        signer,
        keyVault,
        seeds: {
          readByAddress: readSeedByAddress,
          getActive: getActiveAddress,
          delete: deleteSeed,
          hasAny: hasAnySeed,
        },
        confirm: (address) => confirmRemoveWallet(requireWindow(), address),
        emitLockState,
        showUnlock,
        warn: (message) => logConsole.error(message),
      },
      req?.address,
    );
    return buildStatus();
  });

  handleNoArg(IPC.GET_STATUS, () => buildStatus());

  handleNoArg(IPC.HAS_WALLET, () => hasAnySeed());

  // ---- multi-wallet -------------------------------------------------------
  handleNoArg(IPC.LIST_WALLETS, () => walletList());

  handle(IPC.SET_ACTIVE_WALLET, SetActiveWalletRequestSchema, async (req) => {
    if (isUnlockWindowShown()) throw new Error('wallet is locked');
    const seed = await readSeedByAddress(req.address);
    if (!seed) throw new Error('no such wallet on this device');
    await setActiveAddress(seed.address);
    const st = await signer.status();
    if (!(st.unlocked && sameAccount(st.address, seed.address))) {
      // The session (if any) belongs to a different account: each wallet
      // unlocks with its own password, so drop it and raise the native unlock
      // window for the newly selected account.
      if (st.unlocked) await signer.lock();
      emitLockState(true);
      showUnlock();
    }
    return buildStatus();
  });

  // ---- provisioning -------------------------------------------------------
  // Shared: persist the encrypted seed, make it the active wallet, open a
  // session, and (opt-in) stash the KEK in the OS keychain. Returns the status.
  async function provisionAndUnlock(
    encrypted: Parameters<typeof writeSeed>[0],
    password: string,
    useKeychain: boolean,
  ): Promise<WalletStatus> {
    await writeSeed(encrypted);
    await setActiveAddress(encrypted.address);
    // Keychain provisioning is gated on the renderer's opt-in AND the settings
    // preference (biometricUnlock, default on) AND platform availability.
    const wantKek =
      useKeychain && (await getBiometricUnlockEnabled()) && (await keyVault.isAvailable());
    const autolockMs = await getEffectiveAutolockMs();
    const result = await signer.unlock({ encrypted, autolockMs, password, wantKek });
    if (wantKek && result.kekHex) {
      // Best-effort: the seed is already persisted and unlocked; a keychain
      // write failure must leave wallet creation and one-time mnemonic return intact.
      await keyVault
        .store(encrypted.address, result.kekHex)
        .catch((err: unknown) => logConsole.error('provision: keychain provisioning failed', err));
      delete result.kekHex;
    }
    emitLockState(false);
    notifyUnlocked();
    return buildStatus();
  }

  handle(IPC.CREATE_WALLET, CreateWalletRequestSchema, async (req) => {
    if (isUnlockWindowShown()) throw new Error('wallet is locked');
    // The signer generates the seed and returns the mnemonic ONCE for backup.
    const { encrypted, mnemonic } = await signer.create(req.password);
    if (await readSeedByAddress(encrypted.address)) {
      throw new Error('this account already exists on this device');
    }
    const status = await provisionAndUnlock(encrypted, req.password, req.useKeychain);
    return { status, mnemonic };
  });

  handle(IPC.IMPORT_WALLET, ImportWalletRequestSchema, async (req) => {
    if (isUnlockWindowShown()) throw new Error('wallet is locked');
    const source =
      req.mnemonic !== undefined
        ? { mnemonic: req.mnemonic }
        : req.hexSeed !== undefined
          ? { hexSeed: req.hexSeed }
          : {};
    const { encrypted } = await signer.importWallet(source, req.password);
    if (await readSeedByAddress(encrypted.address)) {
      throw new Error('this account is already on this device');
    }
    return provisionAndUnlock(encrypted, req.password, req.useKeychain);
  });

  // ---- broadcast ----------------------------------------------------------
  handle(IPC.SEND_RAW_TRANSACTION, SendRawTransactionRequestSchema, (req) =>
    rpc.sendRawTransaction(req.rawTx, recallSignedTxHash(req.rawTx)),
  );

  // ---- desktop settings panel ----------------------------------------------
  // The renderer may only ASK main to show/focus the native settings panel;
  // no data crosses in either direction and no main-owned setting is readable
  // or writable over the renderer bridge. Rejected while locked: the unlock
  // window must stay the only surface on screen.
  handleNoArg(IPC.OPEN_DESKTOP_SETTINGS, () => {
    if (isUnlockWindowShown()) throw new Error('wallet is locked');
    showSettings();
  });

  // ---- dApp-connect attention ---------------------------------------------
  // A restricted dApp request arrived while the window is unfocused/minimised:
  // surface it WITHOUT stealing focus (taskbar flash / dock bounce, and
  // showInactive when hidden). Rate-limited so a compromised renderer can
  // annoy, not strobe; it grants nothing else. Takes no argument.
  let lastAttentionAt = Number.NEGATIVE_INFINITY;
  const ATTENTION_RATE_LIMIT_MS = 5000;
  handleNoArg(IPC.DAPP_REQUEST_ATTENTION, () => {
    const now = Date.now();
    if (now - lastAttentionAt < ATTENTION_RATE_LIMIT_MS) return;
    lastAttentionAt = now;
    // Single-window lock screen invariant: while locked, the hidden wallet
    // window must never be revealed (showInactive below would). The request
    // stays pending in the renderer and is answerable after unlock; no
    // focus-steal, so no focusUnlockWindow here either.
    if (isUnlockWindowShown()) return;
    // The dApp approval modal lives in the wallet renderer: if the settings
    // panel covers it, give the surface back so the request is actually
    // seeable. Worst case for a malicious renderer spamming this: the user's
    // settings panel closes, rate-limited; same nuisance tier as the flash
    // itself.
    closeSettingsView();
    const win = requireWindow();
    if (!win.isVisible()) win.showInactive();
    if (process.platform === 'darwin') {
      app.dock?.bounce('informational');
    } else {
      // Windows/Linux: flash the taskbar entry; stops on focus.
      win.flashFrame(true);
    }
  });
}
