/**
 * The renderer build environment scripts/build-renderer.sh derives, printed by
 * its `--print-env` mode. The testnet values below are written out by hand and
 * equal what the script produced before network profiles existed (desktop
 * 1.4.8), so a testnet build bundles a byte-identical renderer configuration.
 * One value moved since: the explorer host is shorscan.com from desktop 1.4.11
 * on (zondscan.com before), in the explorer URLs and in connect-src. Two were
 * added: the contract of the Proof page and the token factory.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

const SCRIPT = resolve('scripts/build-renderer.sh');
const GENESIS = '0x880e3f8219e3973925460db9301c8a7c5a749ba112bf53d2cf147753d9a95aab5b9daea6da1e87e9d55ec622db2e98bf71b6728e1b8a65585d7a59b93785b1e7';
const QNS =
  'Q71D5194EaaBF33e753b9F5ae7375C9c77F063Ed0CB2908De65D0ba00354da0bf40403Eb0247A536760625Ca6AB9bBB58B875A72c8DCdB67FEDA2266580D05405';
const PROOF =
  'QBb0AEd05D273Bb217b555d43F7D1884559ADf47db3919e5DFc0Eb39E1ee27Bf892bd104500Fd1DD829cc7464A1C7f3fACF24218343B8F3b7dBFB051bB73C856A';
const FACTORY =
  'Qcfc5f3242cE7d413F308D4181fd45D441d535298d78fd2d26833c2650408f636B46590dc10D23221480eFac958705Ba6C266eEB16B5aeafA64202715Adc84424';

const csp = (backend: string): string =>
  `DESKTOP_CSP=default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://${backend} wss://${backend} https://qrlwallet.com wss://qrlwallet.com https://shorscan.com; img-src 'self' data: https://${backend}; media-src 'self' blob:; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; worker-src 'self'`;

/** The renderer environment for a default (production) build. */
const TESTNET_PRODUCTION = [
  'VITE_DESKTOP=1',
  'VITE_EXPLORER_URL_DEVELOPMENT=https://shorscan.com',
  'VITE_EXPLORER_URL_PRODUCTION=https://shorscan.com',
  'VITE_NODE_ENV=production',
  'VITE_RPC_URL_DEVELOPMENT=https://dev.qrlwallet.com/api/qrl-rpc',
  'VITE_RPC_URL_PRODUCTION=https://qrlwallet.com/api/qrl-rpc',
  'VITE_SERVER_URL_DEVELOPMENT=https://dev.qrlwallet.com/api',
  'VITE_SERVER_URL_PRODUCTION=https://qrlwallet.com/api',
  'VITE_V3_CHAIN_ID=0x7e7e',
  'VITE_V3_EXPLORER_URL=https://shorscan.com',
  `VITE_V3_FACTORY_ADDRESS=${FACTORY}`,
  `VITE_V3_GENESIS_HASH=${GENESIS}`,
  `VITE_V3_PROOF_ADDRESS=${PROOF}`,
  `VITE_V3_QNS_REGISTRY=${QNS}`,
  'VITE_V3_RPC_URL=https://qrlwallet.com/api/qrl-rpc/rc1',
  'VITE_V3_SERVER_URL=https://qrlwallet.com/api',
  'VITE_WALLET_PROFILE=v3-private',
  csp('qrlwallet.com'),
];

/** The renderer environment for a staging build. */
const TESTNET_DEVELOPMENT = TESTNET_PRODUCTION.map((line) => {
  if (line === 'VITE_NODE_ENV=production') return 'VITE_NODE_ENV=development';
  if (line.startsWith('VITE_V3_RPC_URL='))
    return 'VITE_V3_RPC_URL=https://dev.qrlwallet.com/api/qrl-rpc/rc1';
  if (line.startsWith('VITE_V3_SERVER_URL='))
    return 'VITE_V3_SERVER_URL=https://dev.qrlwallet.com/api';
  if (line.startsWith('DESKTOP_CSP=')) return csp('dev.qrlwallet.com');
  return line;
});

/** The caller's environment minus every VITE_* and QRL_* value. */
function scrubbedEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('VITE_') && !key.startsWith('QRL_')) env[key] = value;
  }
  return { ...env, ...extra };
}

function printEnv(script: string, extra: Record<string, string> = {}) {
  const result = spawnSync('bash', [script, '--print-env'], {
    encoding: 'utf8',
    env: scrubbedEnv(extra),
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    lines: result.stdout.split('\n').filter((line) => /^(?:VITE_|DESKTOP_CSP=)/.test(line)),
  };
}

test('the default testnet build keeps its renderer environment', () => {
  for (const extra of [{}, { QRL_NETWORK_PROFILE: '' }, { QRL_NETWORK_PROFILE: 'testnet' }]) {
    const result = printEnv(SCRIPT, extra);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.lines, TESTNET_PRODUCTION);
  }
});

test('a testnet staging build keeps its renderer environment', () => {
  const result = printEnv(SCRIPT, { VITE_NODE_ENV: 'development' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.lines, TESTNET_DEVELOPMENT);
});

test('an explicitly empty QNS registry still builds without name resolution', () => {
  const result = printEnv(SCRIPT, { VITE_V3_QNS_REGISTRY: '' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.lines,
    TESTNET_PRODUCTION.map((line) =>
      line.startsWith('VITE_V3_QNS_REGISTRY=') ? 'VITE_V3_QNS_REGISTRY=' : line,
    ),
  );
});

test('an exported QNS registry other than the table row refuses to build', () => {
  // The registry address of chain 3151909 holds the token factory on chain
  // 3151910 and on the RC1 Testnet.
  const old =
    'Qcfc5f3242cE7d413F308D4181fd45D441d535298d78fd2d26833c2650408f636B46590dc10D23221480eFac958705Ba6C266eEB16B5aeafA64202715Adc84424';
  const result = printEnv(SCRIPT, { VITE_V3_QNS_REGISTRY: old });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /VITE_V3_QNS_REGISTRY differs from the testnet row/);
  assert.deepEqual(result.lines, []);
});

for (const [name, address] of [
  ['VITE_V3_PROOF_ADDRESS', PROOF],
  ['VITE_V3_FACTORY_ADDRESS', FACTORY],
] as const) {
  test(`${name} is the table row or empty, and nothing else`, () => {
    assert.ok(TESTNET_PRODUCTION.includes(`${name}=${address}`));
    const without = printEnv(SCRIPT, { [name]: '' });
    assert.equal(without.status, 0, without.stderr);
    assert.deepEqual(
      without.lines,
      TESTNET_PRODUCTION.map((line) => (line.startsWith(`${name}=`) ? `${name}=` : line)),
    );

    const other = printEnv(SCRIPT, { [name]: QNS });
    assert.equal(other.status, 1);
    assert.match(other.stderr, new RegExp(`${name} differs from the testnet row`));
    assert.deepEqual(other.lines, []);
  });
}

test('a mainnet build without pinned identity refuses to build', () => {
  const result = printEnv(SCRIPT, { QRL_NETWORK_PROFILE: 'mainnet' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /mainnet network has no pinned chain id and genesis hash/);
  assert.deepEqual(result.lines, []);
});

test('an unknown network profile refuses to build', () => {
  const result = printEnv(SCRIPT, { QRL_NETWORK_PROFILE: 'mainnet-beta' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /QRL_NETWORK_PROFILE must be testnet or mainnet/);
  assert.deepEqual(result.lines, []);
});

test('renderer pins come from the network table alone', () => {
  for (const extra of [
    { VITE_MAINNET_CHAIN_ID: '0x1' },
    { VITE_MAINNET_GENESIS_HASH: `0x${'ab'.repeat(64)}` },
    { VITE_V3_NATIVE_NETWORK: 'mainnet' },
  ]) {
    const result = printEnv(SCRIPT, extra);
    assert.equal(result.status, 1, JSON.stringify(extra));
    assert.deepEqual(result.lines, []);
  }
});

/**
 * The mainnet branch, exercised with a pinned mainnet row. The fixture's
 * scripts/network-values.mjs feeds the real rendererNetworkValues a table whose
 * mainnet row carries test pins; the real table keeps its null pins.
 */
function pinnedMainnetFixture(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'myqrlwallet-renderer-env-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'scripts'));
  const script = join(root, 'scripts/build-renderer.sh');
  copyFileSync(SCRIPT, script);
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  const config = JSON.stringify(resolve('src/main/config.ts'));
  writeFileSync(
    join(root, 'scripts/network-values.mjs'),
    `import { NETWORKS, rendererNetworkValues } from ${config};
const table = { ...NETWORKS, mainnet: { ...NETWORKS.mainnet, chainId: 7, genesisHash: '0x${'ab'.repeat(64)}' } };
for (const [key, value] of rendererNetworkValues(process.env.QRL_NETWORK_PROFILE, table)) {
  process.stdout.write(key + '=' + value + '\\n');
}
`,
  );
  return script;
}

test('a pinned mainnet build lists only mainnet and keeps the testnet block', (t) => {
  const script = pinnedMainnetFixture(t);
  const result = printEnv(script, { QRL_NETWORK_PROFILE: 'mainnet' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.lines,
    [
      ...TESTNET_PRODUCTION.filter((line) => !line.startsWith('DESKTOP_CSP=')),
      'VITE_MAINNET_CHAIN_ID=0x7',
      'VITE_MAINNET_EXPLORER_URL=',
      'VITE_MAINNET_FACTORY_ADDRESS=',
      `VITE_MAINNET_GENESIS_HASH=0x${'ab'.repeat(64)}`,
      'VITE_MAINNET_PROOF_ADDRESS=',
      'VITE_MAINNET_QNS_REGISTRY=',
      'VITE_MAINNET_RPC_URL=https://qrlwallet.com/api/qrl-rpc/mainnet',
      'VITE_MAINNET_SERVER_URL=https://qrlwallet.com/api',
      'VITE_V3_NATIVE_NETWORK=mainnet',
    ]
      .sort()
      .concat(csp('qrlwallet.com')),
  );

  // The same fixture with the default profile is the unchanged testnet build.
  const testnet = printEnv(script);
  assert.equal(testnet.status, 0, testnet.stderr);
  assert.deepEqual(testnet.lines, TESTNET_PRODUCTION);

  // A staging mainnet build reaches the dev backend's mainnet proxy.
  const staging = printEnv(script, {
    QRL_NETWORK_PROFILE: 'mainnet',
    VITE_NODE_ENV: 'development',
  });
  assert.equal(staging.status, 0, staging.stderr);
  assert.ok(
    staging.lines.includes('VITE_MAINNET_RPC_URL=https://dev.qrlwallet.com/api/qrl-rpc/mainnet'),
  );
  assert.ok(staging.lines.includes('VITE_MAINNET_SERVER_URL=https://dev.qrlwallet.com/api'));
});

test('a mainnet build takes no contract that its table row does not name', (t) => {
  const script = pinnedMainnetFixture(t);
  for (const [name, address] of [
    ['VITE_MAINNET_QNS_REGISTRY', QNS],
    ['VITE_MAINNET_PROOF_ADDRESS', PROOF],
    ['VITE_MAINNET_FACTORY_ADDRESS', FACTORY],
  ] as const) {
    const other = printEnv(script, { QRL_NETWORK_PROFILE: 'mainnet', [name]: address });
    assert.equal(other.status, 1, name);
    assert.match(other.stderr, new RegExp(`${name} differs from the mainnet row`));
    assert.deepEqual(other.lines, []);
    const without = printEnv(script, { QRL_NETWORK_PROFILE: 'mainnet', [name]: '' });
    assert.equal(without.status, 0, without.stderr);
    assert.ok(without.lines.includes(`${name}=`));
  }
});

test('a mainnet explorer URL leaves the desktop CSP unchanged', (t) => {
  const script = pinnedMainnetFixture(t);
  const result = printEnv(script, {
    QRL_NETWORK_PROFILE: 'mainnet',
    VITE_MAINNET_EXPLORER_URL: 'https://mainnet.shorscan.com',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.lines.includes('VITE_MAINNET_EXPLORER_URL=https://mainnet.shorscan.com'));
  assert.equal(result.lines.at(-1), csp('qrlwallet.com'));
});
