/**
 * Build-time network profiles (src/main/config.ts NETWORKS).
 *
 * The testnet row must keep every value existing installs run on. The mainnet
 * row is dormant: with null pins it refuses to build and to start, and RPC and
 * signing refuse before any request. A pinned mainnet row is exercised through
 * an injected table, so the real table keeps its null pins.
 *
 * config.ts selects the build's network when it is imported, so the
 * selection cases run in fresh tsx children, like test/config.rpc.test.ts.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  NETWORKS,
  NetworkProfileError,
  migratesLegacyData,
  nativeNetworkCapability,
  networkBuildDefines,
  networkProfileName,
  rendererNetworkValues,
  resolveNetwork,
  selectNetwork,
  type NetworkProfileName,
  type NetworkTableEntry,
} from '../src/main/config';
import { startupNetwork } from '../src/main/startupNetwork';
import { isRecord } from '../src/shared/guards';

const TESTNET_GENESIS = '0x880e3f8219e3973925460db9301c8a7c5a749ba112bf53d2cf147753d9a95aab5b9daea6da1e87e9d55ec622db2e98bf71b6728e1b8a65585d7a59b93785b1e7';
const TESTNET_QNS =
  'Q71D5194EaaBF33e753b9F5ae7375C9c77F063Ed0CB2908De65D0ba00354da0bf40403Eb0247A536760625Ca6AB9bBB58B875A72c8DCdB67FEDA2266580D05405';
const TESTNET_PROOF =
  'QBb0AEd05D273Bb217b555d43F7D1884559ADf47db3919e5DFc0Eb39E1ee27Bf892bd104500Fd1DD829cc7464A1C7f3fACF24218343B8F3b7dBFB051bB73C856A';
const TESTNET_FACTORY =
  'Qcfc5f3242cE7d413F308D4181fd45D441d535298d78fd2d26833c2650408f636B46590dc10D23221480eFac958705Ba6C266eEB16B5aeafA64202715Adc84424';
const MAINNET_GENESIS = `0x${'ab'.repeat(64)}`;
const ADDRESS = `Q${'ab'.repeat(64)}`;

type Table = Readonly<Record<NetworkProfileName, NetworkTableEntry>>;

function withMainnet(changes: Partial<NetworkTableEntry>): Table {
  return { ...NETWORKS, mainnet: { ...NETWORKS.mainnet, ...changes } };
}

const PINNED_MAINNET = withMainnet({ chainId: 7, genesisHash: MAINNET_GENESIS });

test('the testnet row keeps the values every existing install runs on', () => {
  assert.deepEqual(NETWORKS.testnet, {
    networkProfile: 'v3-private',
    userDataDir: 'v3-private',
    chainId: 32382,
    genesisHash: TESTNET_GENESIS,
    rpcPath: 'rc1',
    rpcUrl: 'https://qrlwallet.com/api/qrl-rpc/rc1',
    rpcUrlSecondary: 'https://dev.qrlwallet.com/api/qrl-rpc/rc1',
    qnsRegistry: TESTNET_QNS,
    proofContract: TESTNET_PROOF,
    tokenFactory: TESTNET_FACTORY,
  });
  assert.ok(Object.isFrozen(NETWORKS) && Object.isFrozen(NETWORKS.testnet));
});

test('the mainnet row is dormant: no pins, the mainnet proxy, no failover, its own directory', () => {
  assert.deepEqual(NETWORKS.mainnet, {
    networkProfile: 'v3-mainnet',
    userDataDir: 'v3-mainnet',
    chainId: null,
    genesisHash: null,
    rpcPath: 'mainnet',
    rpcUrl: 'https://qrlwallet.com/api/qrl-rpc/mainnet',
    rpcUrlSecondary: null,
    qnsRegistry: '',
    proofContract: '',
    tokenFactory: '',
  });
  assert.ok(Object.isFrozen(NETWORKS.mainnet));
});

test('an unset or empty profile selects testnet and an unknown one is refused', () => {
  assert.equal(networkProfileName(undefined), 'testnet');
  assert.equal(networkProfileName(''), 'testnet');
  assert.equal(networkProfileName('testnet'), 'testnet');
  assert.equal(networkProfileName('mainnet'), 'mainnet');
  for (const value of ['Mainnet', ' testnet', 'v3-private', 'mainnet-beta', 1]) {
    assert.throws(() => networkProfileName(value), NetworkProfileError);
  }
});

test('the default build is testnet and advertises v3-private with the testnet pins', () => {
  const network = resolveNetwork(undefined);
  assert.equal(network.profile, 'testnet');
  assert.equal(network.userDataDir, 'v3-private');
  assert.deepEqual(nativeNetworkCapability(network), {
    networkProfile: 'v3-private',
    chainId: '0x7e7e',
    genesisHash: TESTNET_GENESIS,
  });
  assert.deepEqual(networkBuildDefines(undefined), {
    __QRL_NETWORK_PROFILE__: '"testnet"',
    __QRL_WALLET_NETWORK__: JSON.stringify({
      networkProfile: 'v3-private',
      chainId: '0x7e7e',
      genesisHash: TESTNET_GENESIS,
    }),
  });
  assert.deepEqual(networkBuildDefines('testnet'), networkBuildDefines(undefined));
});

test('a mainnet profile with null pins refuses to build', () => {
  const message = /mainnet network has no pinned chain id and genesis hash/;
  assert.throws(() => resolveNetwork('mainnet'), message);
  assert.throws(() => networkBuildDefines('mainnet'), message);
  assert.throws(() => rendererNetworkValues('mainnet'), message);
  assert.throws(() => resolveNetwork('mainnet'), NetworkProfileError);
});

test('a pinned mainnet row selects its own pins, capability profile and data directory', () => {
  const network = resolveNetwork('mainnet', PINNED_MAINNET);
  assert.equal(network.profile, 'mainnet');
  assert.equal(network.chainId, 7);
  assert.equal(network.genesisHash, MAINNET_GENESIS);
  assert.equal(network.userDataDir, 'v3-mainnet');
  assert.equal(network.rpcUrl, 'https://qrlwallet.com/api/qrl-rpc/mainnet');
  assert.equal(network.rpcUrlSecondary, null);
  assert.deepEqual(nativeNetworkCapability(network), {
    networkProfile: 'v3-mainnet',
    chainId: '0x7',
    genesisHash: MAINNET_GENESIS,
  });
  // The testnet row of the same table is untouched.
  assert.equal(resolveNetwork('testnet', PINNED_MAINNET).userDataDir, 'v3-private');
  assert.deepEqual(rendererNetworkValues('mainnet', PINNED_MAINNET), [
    ['NETWORK_PROFILE', 'mainnet'],
    ['TESTNET_CHAIN_ID', '0x7e7e'],
    ['TESTNET_GENESIS_HASH', TESTNET_GENESIS],
    ['TESTNET_RPC_PATH', 'rc1'],
    ['TESTNET_QNS_REGISTRY', TESTNET_QNS],
    ['TESTNET_PROOF_ADDRESS', TESTNET_PROOF],
    ['TESTNET_FACTORY_ADDRESS', TESTNET_FACTORY],
    ['MAINNET_CHAIN_ID', '0x7'],
    ['MAINNET_GENESIS_HASH', MAINNET_GENESIS],
    ['MAINNET_RPC_PATH', 'mainnet'],
    ['MAINNET_QNS_REGISTRY', ''],
    ['MAINNET_PROOF_ADDRESS', ''],
    ['MAINNET_FACTORY_ADDRESS', ''],
  ]);
  assert.deepEqual(rendererNetworkValues(undefined, PINNED_MAINNET), [
    ['NETWORK_PROFILE', 'testnet'],
    ['TESTNET_CHAIN_ID', '0x7e7e'],
    ['TESTNET_GENESIS_HASH', TESTNET_GENESIS],
    ['TESTNET_RPC_PATH', 'rc1'],
    ['TESTNET_QNS_REGISTRY', TESTNET_QNS],
    ['TESTNET_PROOF_ADDRESS', TESTNET_PROOF],
    ['TESTNET_FACTORY_ADDRESS', TESTNET_FACTORY],
  ]);
});

test('a mainnet identity must be complete, well formed and differ from testnet', () => {
  const refused: [string, Table, RegExp][] = [
    ['chain id alone', withMainnet({ chainId: 7 }), /needs both a chain id and a genesis hash/],
    [
      'genesis alone',
      withMainnet({ genesisHash: MAINNET_GENESIS }),
      /needs both a chain id and a genesis hash/,
    ],
    [
      'testnet chain id',
      withMainnet({ chainId: 32382, genesisHash: MAINNET_GENESIS }),
      /identity must differ from testnet/,
    ],
    [
      'testnet genesis',
      withMainnet({ chainId: 7, genesisHash: TESTNET_GENESIS }),
      /identity must differ from testnet/,
    ],
    ['zero chain id', withMainnet({ chainId: 0, genesisHash: MAINNET_GENESIS }), /positive/],
    [
      'fractional chain id',
      withMainnet({ chainId: 1.5, genesisHash: MAINNET_GENESIS }),
      /positive/,
    ],
    [
      'uppercase genesis',
      withMainnet({ chainId: 7, genesisHash: MAINNET_GENESIS.toUpperCase() }),
      /genesis hash/,
    ],
    ['short genesis', withMainnet({ chainId: 7, genesisHash: '0xab' }), /genesis hash/],
    [
      'testnet endpoint',
      withMainnet({
        chainId: 7,
        genesisHash: MAINNET_GENESIS,
        rpcPath: 'rc1',
        rpcUrl: 'https://qrlwallet.com/api/qrl-rpc/rc1',
      }),
      /RPC endpoints must differ from testnet/,
    ],
    [
      'testnet failover endpoint',
      withMainnet({
        chainId: 7,
        genesisHash: MAINNET_GENESIS,
        rpcUrlSecondary: 'https://dev.qrlwallet.com/api/qrl-rpc/rc1',
      }),
      /RPC endpoints must differ from testnet/,
    ],
    [
      'endpoint outside its path',
      withMainnet({ chainId: 7, genesisHash: MAINNET_GENESIS, rpcUrl: 'https://rpc.example/' }),
      /must end with \/mainnet/,
    ],
    [
      'shared data directory',
      withMainnet({ chainId: 7, genesisHash: MAINNET_GENESIS, userDataDir: 'v3-private' }),
      /data directory must differ from testnet/,
    ],
    [
      'testnet capability profile',
      withMainnet({ chainId: 7, genesisHash: MAINNET_GENESIS, networkProfile: 'v3-private' }),
      /data directory must differ from testnet/,
    ],
    [
      'malformed QNS registry',
      withMainnet({ chainId: 7, genesisHash: MAINNET_GENESIS, qnsRegistry: '0x1234' }),
      /QNS registry/,
    ],
    [
      'malformed proof contract',
      withMainnet({ chainId: 7, genesisHash: MAINNET_GENESIS, proofContract: '0x1234' }),
      /proof contract/,
    ],
    [
      'malformed token factory',
      withMainnet({ chainId: 7, genesisHash: MAINNET_GENESIS, tokenFactory: '0x1234' }),
      /token factory/,
    ],
  ];
  for (const [name, table, message] of refused) {
    assert.throws(() => resolveNetwork('mainnet', table), message, name);
    assert.throws(() => resolveNetwork('mainnet', table), NetworkProfileError, name);
  }
});

test('a typo in the dormant mainnet row cannot stop a testnet build', () => {
  const typos: [string, Partial<NetworkTableEntry>][] = [
    ['testnet data directory', { userDataDir: 'v3-private' }],
    ['testnet capability profile', { networkProfile: 'v3-private' }],
    [
      'testnet endpoint',
      { rpcPath: 'rc1', rpcUrl: 'https://qrlwallet.com/api/qrl-rpc/rc1' },
    ],
    [
      'testnet failover endpoint',
      { rpcUrlSecondary: 'https://dev.qrlwallet.com/api/qrl-rpc/rc1' },
    ],
    ['malformed QNS registry', { qnsRegistry: '0x1234' }],
    ['malformed proof contract', { proofContract: '0x1234' }],
    ['malformed token factory', { tokenFactory: '0x1234' }],
    ['endpoint outside its path', { rpcUrl: 'https://rpc.example/' }],
  ];
  const testnet = resolveNetwork('testnet');
  for (const [name, typo] of typos) {
    // Dormant: the testnet build resolves and bakes the same renderer values.
    const dormant = withMainnet(typo);
    assert.deepEqual(resolveNetwork('testnet', dormant), testnet, name);
    assert.deepEqual(
      rendererNetworkValues('testnet', dormant),
      rendererNetworkValues('testnet'),
      name,
    );
    assert.throws(() => resolveNetwork('mainnet', dormant), NetworkProfileError, name);
  }
  // Once the mainnet row is pinned, a collision with testnet stops both builds.
  for (const [name, typo] of typos.slice(0, 4)) {
    const pinned = withMainnet({ chainId: 7, genesisHash: MAINNET_GENESIS, ...typo });
    assert.throws(() => resolveNetwork('testnet', pinned), /must differ from mainnet/, name);
    assert.throws(() => resolveNetwork('mainnet', pinned), /must differ from testnet/, name);
  }
});

test('selectNetwork returns the pinned network or the reason the profile cannot run', () => {
  const testnet = selectNetwork('testnet');
  assert.equal(testnet.error, null);
  assert.ok(testnet.network);
  assert.equal(testnet.network.chainId, 32382);
  assert.equal(testnet.network.genesisHash, TESTNET_GENESIS);

  const pinned = selectNetwork('mainnet', PINNED_MAINNET);
  assert.equal(pinned.error, null);
  assert.ok(pinned.network);
  assert.equal(pinned.network.profile, 'mainnet');
  assert.equal(pinned.network.chainId, 7);
  assert.equal(pinned.network.genesisHash, MAINNET_GENESIS);

  assert.deepEqual(selectNetwork('mainnet'), {
    network: null,
    error:
      'The mainnet network has no pinned chain id and genesis hash yet, so this build cannot run on it.',
  });
  assert.deepEqual(selectNetwork('mainnet-beta', PINNED_MAINNET), {
    network: null,
    error: 'QRL_NETWORK_PROFILE must be testnet or mainnet',
  });
});

const CONFIG = JSON.stringify(new URL('../src/main/config.ts', import.meta.url).href);
const RPC = JSON.stringify(new URL('../src/main/rpc.ts', import.meta.url).href);
const SIGNATURE = JSON.stringify(new URL('../src/main/signatureRequest.ts', import.meta.url).href);

/** Runs `body` as a module in a fresh tsx child and parses the JSON it prints. */
function inChild(profile: string | undefined, body: string): Record<string, unknown> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['QRL_NETWORK_PROFILE'];
  delete env['QRL_RPC_URL'];
  delete env['QRL_RPC_URL_SECONDARY'];
  if (profile !== undefined) env['QRL_NETWORK_PROFILE'] = profile;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module'], {
    input: body,
    encoding: 'utf8',
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed: unknown = JSON.parse(result.stdout);
  assert.ok(isRecord(parsed));
  return parsed;
}

const SELECTION = `const c = await import(${CONFIG});
let network = null;
let refused = null;
try {
  const n = c.pinnedNetwork();
  network = { profile: n.profile, userDataDir: n.userDataDir, networkProfile: n.networkProfile, chainId: n.chainId, genesisHash: n.genesisHash };
} catch (err) {
  refused = err instanceof c.NetworkProfileError ? err.message : 'unexpected ' + String(err);
}
process.stdout.write(JSON.stringify({ network, refused, primary: c.RPC_URL, secondary: c.RPC_URL_SECONDARY ?? null }));`;

test('the default build keeps the testnet pins and the v3-private data directory', () => {
  for (const profile of [undefined, '', 'testnet']) {
    assert.deepEqual(inChild(profile, SELECTION), {
      network: {
        profile: 'testnet',
        userDataDir: 'v3-private',
        networkProfile: 'v3-private',
        chainId: 32382,
        genesisHash: TESTNET_GENESIS,
      },
      refused: null,
      primary: 'https://qrlwallet.com/api/qrl-rpc/rc1',
      secondary: 'https://dev.qrlwallet.com/api/qrl-rpc/rc1',
    });
  }
});

test('an unpinned mainnet build loads its configuration but has no network to run on', () => {
  assert.deepEqual(inChild('mainnet', SELECTION), {
    network: null,
    refused:
      'The mainnet network has no pinned chain id and genesis hash yet, so this build cannot run on it.',
    primary: 'https://qrlwallet.com/api/qrl-rpc/mainnet',
    secondary: null,
  });
  const unknown = inChild('mainnet-beta', SELECTION);
  assert.equal(unknown['network'], null);
  assert.equal(unknown['refused'], 'QRL_NETWORK_PROFILE must be testnet or mainnet');
});

test('the build-time profile wins over the launch environment', () => {
  const defined = (profile: string): string =>
    `globalThis.__QRL_NETWORK_PROFILE__ = ${JSON.stringify(profile)};\n${SELECTION}`;
  const testnet = inChild('mainnet', defined('testnet'));
  assert.ok(isRecord(testnet['network']));
  assert.equal(testnet['network']['profile'], 'testnet');
  assert.equal(testnet['network']['userDataDir'], 'v3-private');
  const mainnet = inChild('testnet', defined('mainnet'));
  assert.equal(mainnet['network'], null);
  assert.match(String(mainnet['refused']), /no pinned chain id and genesis hash/);
});

test('an unpinned mainnet build refuses RPC and signing before any request', () => {
  const result = inChild(
    'mainnet',
    `const c = await import(${CONFIG});
let fetches = 0;
globalThis.fetch = () => {
  fetches += 1;
  return Promise.reject(new Error('unexpected network access'));
};
const rpc = await import(${RPC});
const outcome = async (call) => {
  try {
    await call();
    return 'completed';
  } catch (err) {
    return err instanceof c.NetworkProfileError ? 'refused' : 'unexpected ' + String(err);
  }
};
const rpcCalls = [
  await outcome(() => rpc.getBalance(${JSON.stringify(ADDRESS)})),
  await outcome(() => rpc.getChainId()),
  await outcome(() => rpc.sendRawTransaction('0x02')),
];
const { signWithConfirmation } = await import(${SIGNATURE});
const steps = [];
const signing = await outcome(() =>
  signWithConfirmation(
    { kind: 'message', signer: ${JSON.stringify(ADDRESS)}, messageHex: '0x6869' },
    {
      signer: {
        status: async () => {
          steps.push('status');
          return { unlocked: true, address: ${JSON.stringify(ADDRESS)}, unlockExpiresAt: null };
        },
        sign: async () => {
          steps.push('sign');
          return {};
        },
      },
      confirm: async () => {
        steps.push('confirm');
        return true;
      },
    },
  ),
);
process.stdout.write(JSON.stringify({ rpcCalls, fetches, signing, steps }));`,
  );
  assert.deepEqual(result, {
    rpcCalls: ['refused', 'refused', 'refused'],
    fetches: 0,
    signing: 'refused',
    steps: [],
  });
});

/** Signs a message offline and prints the chain id the signer and the confirmation receive. */
const SIGN_MESSAGE = `const { signWithConfirmation } = await import(${SIGNATURE});
globalThis.fetch = () => Promise.reject(new Error('offline signing reached the network'));
const seen = {};
await signWithConfirmation(
  { kind: 'message', signer: ${JSON.stringify(ADDRESS)}, messageHex: '0x6869' },
  {
    signer: {
      status: async () => ({ unlocked: true, address: ${JSON.stringify(ADDRESS)}, unlockExpiresAt: null }),
      sign: async (_request, chainId) => {
        seen.signerChainId = chainId;
        return {};
      },
    },
    confirm: async (_request, context) => {
      seen.confirmChainId = context.connectedChainId;
      return true;
    },
  },
);
process.stdout.write(JSON.stringify(seen));`;

test('signer pins follow the selected profile', () => {
  assert.deepEqual(inChild('testnet', SIGN_MESSAGE), {
    signerChainId: 32382,
    confirmChainId: 32382,
  });
  // A pinned mainnet row (test/pinnedMainnetLoader.mjs injects one through
  // selectNetwork) reaches the signer and the confirmation with its own chain id.
  const loader = JSON.stringify(new URL('./pinnedMainnetLoader.mjs', import.meta.url).href);
  assert.deepEqual(
    inChild(
      'mainnet',
      `import { register } from 'node:module';\nregister(${loader});\n${SIGN_MESSAGE}`,
    ),
    { signerChainId: 7, confirmChainId: 7 },
  );
});

test('startup refuses an unpinned network with an error box and exit code 1', () => {
  const calls: string[] = [];
  const refusal = {
    showErrorBox: (title: string, content: string) => calls.push(`box:${title}:${content}`),
    exit: (code: number) => calls.push(`exit:${String(code)}`),
    log: (message: string) => calls.push(`log:${message}`),
    title: 'MyQRLWallet failed to start',
  };
  const message = 'The mainnet network has no pinned chain id and genesis hash yet.';
  assert.throws(
    () =>
      startupNetwork(() => {
        throw new NetworkProfileError(message);
      }, refusal),
    NetworkProfileError,
  );
  assert.deepEqual(calls, [
    `log:[boot] refused to start: ${message}`,
    `box:MyQRLWallet failed to start:${message}`,
    'exit:1',
  ]);

  calls.length = 0;
  const testnet = resolveNetwork('testnet');
  assert.equal(
    startupNetwork(() => testnet, refusal),
    testnet,
  );
  assert.deepEqual(calls, []);
});

test('main checks the network before anything it registers, creates or starts', async () => {
  const source = await readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  const gate = source.indexOf('const NETWORK = startupNetwork(pinnedNetwork,');
  assert.ok(gate > 0, 'index.ts gates startup on the pinned network');
  for (const later of [
    'protocol.registerSchemesAsPrivileged(',
    'new SignerBridge(',
    'new DappUriIngress(',
    "app.setName('MyQRLWallet')",
    'mkdirSync(currentUserData',
    "app.setPath('userData'",
    'app.requestSingleInstanceLock()',
    'registerQrlconnectProtocol();',
    '.whenReady()',
  ]) {
    const at = source.indexOf(later);
    assert.ok(at > gate, `${later} runs after the network gate`);
  }
  // The only statements above the gate are imports.
  const preamble = source
    .slice(0, gate)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(preamble.replace(/^import[\s\S]*?;$/gm, ''), /\S/);
  // The data directory is the table's, so testnet keeps v3-private.
  assert.match(source, /path\.join\(legacyUserData, NETWORK\.userDataDir\)/);
  assert.doesNotMatch(source, /'v3-private'/);
});

test('only a testnet build detects and migrates data from earlier releases', async () => {
  assert.equal(migratesLegacyData(resolveNetwork('testnet')), true);
  assert.equal(migratesLegacyData(resolveNetwork('testnet', PINNED_MAINNET)), true);
  assert.equal(migratesLegacyData(resolveNetwork('mainnet', PINNED_MAINNET)), false);

  // index.ts reaches the pre-v3 notice check, the file-origin storage copy and
  // the single-wallet seed migration only behind that predicate.
  const source = await readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  assert.match(source, /^const LEGACY_DATA = migratesLegacyData\(NETWORK\);$/m);
  assert.match(
    source,
    /async function shouldShowLegacyDataNotice\(\): Promise<boolean> \{\n {2}if \(!LEGACY_DATA\) return false;\n/,
  );
  const gated = /\n {4}if \(LEGACY_DATA\) \{\n([\s\S]*?)\n {4}\}\n/.exec(source)?.[1];
  assert.ok(gated, 'index.ts gates the legacy migrations on LEGACY_DATA');
  assert.match(gated, /^ {6}if \(!devUrl\) await migrateWalletStorage\(allowStorageHelper\);$/m);
  assert.match(gated, /^ {6}await migrateLegacySeed\(\);$/m);
  const calls = source.replace(/^import[\s\S]*?;$/gm, '');
  for (const call of ['hasLegacyWalletData(', 'migrateWalletStorage(', 'migrateLegacySeed(']) {
    assert.equal(calls.split(call).length - 1, 1, `${call} has one call site`);
  }
});

test('electron-vite refuses an unpinned mainnet build before building anything', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const result = spawnSync(
    process.execPath,
    ['node_modules/electron-vite/bin/electron-vite.js', 'build'],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, QRL_NETWORK_PROFILE: 'mainnet' },
      timeout: 120_000,
    },
  );
  assert.equal(result.status, 1);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /mainnet network has no pinned chain id and genesis hash/);
  assert.doesNotMatch(output, /building/i);
});
