/**
 * RPC endpoint resolution (src/main/config.ts): the optional-secondary
 * semantics that let an operator DISABLE the public failover, so a private
 * primary never silently leaks a signed raw tx to the prod proxy.
 *
 * config.ts reads env at import time and each `await import` returns the cached
 * module, so each case runs in a fresh child process via a tiny inline script.
 * No Electron; pure Node.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isRecord } from '../src/shared/guards';

const here = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.join(here, '../src/main/config.ts');

/**
 * Import config.ts in a fresh tsx child with the given env and print JSON: the
 * endpoints, the connect-src list (built twice, as main does at boot), and the
 * startup gate's refusal from pinnedNetwork(), or null. stderr carries any
 * logged warning.
 */
function resolveConfig(env: Record<string, string | undefined>): Record<string, unknown> {
  const script = `import('${configPath.replace(/\\/g, '/')}').then((c) => { let refused = null; try { c.pinnedNetwork(); } catch (err) { refused = err.message; } const connectSrc = c.connectSrcOrigins(); c.connectSrcOrigins(); process.stdout.write(JSON.stringify({ primary: c.RPC_URL, secondary: c.RPC_URL_SECONDARY ?? null, connectSrc, refused })); });`;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module'], {
    input: script,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  const config: unknown = JSON.parse(child.stdout);
  assert.ok(isRecord(config));
  return { ...config, stderr: child.stderr };
}

test('unset secondary uses the dev proxy default (prod is the primary since 0.3.3)', () => {
  const { primary, secondary, refused } = resolveConfig({
    QRL_RPC_URL: undefined,
    QRL_RPC_URL_SECONDARY: undefined,
  });
  assert.equal(primary, 'https://qrlwallet.com/api/qrl-rpc/testnet512');
  assert.equal(secondary, 'https://dev.qrlwallet.com/api/qrl-rpc/testnet512');
  assert.equal(refused, null);
});

test('empty-string secondary DISABLES failover (no default leak)', () => {
  const { secondary, refused } = resolveConfig({ QRL_RPC_URL_SECONDARY: '' });
  assert.equal(secondary, null);
  assert.equal(refused, null);
});

test('"none" / "off" / "disabled" secondary disables failover and the app starts', () => {
  for (const value of ['none', 'off', 'disabled']) {
    const { secondary, refused } = resolveConfig({ QRL_RPC_URL_SECONDARY: value });
    assert.equal(secondary, null, value);
    assert.equal(refused, null, value);
  }
});

test('a valid secondary URL is honored (normalised, trailing slash trimmed)', () => {
  const { secondary, refused } = resolveConfig({
    QRL_RPC_URL_SECONDARY: 'https://alt.example/rpc/',
  });
  assert.equal(secondary, 'https://alt.example/rpc');
  assert.equal(refused, null);
});

test('a private primary can run with failover fully disabled', () => {
  const { primary, secondary, refused } = resolveConfig({
    QRL_RPC_URL: 'http://127.0.0.1:8545',
    QRL_RPC_URL_SECONDARY: 'none',
  });
  assert.equal(primary, 'http://127.0.0.1:8545');
  assert.equal(secondary, null);
  assert.equal(refused, null);
});

test('a set RPC URL variable that is rejected stops startup and never falls back', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['QRL_RPC_URL', 'http://rpc.example/v3'],
    ['QRL_RPC_URL', 'https://user:pass@rpc.example/v3'],
    ['QRL_RPC_URL', 'not a url'],
    ['QRL_RPC_URL_SECONDARY', 'http://rpc2.example/v3'],
    ['QRL_RPC_URL_SECONDARY', 'file:///etc/passwd'],
    ['QRL_RPC_URL_SECONDARY', 'not a url'],
  ];
  for (const [name, value] of cases) {
    const res = resolveConfig({
      QRL_RPC_URL: undefined,
      QRL_RPC_URL_SECONDARY: undefined,
      [name]: value,
    });
    const refused = String(res['refused']);
    // The gate names the variable and the rule, and never echoes the value.
    assert.ok(refused.startsWith(`${name} is set to a URL`), `${name}=${value}: ${refused}`);
    assert.match(refused, /Use https, or http on a loopback host/);
    assert.match(refused, /no user name or password/);
    assert.doesNotMatch(refused, /rpc2?\.example|pass@|passwd|not a url/);
    // The rejected endpoint holds no URL: nothing can reach the default proxy.
    if (name === 'QRL_RPC_URL') assert.equal(res['primary'], '');
    else assert.equal(res['secondary'], null);
  }
});

test('QRL_FRONTEND_ORIGINS filters out non-URL tokens and CSP injection attempts', () => {
  const res = resolveConfig({
    QRL_RPC_URL: 'https://qrlwallet.com/api/qrl-rpc/testnet512',
    QRL_RPC_URL_SECONDARY: 'none',
    QRL_FRONTEND_ORIGINS:
      "https://api.example/extra;script-src 'unsafe-inline' wss://relay.example http://remote.example http://127.0.0.1:5173",
  });
  assert.deepEqual(res.connectSrc, [
    'https://qrlwallet.com',
    'https://api.example',
    'wss://relay.example',
    'http://127.0.0.1:5173',
  ]);
  assert.equal(res.refused, null, 'a dropped origin does not stop the app');
  // One warning, though connect-src is built twice, and no rejected value in it.
  const stderr = String(res.stderr);
  assert.equal(stderr.split('QRL_FRONTEND_ORIGINS').length - 1, 1, stderr);
  assert.match(stderr, /dropped 2 entries/);
  assert.doesNotMatch(stderr, /remote\.example|unsafe-inline/);
});
