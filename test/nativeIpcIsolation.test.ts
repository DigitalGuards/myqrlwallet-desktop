import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron';
import type { EncryptedSeed } from '../src/shared/protocol';
import { IPC, KDF_DEFAULTS, SEED_FILE_VERSION, SYNC } from '../src/shared/constants';
import { isRecord } from '../src/shared/guards';
import { readSettingsFile, updateSettingsFile } from '../src/main/settingsFile';
import { NullVault } from '../src/keyvault/nullVault';
import { malformed } from './helpers/malformed';
import { networkBuildDefines, pinnedNetwork } from '../src/main/config';

register(new URL('./nativeIpcMockLoader.mjs', import.meta.url));
const electron = await import('electron');
const { registerIpcHandlers } = await import('../src/main/ipc');
const { registerSettingsIpc, showSettingsView, closeSettingsView } =
  await import('../src/main/settingsView');
const { registerUnlockIpc, showUnlockWindow, setOnUnlockShown } =
  await import('../src/main/unlockWindow');
const { SignerBridge } = await import('../src/main/signerBridge');
const { writeSeed, setActiveAddress } = await import('../src/main/seedFile');
const { chainId: EXPECTED_CHAIN_ID, genesisHash: EXPECTED_GENESIS_HASH } = pinnedNetwork();

function eventFor(sender: WebContents): IpcMainInvokeEvent {
  return malformed<IpcMainInvokeEvent>({ sender, senderFrame: sender.mainFrame });
}

function envelope(letter: string): EncryptedSeed {
  return {
    version: SEED_FILE_VERSION,
    address: `Q${letter.repeat(128)}`,
    kdf: KDF_DEFAULTS,
    salt: '00'.repeat(16),
    seed: { iv: '00'.repeat(12), tag: '00'.repeat(16), ciphertext: '01' },
    mnemonic: { iv: '00'.repeat(12), tag: '00'.repeat(16), ciphertext: '02' },
  };
}

// Every production handler is registered, every wallet method executes its real
// handler successfully. Native handlers retain their sender and schema gates.
// Extending either surface requires an explicit fixture here.
test('wallet preload inventory and native IPC isolation preserve their boundaries', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'native-ipc-isolation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  Object.defineProperty(globalThis, '__dirname', { value: '.', configurable: true });
  t.after(() => {
    Reflect.deleteProperty(globalThis, '__dirname');
  });
  t.mock.method(electron.app, 'getPath', () => directory);
  const file = path.join(directory, 'settings.json');
  await updateSettingsFile(file, { autolockMs: 900_000 });
  const handlers = new Map<string, Parameters<typeof electron.ipcMain.handle>[1]>();
  t.mock.method(
    electron.ipcMain,
    'handle',
    (channel: string, handler: Parameters<typeof electron.ipcMain.handle>[1]) => {
      handlers.set(channel, handler);
    },
  );
  const syncListeners = new Map<string, (event: IpcMainEvent) => void>();
  t.mock.method(
    electron.ipcMain,
    'on',
    (channel: string, listener: (event: IpcMainEvent) => void) => {
      syncListeners.set(channel, listener);
      return electron.ipcMain;
    },
  );
  const win = new electron.BrowserWindow();
  const signer = new SignerBridge(() => undefined);
  let unlocked = true;
  let active = envelope('a').address;
  t.mock.method(signer, 'status', () =>
    Promise.resolve({ unlocked, address: active, unlockExpiresAt: null }),
  );
  const unlockMock = t.mock.method(
    signer,
    'unlock',
    (request: Parameters<typeof signer.unlock>[0]) => {
      if (request.password === 'wrong') return Promise.reject(new Error('wrong password'));
      unlocked = true;
      active = request.encrypted.address;
      return Promise.resolve({ address: active, unlockExpiresAt: 123 });
    },
  );
  t.mock.method(signer, 'lock', () => {
    unlocked = false;
    return Promise.resolve();
  });
  const rearm = t.mock.method(signer, 'setAutolock', () => Promise.resolve());
  t.mock.method(signer, 'create', () =>
    Promise.resolve({
      address: envelope('b').address,
      encrypted: envelope('b'),
      mnemonic: 'public recovery fixture',
    }),
  );
  t.mock.method(signer, 'importWallet', () =>
    Promise.resolve({ address: envelope('c').address, encrypted: envelope('c') }),
  );
  t.mock.method(signer, 'sign', () =>
    Promise.resolve({
      kind: 'transaction',
      signature: '0x02',
      rawTransaction: '0x02',
      signer: active,
    }),
  );
  const keyVault = new NullVault();
  t.mock.method(keyVault, 'isAvailable', () => Promise.resolve(true));
  t.mock.method(keyVault, 'has', () => Promise.resolve(true));
  t.mock.method(keyVault, 'retrieve', () => Promise.resolve('00'.repeat(32)));
  const deletion = t.mock.method(keyVault, 'delete', () => Promise.resolve());
  const deps = {
    getMainWindow: () => win,
    signer,
    keyVault,
    reregisterProtocol: () => true,
    showUnlock: () => undefined,
  };
  registerIpcHandlers({
    getWindow: () => win,
    signer,
    keyVault,
    showUnlock: () => undefined,
    notifyUnlocked: () => undefined,
    showSettings: () => showSettingsView(deps),
  });
  registerSettingsIpc(deps);
  registerUnlockIpc(deps);
  setOnUnlockShown(closeSettingsView);
  const walletEvent = eventFor(win.webContents);
  const invoke = async (
    channel: string,
    event: IpcMainInvokeEvent,
    raw?: unknown,
  ): Promise<unknown> => {
    const handler = handlers.get(channel);
    assert.ok(handler, channel);
    const result: unknown = await handler(event, raw);
    return result;
  };
  // Track the preload's actual calls and subscriptions, including any future method.
  let api: unknown;
  const invoked = new Set<string>();
  t.mock.method(electron.contextBridge, 'exposeInMainWorld', (key: string, value: unknown) => {
    assert.equal(key, 'qrlWallet');
    api = value;
  });
  t.mock.method(electron.ipcRenderer, 'invoke', async (channel: string, ...args: unknown[]) => {
    invoked.add(channel);
    return invoke(channel, walletEvent, args[0]);
  });
  // The preload's one synchronous read goes to main's registered listener.
  const synced = new Set<string>();
  t.mock.method(electron.ipcRenderer, 'sendSync', (channel: string) => {
    synced.add(channel);
    const listener = syncListeners.get(channel);
    assert.ok(listener, channel);
    const event: { sender: unknown; senderFrame: unknown; returnValue?: unknown } = {
      sender: walletEvent.sender,
      senderFrame: walletEvent.senderFrame,
    };
    listener(malformed<IpcMainEvent>(event));
    return event.returnValue;
  });
  const subscribed = new Set<string>();
  t.mock.method(electron.ipcRenderer, 'on', (channel: string) => {
    subscribed.add(channel);
    return electron.ipcRenderer;
  });
  // electron-vite replaces this constant in the built preload with the value
  // networkBuildDefines gives the build profile; unset means testnet.
  const walletNetwork: unknown = JSON.parse(networkBuildDefines(undefined).__QRL_WALLET_NETWORK__);
  Object.defineProperty(globalThis, '__QRL_WALLET_NETWORK__', {
    value: walletNetwork,
    configurable: true,
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, '__QRL_WALLET_NETWORK__');
  });
  await import('../src/preload/index');
  assert.ok(isRecord(api));
  // The testnet build advertises the native capability profile v3-private
  // with the testnet pins, exactly what the app's capability record carries.
  assert.deepEqual(api['network'], {
    networkProfile: 'v3-private',
    chainId: '0x301826',
    genesisHash: '0xf0866f8b77f56b0cc5e179300fd361a97e066df706f131a57dbb062f6f8a05ad3ccb7c4b3373565e75a8e5efff0d7d3fe06c6f3484058945d885e18b71089d10',
  });
  assert.ok(Object.isFrozen(api['network']));
  assert.deepEqual([...synced], [SYNC.GET_THEME]);
  assert.deepEqual([...syncListeners.keys()], Object.values(SYNC));
  // The default preference; without an OS reading (no initTheme here) system resolves dark.
  assert.deepEqual(api['theme'], { theme: 'system', resolved: 'dark' });
  assert.ok(Object.isFrozen(api['theme']));
  await writeSeed(envelope('a'));
  await setActiveAddress(envelope('a').address);
  t.mock.method(globalThis, 'fetch', (_input: unknown, init?: { body?: unknown }) => {
    const body: unknown = JSON.parse(String(init?.body));
    assert.ok(isRecord(body));
    const result =
      body['method'] === 'qrl_chainId'
        ? `0x${EXPECTED_CHAIN_ID.toString(16)}`
        : body['method'] === 'qrl_getBlockByNumber'
          ? { hash: EXPECTED_GENESIS_HASH, gasLimit: '0x1c9c380', baseFeePerGas: '0x1' }
          : body['method'] === 'qrl_sendRawTransaction'
            ? '0x' + 'ab'.repeat(32)
            : '0x5208';
    return Promise.resolve(Response.json({ jsonrpc: '2.0', id: body['id'], result }));
  });
  const tx = {
    from: active,
    to: active,
    value: '1',
    nonce: 0,
    gas: '21000',
    maxFeePerGas: '2',
    maxPriorityFeePerGas: '1',
    chainId: EXPECTED_CHAIN_ID,
    type: '0x2',
  };
  const calls: Record<string, unknown[]> = {
    setLanguage: ['de'],
    setTheme: ['light'],
    getBalance: [{ address: active }],
    buildTransaction: [{ from: active, to: active, value: '1' }],
    requestSignature: [{ kind: 'transaction', tx }],
    unlock: [{ password: 'correct' }],
    getStatus: [],
    hasWallet: [],
    listWallets: [],
    setActiveWallet: [{ address: active }],
    createWallet: [{ password: 'correct' }],
    importWallet: [{ password: 'correct', hexSeed: '010000' + '01'.repeat(48) }],
    sendRawTransaction: [{ rawTx: '0x02' }],
    dappRequestAttention: [],
    openDesktopSettings: [],
    onLockStateChanged: [() => undefined],
    onDAppConnectUri: [() => undefined],
    onThemeChanged: [() => undefined],
    lock: [],
    removeWallet: [{ address: envelope('c').address }],
  };
  assert.deepEqual(
    Object.keys(api).sort(),
    [...Object.keys(calls), 'features', 'addressScheme', 'network', 'theme'].sort(),
  );
  for (const [name, args] of Object.entries(calls)) {
    const method: unknown = api[name];
    assert.equal(typeof method, 'function', name);
    if (typeof method !== 'function') throw new Error('missing wallet method');
    await Reflect.apply(method, api, args);
  }
  assert.deepEqual(
    [...invoked].sort(),
    Object.values(IPC).sort(),
    'every wallet handler exercised',
  );
  assert.deepEqual([...subscribed].sort(), [
    'wallet:dappConnectUri',
    'wallet:lockStateChanged',
    'wallet:themeChanged',
  ]);

  // The inventory includes ALL handlers under src/main. A new registration
  // location requires extending this test before the isolation gate passes.
  const reviewed = ['ipc.ts', 'settingsView.ts', 'unlockWindow.ts', 'storageMigration.ts'];
  for (const name of await readdir(new URL('../src/main/', import.meta.url))) {
    if (!name.endsWith('.ts') || reviewed.includes(name)) continue;
    assert.doesNotMatch(
      await readFile(new URL(`../src/main/${name}`, import.meta.url), 'utf8'),
      /ipcMain\s*\.\s*(?:handle|on)\s*\(/u,
    );
  }
  // The startup storage move registers one channel for its own helper windows,
  // and removes it before the wallet opens.
  const migration = await readFile(
    new URL('../src/main/storageMigration.ts', import.meta.url),
    'utf8',
  );
  assert.equal(migration.match(/ipcMain\s*\.\s*(?:handle|on)\s*\(/gu)?.length, 1);
  assert.match(migration, /ipcMain\.handle\(STORAGE_MIGRATION_CHANNEL,/u);
  assert.match(migration, /event\.sender !== helper\.webContents/u);
  assert.match(migration, /ipcMain\.removeHandler\(STORAGE_MIGRATION_CHANNEL\)/u);
  const nativeChannels = [...handlers.keys()].filter((channel) => !invoked.has(channel));
  assert.deepEqual(
    nativeChannels.sort(),
    [
      'settings:action',
      'settings:close',
      'settings:get',
      'settings:getLanguage',
      'settings:getTheme',
      'settings:removeWallet',
      'settings:set',
      'unlock:biometric',
      'unlock:getInfo',
      'unlock:getLanguage',
      'unlock:getTheme',
      'unlock:submit',
    ].sort(),
  );
  showSettingsView(deps);
  const settings = electron.webContents
    .getAllWebContents()
    .find((contents) => !contents.isDestroyed() && contents.getURL().includes('/settings/'));
  assert.ok(settings);
  const settingsEvent = eventFor(settings);
  const settingsInfo = await invoke('settings:get', settingsEvent);
  assert.ok(isRecord(settingsInfo) && isRecord(settingsInfo['settings']));
  assert.deepEqual(settingsInfo['settings'], { autolockMs: 900_000, biometricUnlock: true });
  for (const raw of [
    { unlockPhrase: 'Legacy value' },
    { autolockMs: 'soon' },
    { biometricUnlock: false, extra: true },
  ]) {
    await assert.rejects(invoke('settings:set', settingsEvent, raw), /invalid settings payload/);
    assert.deepEqual(await readSettingsFile(file), {
      v: 1,
      language: 'de',
      theme: 'light',
      autolockMs: 900_000,
    });
  }
  await invoke('settings:set', settingsEvent, {
    autolockMs: 60_000,
    biometricUnlock: false,
  });
  assert.equal(rearm.mock.callCount(), 1);
  assert.ok(deletion.mock.callCount() >= 2);
  await invoke('settings:set', settingsEvent, { biometricUnlock: true });
  showUnlockWindow(deps);
  const unlockWindow = electron.BrowserWindow.getAllWindows().find((window) => window !== win);
  assert.ok(unlockWindow);
  const unlockEvent = eventFor(unlockWindow.webContents);
  const info = await invoke('unlock:getInfo', unlockEvent);
  assert.ok(isRecord(info));
  assert.deepEqual(Object.keys(info).sort(), ['active', 'wallets']);
  for (const channel of nativeChannels) {
    for (const event of [
      walletEvent,
      { ...walletEvent, senderFrame: unlockEvent.senderFrame },
      { ...unlockEvent, senderFrame: null },
      settingsEvent,
    ]) {
      await assert.rejects(invoke(channel, event, { password: 'correct' }), /unauthorized/);
    }
  }
  assert.deepEqual(await invoke('unlock:submit', unlockEvent, { password: 'wrong' }), {
    ok: false,
    errorKey: 'unlock.incorrect',
  });
  assert.equal(win.isVisible(), false);
  // While the native lock screen owns the display, sensitive wallet IPC
  // lifecycle operations from the hidden renderer are refused.
  for (const [channel, payload] of [
    [IPC.UNLOCK, { password: 'correct' }],
    [IPC.REMOVE_WALLET, { address: envelope('a').address }],
    [IPC.SET_ACTIVE_WALLET, { address: envelope('a').address }],
    [IPC.CREATE_WALLET, { password: 'correct' }],
    [IPC.IMPORT_WALLET, { hexSeed: 'ab'.repeat(51), password: 'correct' }],
  ] as const) {
    await assert.rejects(invoke(channel, walletEvent, payload), /wallet is locked/, channel);
  }
  assert.deepEqual(
    await invoke('unlock:submit', unlockEvent, {
      password: 'correct',
      address: envelope('a').address,
    }),
    { ok: true },
  );
  assert.equal(win.isVisible(), true);
  assert.equal(unlockMock.mock.calls.at(-1)?.arguments[0].autolockMs, 60_000);
  showUnlockWindow(deps);
  const biometricWindow = electron.BrowserWindow.getAllWindows().find((window) => window !== win);
  assert.ok(biometricWindow);
  assert.deepEqual(await invoke('unlock:biometric', eventFor(biometricWindow.webContents), {}), {
    ok: true,
  });
  showUnlockWindow(deps);
  const closing = electron.BrowserWindow.getAllWindows().find((window) => window !== win);
  assert.ok(closing);
  const quit = t.mock.method(electron.app, 'quit', () => undefined);
  closing.close();
  assert.equal(quit.mock.callCount(), 1, 'closing a locked window exits');
});
