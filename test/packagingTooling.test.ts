/**
 * Regression tests for packaging, cross-build native dependency integrity,
 * PGP release signing, and macOS Keychain helper build hardening.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isRecord } from '../src/shared/guards';

const require = createRequire(import.meta.url);

interface EnsureWinModule {
  readLockedWinBindings: (
    lockfilePath: string,
    expectedVersion: string,
  ) => { pkg: string; version: string; resolved: string; integrity: string }[];
  verifyIntegrity: (buffer: Buffer, integrity: string) => void;
  ensureWinBindings: (options: {
    repoRoot: string;
    platform: NodeJS.Platform;
    fetchImpl: typeof fetch;
    execFile: (
      file: string,
      args: readonly string[],
      options: { cwd?: string; stdio?: string },
    ) => Buffer;
  }) => Promise<void>;
}

interface PgpSignModule {
  default: (buildResult: { artifactPaths: string[] }) => Promise<string[]>;
}

const rawEnsureWin: unknown = require('../scripts/ensure-win-napi.cjs');
function isEnsureWinModule(value: unknown): value is EnsureWinModule {
  return (
    isRecord(value) &&
    typeof value['readLockedWinBindings'] === 'function' &&
    typeof value['verifyIntegrity'] === 'function' &&
    typeof value['ensureWinBindings'] === 'function'
  );
}
assert.ok(isEnsureWinModule(rawEnsureWin));
const ensureWinMod = rawEnsureWin;

const rawPgpSign: unknown = require('../scripts/pgp-sign.cjs');
function isPgpSignModule(value: unknown): value is PgpSignModule {
  return isRecord(value) && typeof value['default'] === 'function';
}
assert.ok(isPgpSignModule(rawPgpSign));
const pgpSign = rawPgpSign.default;

test('electron-builder.yml excludes env files, keys, certificates, logs, and staging out/assets', () => {
  const yml = readFileSync(path.resolve('electron-builder.yml'), 'utf8');
  for (const rule of [
    "'!.env'",
    "'!.env.*'",
    "'!*.pfx'",
    "'!*.p12'",
    "'!*.p8'",
    "'!*.pem'",
    "'!*.key'",
    "'!*.asc'",
    "'!*.log'",
    "'!.npmrc'",
    "'!out/assets/**'",
  ]) {
    assert.ok(yml.includes(rule), `expected exclusion ${rule} in electron-builder.yml`);
  }
});

test('ensure-win-napi verifies lockfile SHA-512 integrity and installs with --ignore-scripts', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'qrl-ensure-win-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const argon2Dir = path.join(root, 'node_modules', '@node-rs', 'argon2');
  mkdirSync(argon2Dir, { recursive: true });
  writeFileSync(path.join(argon2Dir, 'package.json'), JSON.stringify({ version: '2.0.2' }));

  const x64Tarball = Buffer.from('fake-x64-tarball');
  const arm64Tarball = Buffer.from('fake-arm64-tarball');
  const sri = (buf: Buffer): string =>
    `sha512-${crypto.createHash('sha512').update(buf).digest('base64')}`;

  writeFileSync(
    path.join(root, 'package-lock.json'),
    JSON.stringify({
      packages: {
        'node_modules/@node-rs/argon2-win32-x64-msvc': {
          version: '2.0.2',
          resolved: 'https://registry.npmjs.org/@node-rs/argon2-win32-x64-msvc/-/x64.tgz',
          integrity: sri(x64Tarball),
        },
        'node_modules/@node-rs/argon2-win32-arm64-msvc': {
          version: '2.0.2',
          resolved: 'https://registry.npmjs.org/@node-rs/argon2-win32-arm64-msvc/-/arm64.tgz',
          integrity: sri(arm64Tarball),
        },
      },
    }),
  );

  const execCalls: { file: string; args: readonly string[]; cwd?: string | undefined }[] = [];
  await ensureWinMod.ensureWinBindings({
    repoRoot: root,
    platform: 'linux',
    fetchImpl: (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const buf = url.includes('x64') ? x64Tarball : arm64Tarball;
      return Promise.resolve(new Response(buf, { status: 200 }));
    },
    execFile: (file, args, options) => {
      execCalls.push({ file, args, cwd: options.cwd });
      return Buffer.alloc(0);
    },
  });

  assert.equal(execCalls.length, 1);
  const call = execCalls[0];
  assert.ok(call);
  assert.equal(call.file, 'npm');
  assert.equal(call.cwd, root);
  assert.ok(call.args.includes('--no-save'));
  assert.ok(call.args.includes('--force'));
  assert.ok(call.args.includes('--ignore-scripts'));
  assert.ok(call.args.some((arg) => arg.endsWith('.tgz')));

  // Corrupted tarball must fail SHA-512 verification before npm is ever invoked.
  await assert.rejects(
    ensureWinMod.ensureWinBindings({
      repoRoot: root,
      platform: 'linux',
      fetchImpl: () => Promise.resolve(new Response(Buffer.from('tampered'), { status: 200 })),
      execFile: () => {
        throw new Error('npm must not run on integrity mismatch');
      },
    }),
    /integrity mismatch/,
  );
});

test(
  'pgp-sign passes option terminator before artifact path and fails closed on gpg errors',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qrl-pgp-sign-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const binDir = path.join(dir, 'bin');
    mkdirSync(binDir);
    const argsLog = path.join(dir, 'gpg-args.log');
    const mockGpg = path.join(binDir, 'gpg');
    writeFileSync(
      mockGpg,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$@" > "${argsLog}"
if [[ "\${MOCK_GPG_FAIL:-0}" == "1" ]]; then
  echo "simulated gpg failure" >&2
  exit 2
fi
`,
    );
    chmodSync(mockGpg, 0o755);

    const artifact = path.join(dir, '-weird-artifact.AppImage');
    writeFileSync(artifact, 'payload');

    const prevPath = process.env['PATH'];
    const prevKey = process.env['GPG_KEY_ID'];
    const prevFail = process.env['MOCK_GPG_FAIL'];
    process.env['PATH'] = `${binDir}:${prevPath ?? ''}`;
    process.env['GPG_KEY_ID'] = 'TESTKEY1234';
    delete process.env['MOCK_GPG_FAIL'];
    try {
      const signed = await pgpSign({ artifactPaths: [artifact] });
      assert.deepEqual(signed, [`${artifact}.asc`]);
      const recorded = readFileSync(argsLog, 'utf8').trim().split('\n');
      assert.equal(recorded.at(-2), '--');
      assert.equal(recorded.at(-1), artifact);

      await assert.rejects(
        pgpSign({ artifactPaths: [path.join(dir, 'missing.AppImage')] }),
        /artifact missing/,
      );

      process.env['MOCK_GPG_FAIL'] = '1';
      await assert.rejects(pgpSign({ artifactPaths: [artifact] }), /failed to sign/);
    } finally {
      process.env['PATH'] = prevPath;
      if (prevKey === undefined) delete process.env['GPG_KEY_ID'];
      else process.env['GPG_KEY_ID'] = prevKey;
      if (prevFail === undefined) delete process.env['MOCK_GPG_FAIL'];
      else process.env['MOCK_GPG_FAIL'] = prevFail;
    }
  },
);

test('macOS keychain helper builds a universal binary and validates caller and service', () => {
  const buildSh = readFileSync(path.resolve('native/macos-keychain/build.sh'), 'utf8');
  assert.match(buildSh, /arm64-apple-macos13\.0/);
  assert.match(buildSh, /x86_64-apple-macos13\.0/);
  assert.match(buildSh, /lipo -create/);

  const swift = readFileSync(path.resolve('native/macos-keychain/KeychainHelper.swift'), 'utf8');
  assert.match(swift, /verifyCallerMatchesSelf/);
  assert.match(swift, /SecCodeCopyGuestWithAttributes/);
  assert.match(swift, /SecCodeCheckValidity/);
  assert.match(swift, /com\.digitalguards\.qrlwallet\.desktop\.kek/);
});
