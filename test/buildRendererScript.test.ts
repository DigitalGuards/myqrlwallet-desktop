import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

const SOURCE_SCRIPT = resolve('scripts/build-renderer.sh');

/** The meta policy dev ships for the default production and staging builds, byte for byte. */
const defaultCsp = (backend: string): string =>
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://${backend} wss://${backend} https://qrlwallet.com wss://qrlwallet.com https://shorscan.com; img-src 'self' data: https://${backend}; media-src 'self' blob:; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; worker-src 'self'`;
const DEFAULT_PRODUCTION_CSP = defaultCsp('qrlwallet.com');
const DEFAULT_STAGING_CSP = defaultCsp('dev.qrlwallet.com');

function policyDirectives(policy: string): Map<string, string[]> {
  return new Map(
    policy.split(';').map((directive) => {
      const [name, ...sources] = directive.trim().split(/\s+/);
      assert.ok(name);
      return [name, [...new Set(sources)].sort()];
    }),
  );
}

function runtimePolicy(env: NodeJS.ProcessEnv, connect: string[]): string {
  const security = new URL('../src/main/security.ts', import.meta.url).href;
  const loader = new URL('./electronMockLoader.mjs', import.meta.url).href;
  return execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module'], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    input: `import { register } from 'node:module';
register(${JSON.stringify(loader)});
const { buildContentSecurityPolicy } = await import(${JSON.stringify(security)});
process.stdout.write(buildContentSecurityPolicy(${JSON.stringify(connect)}));`,
  });
}

function makeFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'myqrlwallet-renderer-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const desktopDir = join(root, 'myqrlwallet-desktop');
  const scriptPath = join(desktopDir, 'scripts', 'build-renderer.sh');
  mkdirSync(dirname(scriptPath), { recursive: true });
  copyFileSync(SOURCE_SCRIPT, scriptPath);
  mkdirSync(join(desktopDir, 'src/migration'), { recursive: true });
  copyFileSync(resolve('src/migration/index.html'), join(desktopDir, 'src/migration/index.html'));
  // The script reads the network table through scripts/network-values.mjs,
  // which runs src/main/config.ts under tsx.
  copyFileSync(
    resolve('scripts/network-values.mjs'),
    join(desktopDir, 'scripts/network-values.mjs'),
  );
  mkdirSync(join(desktopDir, 'src/main'), { recursive: true });
  copyFileSync(resolve('src/main/config.ts'), join(desktopDir, 'src/main/config.ts'));
  symlinkSync(resolve('node_modules'), join(desktopDir, 'node_modules'), 'dir');
  chmodSync(scriptPath, 0o755);

  return {
    root,
    desktopDir,
    frontendDir: join(root, 'myqrlwallet-frontend'),
    scriptPath,
  };
}

function writeMockNpm(binDir: string, includeCsp = true) {
  const npmPath = join(binDir, 'npm');
  const html = includeCsp
    ? `<!doctype html>
<html>
  <head>
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src *"
    />
  </head>
  <body><main>renderer</main></body>
</html>`
    : '<!doctype html><html><head></head><body><main>renderer</main></body></html>';
  writeFileSync(
    npmPath,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$NPM_CALL_LOG"
if [[ "$3" == "run" && "$4" == "build" ]]; then
  if [[ -n "\${NPM_ENV_LOG:-}" ]]; then
    printf '%s\\n' "$VITE_SERVER_URL_PRODUCTION" "$VITE_SERVER_URL_DEVELOPMENT" > "$NPM_ENV_LOG"
  fi
  if [[ -n "\${NPM_QNS_LOG:-}" ]]; then
    printf '%s\\n' "\${VITE_V3_QNS_REGISTRY-unset}" > "$NPM_QNS_LOG"
  fi
  mkdir -p "$2/dist"
  printf '%s\\n' '${html}' > "$2/dist/index.html"
  if [[ -n "\${MOCK_RENDERER_JS:-}" ]]; then
    mkdir -p "$2/dist/assets"
    printf '%s\\n' "$MOCK_RENDERER_JS" > "$2/dist/assets/index.js"
  fi
fi
`,
    { mode: 0o755 },
  );
}

function runScript(scriptPath: string, binDir?: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const path = binDir ? `${binDir}:${process.env.PATH ?? ''}` : process.env.PATH;
  return spawnSync('bash', [scriptPath], {
    encoding: 'utf8',
    env: { ...process.env, QRL_FRONTEND_DIR: '', ...extraEnv, PATH: path },
  });
}

test('renderer build accepts an explicit source snapshot for isolated worktrees', (t) => {
  const fixture = makeFixture(t);
  const frontendDir = join(fixture.desktopDir, 'frontend-snapshot');
  const binDir = join(fixture.root, 'bin');
  const callLog = join(fixture.root, 'npm-calls.log');
  mkdirSync(frontendDir, { recursive: true });
  mkdirSync(binDir);
  writeFileSync(join(frontendDir, 'package-lock.json'), '{}\n');
  writeMockNpm(binDir);
  const result = runScript(fixture.scriptPath, binDir, {
    QRL_FRONTEND_DIR: frontendDir,
    NPM_CALL_LOG: callLog,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(callLog, 'utf8').trim().split('\n'), [
    `--prefix ${frontendDir} ci`,
    `--prefix ${frontendDir} run build`,
  ]);
  assert.match(
    readFileSync(join(fixture.desktopDir, 'out/renderer/index.html'), 'utf8'),
    /<main>renderer<\/main>/,
  );
});

test('renderer build fails when the frontend source is absent', (t) => {
  const fixture = makeFixture(t);
  const result = runScript(fixture.scriptPath);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ERROR: frontend not found/);
});

test('renderer build requires a frontend lockfile', (t) => {
  const fixture = makeFixture(t);
  mkdirSync(fixture.frontendDir, { recursive: true });

  const result = runScript(fixture.scriptPath);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ERROR: frontend lockfile not found/);
});

test('renderer build always installs from the lock and stages index.html', (t) => {
  const fixture = makeFixture(t);
  const binDir = join(fixture.root, 'bin');
  const callLog = join(fixture.root, 'npm-calls.log');
  mkdirSync(join(fixture.frontendDir, 'node_modules'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
  writeMockNpm(binDir);

  const result = runScript(fixture.scriptPath, binDir, { NPM_CALL_LOG: callLog });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(callLog, 'utf8').trim().split('\n'), [
    `--prefix ${fixture.frontendDir} ci`,
    `--prefix ${fixture.frontendDir} run build`,
  ]);
  const rendererHtml = readFileSync(
    join(fixture.desktopDir, 'out', 'renderer', 'index.html'),
    'utf8',
  );
  assert.match(rendererHtml, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.doesNotMatch(rendererHtml, /default-src \*/);
  assert.equal(rendererHtml.match(/http-equiv="Content-Security-Policy"/g)?.length, 1);
});

test('renderer build inserts the desktop CSP when the frontend meta tag is absent', (t) => {
  const fixture = makeFixture(t);
  const binDir = join(fixture.root, 'bin');
  const callLog = join(fixture.root, 'npm-calls.log');
  mkdirSync(fixture.frontendDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
  writeMockNpm(binDir, false);

  const result = runScript(fixture.scriptPath, binDir, { NPM_CALL_LOG: callLog });

  assert.equal(result.status, 0, result.stderr);
  const rendererHtml = readFileSync(
    join(fixture.desktopDir, 'out', 'renderer', 'index.html'),
    'utf8',
  );
  assert.match(rendererHtml, /<head>\s*<meta http-equiv="Content-Security-Policy"/);
  assert.match(rendererHtml, /script-src 'self' 'wasm-unsafe-eval'/);
});

for (const mode of ['production', 'development'] as const) {
  for (const hosts of ['default', 'custom', 'loopback'] as const) {
    const custom = hosts === 'custom';
    test(`renderer ${mode} CSP matches the response policy (${hosts} hosts)`, (t) => {
      const fixture = makeFixture(t);
      const binDir = join(fixture.root, 'bin');
      mkdirSync(fixture.frontendDir, { recursive: true });
      mkdirSync(binDir);
      writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
      writeMockNpm(binDir);
      const env = {
        VITE_NODE_ENV: mode,
        VITE_SERVER_URL_PRODUCTION: custom
          ? 'https://wallet.example/custom-api'
          : hosts === 'loopback'
            ? 'http://127.0.0.1:3000/api'
            : '',
        VITE_SERVER_URL_DEVELOPMENT: custom
          ? 'https://staging.example/custom-api'
          : hosts === 'loopback'
            ? 'http://localhost:3001/api'
            : '',
        VITE_EXPLORER_URL_PRODUCTION: custom ? 'https://explorer.example' : '',
        VITE_EXPLORER_URL_DEVELOPMENT: custom ? 'https://explorer.example' : '',
        NPM_CALL_LOG: join(fixture.root, 'npm-calls.log'),
      };
      const result = runScript(fixture.scriptPath, binDir, env);
      assert.equal(result.status, 0, result.stderr);
      const html = readFileSync(join(fixture.desktopDir, 'out/renderer/index.html'), 'utf8');
      const meta = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
      assert.ok(meta);
      const metaDirectives = policyDirectives(meta);
      // RPC failover and development/HMR origins are main-only existing
      // connect-src additions. Compare identical inputs for the full policy.
      const connect = metaDirectives.get('connect-src')?.filter((source) => source !== "'self'");
      assert.ok(connect);
      const headerDirectives = policyDirectives(runtimePolicy(env, connect));
      assert.deepEqual(headerDirectives.get('frame-ancestors'), ["'none'"]);
      headerDirectives.delete('frame-ancestors'); // Unsupported in meta policies.
      assert.deepEqual(headerDirectives, metaDirectives);
      const backend = {
        default: { production: 'https://qrlwallet.com', development: 'https://dev.qrlwallet.com' },
        custom: { production: 'https://wallet.example', development: 'https://staging.example' },
        // src/main/config.ts rendererServerOrigin() keeps the server's own scheme.
        loopback: { production: 'http://127.0.0.1:3000', development: 'http://localhost:3001' },
      }[hosts][mode];
      assert.deepEqual(metaDirectives.get('img-src'), ["'self'", 'data:', backend]);
      // The server's websocket origin follows its scheme: wss for https, ws for http.
      assert.ok(
        metaDirectives.get('connect-src')?.includes(backend.replace(/^http/, 'ws')),
        `connect-src names ${backend.replace(/^http/, 'ws')}`,
      );
      if (hosts === 'default') {
        assert.equal(meta, mode === 'production' ? DEFAULT_PRODUCTION_CSP : DEFAULT_STAGING_CSP);
      }
      assert.deepEqual(metaDirectives.get('worker-src'), ["'self'"]);
      assert.match(html, /http-equiv="X-DNS-Prefetch-Control" content="off"/);
      assert.deepEqual(
        [...metaDirectives.keys()],
        [
          'default-src',
          'script-src',
          'style-src',
          'connect-src',
          'img-src',
          'media-src',
          'font-src',
          'object-src',
          'base-uri',
          'form-action',
          'worker-src',
        ],
      );
      for (const [directive, sources] of Object.entries({
        'default-src': ["'self'"],
        'script-src': ["'self'", "'wasm-unsafe-eval'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        'media-src': ["'self'", 'blob:'],
        'font-src': ["'self'", 'data:'],
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
      }))
        assert.deepEqual(metaDirectives.get(directive), sources);
    });
  }

  test(`renderer ${mode} build supplies API bases and preserves overrides`, (t) => {
    const fixture = makeFixture(t);
    const binDir = join(fixture.root, 'bin');
    const callLog = join(fixture.root, 'npm-calls.log');
    const envLog = join(fixture.root, 'npm-env.log');
    mkdirSync(fixture.frontendDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
    writeMockNpm(binDir);

    const env = {
      NPM_CALL_LOG: callLog,
      NPM_ENV_LOG: envLog,
      VITE_NODE_ENV: mode,
      VITE_SERVER_URL_PRODUCTION: '',
      VITE_SERVER_URL_DEVELOPMENT: '',
    };
    const defaults = runScript(fixture.scriptPath, binDir, env);
    assert.equal(defaults.status, 0, defaults.stderr);
    assert.deepEqual(readFileSync(envLog, 'utf8').trim().split('\n'), [
      'https://qrlwallet.com/api',
      'https://dev.qrlwallet.com/api',
    ]);

    const overridden = runScript(fixture.scriptPath, binDir, {
      ...env,
      VITE_SERVER_URL_PRODUCTION: 'https://wallet.example/custom-api',
      VITE_SERVER_URL_DEVELOPMENT: 'https://staging.example/custom-api',
    });
    assert.equal(overridden.status, 0, overridden.stderr);
    assert.deepEqual(readFileSync(envLog, 'utf8').trim().split('\n'), [
      'https://wallet.example/custom-api',
      'https://staging.example/custom-api',
    ]);
  });
}

test('renderer build resolves QNS names unless the registry is set empty', (t) => {
  const fixture = makeFixture(t);
  const binDir = join(fixture.root, 'bin');
  const qnsLog = join(fixture.root, 'npm-qns.log');
  mkdirSync(fixture.frontendDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
  writeMockNpm(binDir);
  const env = { NPM_CALL_LOG: join(fixture.root, 'npm-calls.log'), NPM_QNS_LOG: qnsLog };

  const defaults = runScript(fixture.scriptPath, binDir, env);
  assert.equal(defaults.status, 0, defaults.stderr);
  assert.match(readFileSync(qnsLog, 'utf8').trim(), /^Q[0-9a-fA-F]{128}$/);

  const disabled = runScript(fixture.scriptPath, binDir, { ...env, VITE_V3_QNS_REGISTRY: '' });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(readFileSync(qnsLog, 'utf8').trim(), '');
});

test('renderer build fails when copying does not stage index.html', (t) => {
  const fixture = makeFixture(t);
  const binDir = join(fixture.root, 'bin');
  const callLog = join(fixture.root, 'npm-calls.log');
  mkdirSync(fixture.frontendDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
  writeMockNpm(binDir);
  writeFileSync(join(binDir, 'cp'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

  const result = runScript(fixture.scriptPath, binDir, { NPM_CALL_LOG: callLog });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ERROR: staged renderer entrypoint missing or empty/);
});

test('a mainnet build without pinned identity stops before installing anything', (t) => {
  const fixture = makeFixture(t);
  const binDir = join(fixture.root, 'bin');
  const callLog = join(fixture.root, 'npm-calls.log');
  mkdirSync(fixture.frontendDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
  writeMockNpm(binDir);

  const result = runScript(fixture.scriptPath, binDir, {
    NPM_CALL_LOG: callLog,
    QRL_NETWORK_PROFILE: 'mainnet',
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /mainnet network has no pinned chain id and genesis hash/);
  assert.equal(existsSync(callLog), false, 'npm never ran');
  assert.equal(existsSync(join(fixture.desktopDir, 'out')), false, 'nothing staged');
});

const MAINNET_GENESIS = `0x${'ab'.repeat(64)}`;
const TESTNET_GENESIS = '0xf0866f8b77f56b0cc5e179300fd361a97e066df706f131a57dbb062f6f8a05ad3ccb7c4b3373565e75a8e5efff0d7d3fe06c6f3484058945d885e18b71089d10';

/**
 * Points the fixture's network values at a table whose mainnet row carries
 * test pins, so the script runs a full mainnet build. The real table keeps its
 * null mainnet pins.
 */
function pinMainnet(desktopDir: string) {
  writeFileSync(
    join(desktopDir, 'scripts/network-values.mjs'),
    `import { NETWORKS, rendererNetworkValues } from '../src/main/config.ts';
const table = { ...NETWORKS, mainnet: { ...NETWORKS.mainnet, chainId: 7, genesisHash: '${MAINNET_GENESIS}' } };
for (const [key, value] of rendererNetworkValues(process.env.QRL_NETWORK_PROFILE, table)) {
  process.stdout.write(key + '=' + value + '\\n');
}
`,
  );
}

test('a mainnet build stops when the staged renderer does not carry the mainnet network', (t) => {
  const fixture = makeFixture(t);
  pinMainnet(fixture.desktopDir);
  const binDir = join(fixture.root, 'bin');
  mkdirSync(fixture.frontendDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
  writeMockNpm(binDir);
  const env = { NPM_CALL_LOG: join(fixture.root, 'npm-calls.log'), QRL_NETWORK_PROFILE: 'mainnet' };
  const staged = join(fixture.desktopDir, 'out/renderer');

  // A frontend from before mainnet support bundles only the testnet network.
  for (const [bundle, missing] of [
    [`const genesis = "${TESTNET_GENESIS}"; const profile = "v3-private";`, MAINNET_GENESIS],
    [`const genesis = "${MAINNET_GENESIS}"; const profile = "v3-private";`, 'v3-mainnet'],
    [`const genesis = "${TESTNET_GENESIS}"; const profile = "v3-mainnet";`, MAINNET_GENESIS],
  ]) {
    const result = runScript(fixture.scriptPath, binDir, { ...env, MOCK_RENDERER_JS: bundle });
    assert.equal(result.status, 1, bundle);
    assert.ok(
      result.stderr.includes(`ERROR: the staged renderer does not contain ${missing}.`),
      result.stderr,
    );
    assert.equal(existsSync(staged), false, 'the mismatched renderer is removed');
  }

  // A frontend with mainnet support carries both and builds.
  const result = runScript(fixture.scriptPath, binDir, {
    ...env,
    MOCK_RENDERER_JS: `const genesis = "${MAINNET_GENESIS}"; const profile = "v3-mainnet";`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /staged renderer carries the mainnet genesis hash and v3-mainnet/);
  assert.ok(existsSync(join(staged, 'index.html')));
});

test('a testnet build stages the renderer without the mainnet check', (t) => {
  const fixture = makeFixture(t);
  pinMainnet(fixture.desktopDir);
  const binDir = join(fixture.root, 'bin');
  mkdirSync(fixture.frontendDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
  writeMockNpm(binDir);

  const result = runScript(fixture.scriptPath, binDir, {
    NPM_CALL_LOG: join(fixture.root, 'npm-calls.log'),
    MOCK_RENDERER_JS: `const genesis = "${TESTNET_GENESIS}"; const profile = "v3-private";`,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /mainnet/);
  assert.ok(existsSync(join(fixture.desktopDir, 'out/renderer/index.html')));
});

test('renderer build rejects invalid or CSP-injecting server and explorer URLs', (t) => {
  const fixture = makeFixture(t);
  const binDir = join(fixture.root, 'bin');
  mkdirSync(fixture.frontendDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
  writeMockNpm(binDir);

  for (const badEnv of [
    { VITE_SERVER_URL_PRODUCTION: 'http://remote.example/api' },
    { VITE_SERVER_URL_PRODUCTION: 'https://user:pass@qrlwallet.com/api' },
    { VITE_EXPLORER_URL_PRODUCTION: "https://shorscan.com;script-src 'unsafe-inline'" },
  ]) {
    const result = runScript(fixture.scriptPath, binDir, {
      NPM_CALL_LOG: join(fixture.root, 'npm-calls.log'),
      ...badEnv,
    });
    assert.notEqual(result.status, 0, JSON.stringify(badEnv));
  }
});

test('renderer build rejects a wildcard host', (t) => {
  const fixture = makeFixture(t);
  pinMainnet(fixture.desktopDir);
  const binDir = join(fixture.root, 'bin');
  const callLog = join(fixture.root, 'npm-calls.log');
  mkdirSync(fixture.frontendDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
  writeMockNpm(binDir);

  for (const [badEnv, label] of [
    [{ VITE_SERVER_URL_PRODUCTION: 'https://*.example.com/api' }, 'server'],
    [{ VITE_EXPLORER_URL_PRODUCTION: 'https://*.shorscan.com' }, 'explorer'],
    [
      { QRL_NETWORK_PROFILE: 'mainnet', VITE_MAINNET_EXPLORER_URL: 'https://*.shorscan.com' },
      'mainnet explorer',
    ],
  ] as const) {
    const result = runScript(fixture.scriptPath, binDir, { NPM_CALL_LOG: callLog, ...badEnv });
    assert.notEqual(result.status, 0, JSON.stringify(badEnv));
    assert.ok(
      result.stderr.includes(`${label} host contains characters forbidden in CSP`),
      result.stderr,
    );
  }
  assert.equal(existsSync(callLog), false, 'npm never ran');
});

test('renderer build strips duplicate CSP meta tags and keeps the mainnet explorer out of the CSP', (t) => {
  const fixture = makeFixture(t);
  pinMainnet(fixture.desktopDir);
  const binDir = join(fixture.root, 'bin');
  mkdirSync(fixture.frontendDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(fixture.frontendDir, 'package-lock.json'), '{}\n');
  writeFileSync(
    join(binDir, 'npm'),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$3" == "run" && "$4" == "build" ]]; then
  mkdir -p "$2/dist/assets"
  printf '%s\\n' '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><meta http-equiv="Content-Security-Policy" content="script-src unsafe-inline"></head><body></body></html>' > "$2/dist/index.html"
  printf '%s\\n' 'const genesis = "${MAINNET_GENESIS}"; const profile = "v3-mainnet";' > "$2/dist/assets/index.js"
fi
`,
    { mode: 0o755 },
  );

  const result = runScript(fixture.scriptPath, binDir, {
    QRL_NETWORK_PROFILE: 'mainnet',
    VITE_MAINNET_EXPLORER_URL: 'https://mainnet.shorscan.com',
  });
  assert.equal(result.status, 0, result.stderr);
  const html = readFileSync(join(fixture.desktopDir, 'out/renderer/index.html'), 'utf8');
  assert.equal(html.match(/http-equiv="Content-Security-Policy"/g)?.length, 1);
  assert.doesNotMatch(html, /default-src \*/);
  // The response-header policy (src/main/config.ts) does not list it either.
  assert.doesNotMatch(html, /mainnet\.shorscan\.com/);
  assert.equal(
    /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1],
    DEFAULT_PRODUCTION_CSP,
  );

  // The URL is still validated.
  const invalid = runScript(fixture.scriptPath, binDir, {
    QRL_NETWORK_PROFILE: 'mainnet',
    VITE_MAINNET_EXPLORER_URL: 'http://remote.example',
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /mainnet explorer URL must use https or loopback http/);
});
