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
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isRecord } from '../src/shared/guards';

const here = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.join(here, '../src/main/config.ts');

/** Import config.ts in a fresh tsx child with the given env and print JSON. */
function resolveConfig(env: Record<string, string | undefined>): Record<string, unknown> {
  const script = `import('${configPath.replace(/\\/g, '/')}').then((c) => { process.stdout.write(JSON.stringify({ primary: c.RPC_URL, secondary: c.RPC_URL_SECONDARY ?? null, connectSrc: c.connectSrcOrigins() })); });`;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module'], {
    input: script,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  const config: unknown = JSON.parse(out);
  assert.ok(isRecord(config));
  return config;
}

test('unset secondary uses the dev proxy default (prod is the primary since 0.3.3)', () => {
  const { primary, secondary } = resolveConfig({
    QRL_RPC_URL: undefined,
    QRL_RPC_URL_SECONDARY: undefined,
  });
  assert.equal(primary, 'https://qrlwallet.com/api/qrl-rpc/testnet');
  assert.equal(secondary, 'https://dev.qrlwallet.com/api/qrl-rpc/testnet');
});

test('empty-string secondary DISABLES failover (no default leak)', () => {
  const { secondary } = resolveConfig({ QRL_RPC_URL_SECONDARY: '' });
  assert.equal(secondary, null);
});

test('"none" / "off" secondary disables failover', () => {
  assert.equal(resolveConfig({ QRL_RPC_URL_SECONDARY: 'none' }).secondary, null);
  assert.equal(resolveConfig({ QRL_RPC_URL_SECONDARY: 'off' }).secondary, null);
});

test('a malformed secondary disables failover rather than re-defaulting to prod', () => {
  const { secondary } = resolveConfig({ QRL_RPC_URL_SECONDARY: 'not a url' });
  assert.equal(secondary, null);
});

test('a valid secondary URL is honored (normalised, trailing slash trimmed)', () => {
  const { secondary } = resolveConfig({
    QRL_RPC_URL_SECONDARY: 'https://alt.example/rpc/',
  });
  assert.equal(secondary, 'https://alt.example/rpc');
});

test('a private primary can run with failover fully disabled', () => {
  const { primary, secondary } = resolveConfig({
    QRL_RPC_URL: 'http://127.0.0.1:8545',
    QRL_RPC_URL_SECONDARY: 'none',
  });
  assert.equal(primary, 'http://127.0.0.1:8545');
  assert.equal(secondary, null);
});

test('non-loopback http, file, and credential-bearing RPC URLs are rejected', () => {
  const plainHttp = resolveConfig({
    QRL_RPC_URL: 'http://rpc.example/v3',
    QRL_RPC_URL_SECONDARY: 'http://rpc2.example/v3',
  });
  assert.equal(plainHttp.primary, 'https://qrlwallet.com/api/qrl-rpc/testnet');
  assert.equal(plainHttp.secondary, null);

  const creds = resolveConfig({
    QRL_RPC_URL: 'https://user:pass@rpc.example/v3',
    QRL_RPC_URL_SECONDARY: 'file:///etc/passwd',
  });
  assert.equal(creds.primary, 'https://qrlwallet.com/api/qrl-rpc/testnet');
  assert.equal(creds.secondary, null);
});

test('QRL_FRONTEND_ORIGINS filters out non-URL tokens and CSP injection attempts', () => {
  const res = resolveConfig({
    QRL_RPC_URL: 'https://qrlwallet.com/api/qrl-rpc/testnet',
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
});
