/**
 * Regression tests for packaging, cross-build native dependency integrity
 * and PGP release signing.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Minimatch } from 'minimatch';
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

interface YamlModule {
  load: (text: string) => unknown;
}
const rawYaml: unknown = require('js-yaml');
function isYamlModule(value: unknown): value is YamlModule {
  return isRecord(value) && typeof value['load'] === 'function';
}
assert.ok(isYamlModule(rawYaml));
const yaml = rawYaml;

function stringList(value: unknown): string[] {
  assert.ok(Array.isArray(value));
  return value.map((item) => {
    assert.equal(typeof item, 'string');
    return String(item);
  });
}

/**
 * electron-builder 26's file filter (app-builder-lib fileMatcher.js and
 * util/filter.js): minimatch with { dot: true } and no matchBase, patterns in
 * order, a negated pattern only re-tested once a path matched.
 */
function builderFilter(patterns: readonly string[]): (relative: string) => boolean {
  const parsed: Minimatch[] = [];
  for (const raw of patterns) {
    const pattern = path.posix.normalize(raw.startsWith('./') ? raw.slice(2) : raw);
    const matcher = new Minimatch(pattern, { dot: true });
    parsed.push(matcher);
    if (!pattern.includes('.') && !matcher.hasMagic()) {
      parsed.push(new Minimatch(`${pattern}/**/*`, { dot: true }));
    }
  }
  return (relative) => {
    let match = false;
    for (const matcher of parsed) {
      if (match !== matcher.negate) continue;
      match = matcher.match(relative);
    }
    return match;
  };
}

test('electron-builder.yml packs no signing secrets and drops out/assets', () => {
  const config = yaml.load(readFileSync(path.resolve('electron-builder.yml'), 'utf8'));
  assert.ok(isRecord(config));
  const files = stringList(config['files']);
  // App files: an exclusion-only list gets **/* first and node_modules apart.
  const appFile = builderFilter(['**/*', '!**/node_modules/**', ...files]);
  // node_modules files: **/* plus only the exclusions, matched against
  // node_modules/<name>/<path>.
  const moduleFile = builderFilter(['**/*', ...files.filter((p) => p.startsWith('!'))]);
  const packed = (relative: string): boolean =>
    relative.startsWith('node_modules/') ? moduleFile(relative) : appFile(relative);

  for (const excluded of [
    '.env',
    '.env.production',
    '.npmrc',
    'win.pfx',
    'mac.p12',
    'AuthKey_TEST.p8',
    'server.pem',
    'signing.key',
    'SHA256SUMS.asc',
    'build.log',
    'certs/win.pfx',
    'certs/mac.p12',
    'keys/AuthKey_TEST.p8',
    'node_modules/x/bundled.pfx',
    'out/assets/a.js',
  ]) {
    assert.equal(packed(excluded), false, `${excluded} is excluded`);
  }
  for (const kept of [
    'package.json',
    'out/main/index.js',
    'out/renderer/index.html',
    'out/unlock/assets/a.js',
    'out/settings/assets/a.js',
    'node_modules/x/ca.pem',
    'node_modules/@node-rs/argon2/index.js',
  ]) {
    assert.equal(packed(kept), true, `${kept} is kept`);
  }

  const mac = config['mac'];
  assert.ok(isRecord(mac));
  const extraResources = mac['extraResources'];
  assert.ok(Array.isArray(extraResources));
  const resources: unknown = extraResources[0];
  assert.ok(isRecord(resources));
  assert.equal(resources['from'], 'resources');
  const resourceFile = builderFilter(stringList(resources['filter']));
  for (const excluded of [
    '.gitkeep',
    'README.md',
    'dev.pfx',
    'nested/dev.p12',
    'AuthKey_TEST.p8',
  ]) {
    assert.equal(resourceFile(excluded), false, `resources/${excluded} is excluded`);
  }
  assert.equal(resourceFile('KeychainHelper'), true);
});

const X64_BINDING = '@node-rs/argon2-win32-x64-msvc';
const ARM64_BINDING = '@node-rs/argon2-win32-arm64-msvc';
const TARBALLS: Record<string, Buffer<ArrayBuffer>> = {
  [X64_BINDING]: Buffer.from('fake-x64-tarball'),
  [ARM64_BINDING]: Buffer.from('fake-arm64-tarball'),
};
const MAX_TARBALL_BYTES = 32 * 1024 * 1024;
const sri = (buf: Buffer): string =>
  `sha512-${crypto.createHash('sha512').update(buf).digest('base64')}`;
const urlOf = (input: string | URL | Request): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
const tarballFor = (url: string): Buffer<ArrayBuffer> => {
  const buf = TARBALLS[url.includes('x64') ? X64_BINDING : ARM64_BINDING];
  assert.ok(buf);
  return buf;
};
const noNpm = (): Buffer => {
  throw new Error('npm must not run');
};

function writeManifest(root: string, pkg: string, version: string): void {
  const dir = path.join(root, 'node_modules', ...pkg.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkg, version }));
}

function lockEntry(pkg: string, resolved?: string) {
  const short = pkg === X64_BINDING ? 'x64' : 'arm64';
  const buf = TARBALLS[pkg];
  assert.ok(buf);
  return {
    version: '2.0.2',
    resolved:
      resolved ?? `https://registry.npmjs.org/${pkg}/-/argon2-win32-${short}-msvc-2.0.2.tgz`,
    integrity: sri(buf),
  };
}

function writeLock(root: string, packages: Record<string, unknown>): void {
  writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ packages }));
}

/** A repository root whose Windows bindings are missing and must be downloaded. */
function missingBindingsRoot(t: TestContext, resolved?: string): string {
  const root = mkdtempSync(path.join(tmpdir(), 'qrl-ensure-win-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeManifest(root, '@node-rs/argon2', '2.0.2');
  writeLock(root, {
    [`node_modules/${X64_BINDING}`]: lockEntry(X64_BINDING, resolved),
    [`node_modules/${ARM64_BINDING}`]: lockEntry(ARM64_BINDING, resolved),
  });
  return root;
}

/** Runs a copy of the script as the release recipe does and returns its exit status. */
function runEnsureWinScript(root: string) {
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  const script = path.join(root, 'scripts', 'ensure-win-napi.cjs');
  copyFileSync(path.resolve('scripts/ensure-win-napi.cjs'), script);
  return spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
}

test(
  'ensure-win-napi exits 0 without a download when both bindings match the lock',
  { skip: process.platform === 'win32' },
  (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'qrl-ensure-win-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    // No @node-rs/argon2 manifest and no resolved URLs: the check needs neither.
    writeLock(root, {
      [`node_modules/${X64_BINDING}`]: { version: '2.0.2' },
      [`node_modules/${ARM64_BINDING}`]: { version: '2.0.2' },
    });
    writeManifest(root, X64_BINDING, '2.0.2');
    writeManifest(root, ARM64_BINDING, '2.0.2');
    const result = runEnsureWinScript(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Windows argon2 bindings already present/);
    assert.doesNotMatch(result.stdout, /downloading/);
  },
);

test(
  'ensure-win-napi accepts present bindings at the argon2 version when the lock has no entry',
  { skip: process.platform === 'win32' },
  (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'qrl-ensure-win-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeLock(root, {});
    writeManifest(root, '@node-rs/argon2', '2.0.2');
    writeManifest(root, X64_BINDING, '2.0.2');
    writeManifest(root, ARM64_BINDING, '2.0.2');
    const result = runEnsureWinScript(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Windows argon2 bindings already present/);
  },
);

test(
  'ensure-win-napi fails clearly when a binding is missing and the lock has no entry for it',
  { skip: process.platform === 'win32' },
  (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'qrl-ensure-win-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeLock(root, { [`node_modules/${ARM64_BINDING}`]: lockEntry(ARM64_BINDING) });
    writeManifest(root, '@node-rs/argon2', '2.0.2');
    writeManifest(root, ARM64_BINDING, '2.0.2');
    const result = runEnsureWinScript(root);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /package-lock\.json has no entry for @node-rs\/argon2-win32-x64-msvc/,
    );
    assert.doesNotMatch(result.stdout, /downloading/);
  },
);

test('ensure-win-napi downloads only from https://registry.npmjs.org', async (t) => {
  for (const resolved of [
    'https://evil.example/argon2.tgz',
    'http://registry.npmjs.org/argon2.tgz',
    'https://registry.npmjs.org.evil.example/argon2.tgz',
    'https://registry.npmjs.org:8443/argon2.tgz',
  ]) {
    const root = missingBindingsRoot(t, resolved);
    await assert.rejects(
      ensureWinMod.ensureWinBindings({
        repoRoot: root,
        platform: 'linux',
        fetchImpl: () => Promise.reject(new Error('fetch must not run')),
        execFile: noNpm,
      }),
      /resolved URL must be on https:\/\/registry\.npmjs\.org/,
      resolved,
    );
  }
});

test('ensure-win-napi refuses a redirect', async (t) => {
  const server = createServer((req, res) => {
    if (req.url === '/x64' || req.url === '/arm64') {
      res.writeHead(302, { location: `${req.url}/body` });
      res.end();
      return;
    }
    res.end(tarballFor(req.url ?? ''));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const root = missingBindingsRoot(t);
  const fetched: string[] = [];
  await assert.rejects(
    ensureWinMod.ensureWinBindings({
      repoRoot: root,
      platform: 'linux',
      // The real fetch with the script's own options, against a loopback server
      // that redirects to the correct bytes.
      fetchImpl: (input, init) => {
        const target = `http://127.0.0.1:${address.port}/${urlOf(input).includes('x64') ? 'x64' : 'arm64'}`;
        fetched.push(target);
        return fetch(target, init);
      },
      execFile: noNpm,
    }),
    /unexpected redirect/,
  );
  assert.equal(fetched.length, 1);
});

test('ensure-win-napi refuses a Content-Length above 32 MiB', async (t) => {
  const root = missingBindingsRoot(t);
  await assert.rejects(
    ensureWinMod.ensureWinBindings({
      repoRoot: root,
      platform: 'linux',
      fetchImpl: (input) =>
        Promise.resolve(
          new Response(tarballFor(urlOf(input)), {
            status: 200,
            headers: { 'content-length': String(MAX_TARBALL_BYTES + 1) },
          }),
        ),
      execFile: noNpm,
    }),
    /over the 33554432 byte limit/,
  );
});

test('ensure-win-napi stops reading a body past 32 MiB', async (t) => {
  const root = missingBindingsRoot(t);
  const chunk = new Uint8Array(1024 * 1024);
  const chunks = MAX_TARBALL_BYTES / chunk.byteLength + 8;
  let pulls = 0;
  await assert.rejects(
    ensureWinMod.ensureWinBindings({
      repoRoot: root,
      platform: 'linux',
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                pulls += 1;
                if (pulls > chunks) controller.close();
                else controller.enqueue(chunk);
              },
            }),
            { status: 200 },
          ),
        ),
      execFile: noNpm,
    }),
    /over the 33554432 byte limit/,
  );
  assert.ok(pulls <= MAX_TARBALL_BYTES / chunk.byteLength + 2, `pulled ${pulls} chunks`);
});

test('ensure-win-napi verifies lockfile SHA-512 integrity and installs with --ignore-scripts', async (t) => {
  const root = missingBindingsRoot(t);
  // A binding at another version than the lock names is replaced too.
  writeManifest(root, X64_BINDING, '2.0.1');

  const execCalls: { file: string; args: readonly string[]; cwd?: string | undefined }[] = [];
  const fetched: string[] = [];
  await ensureWinMod.ensureWinBindings({
    repoRoot: root,
    platform: 'linux',
    fetchImpl: (input) => {
      fetched.push(urlOf(input));
      return Promise.resolve(new Response(tarballFor(urlOf(input)), { status: 200 }));
    },
    execFile: (file, args, options) => {
      execCalls.push({ file, args, cwd: options.cwd });
      return Buffer.alloc(0);
    },
  });
  assert.equal(fetched.length, 2);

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

/**
 * Puts a fake gpg on PATH. It fails without writing for artifacts named
 * *nowrite* (as gpg does for an unknown key), and writes --output first and
 * then fails for artifacts named *bad*.
 */
async function withFakeGpg(
  t: TestContext,
  keyId: string | undefined,
  run: (dir: string, callLog: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'qrl-pgp-sign-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  const callLog = path.join(dir, 'gpg-calls.log');
  const fakeGpg = path.join(binDir, 'gpg');
  writeFileSync(
    fakeGpg,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${callLog}"
out=''
prev=''
for arg in "$@"; do
  if [[ "$prev" == "--output" ]]; then out="$arg"; fi
  prev="$arg"
done
if [[ "\${@: -1}" == *nowrite* ]]; then
  echo "simulated gpg failure before writing" >&2
  exit 2
fi
printf 'partial signature\\n' > "$out"
if [[ "\${@: -1}" == *bad* ]]; then
  echo "simulated gpg failure" >&2
  exit 2
fi
`,
  );
  chmodSync(fakeGpg, 0o755);
  const prevPath = process.env['PATH'];
  const prevKey = process.env['GPG_KEY_ID'];
  process.env['PATH'] = `${binDir}:${prevPath ?? ''}`;
  if (keyId === undefined) delete process.env['GPG_KEY_ID'];
  else process.env['GPG_KEY_ID'] = keyId;
  try {
    await run(dir, callLog);
  } finally {
    process.env['PATH'] = prevPath;
    if (prevKey === undefined) delete process.env['GPG_KEY_ID'];
    else process.env['GPG_KEY_ID'] = prevKey;
  }
}

test(
  'pgp-sign removes the signatures of the artifacts it reached when signing fails partway',
  { skip: process.platform === 'win32' },
  async (t) => {
    const errors = t.mock.method(console, 'error', () => undefined);
    const removedLines = (): string[] => {
      const lines = errors.mock.calls
        .map((call) => String(call.arguments[0]))
        .filter((line) => line.includes('removed'));
      errors.mock.resetCalls();
      return lines;
    };
    await withFakeGpg(t, 'TESTKEY1234', async (dir) => {
      const good = ['a.AppImage', 'b.deb'].map((name) => path.join(dir, name));
      const bad = path.join(dir, 'bad.rpm');
      const noWrite = path.join(dir, 'nowrite.rpm');
      for (const file of [...good, bad, noWrite]) writeFileSync(file, 'payload');
      // A signature from an earlier run for another artifact is left alone.
      const unrelated = path.join(dir, 'older.exe.asc');
      writeFileSync(unrelated, 'older signature');
      // A signature from an earlier run next to the artifact that now fails goes.
      writeFileSync(`${bad}.asc`, 'older signature');

      await assert.rejects(pgpSign({ artifactPaths: [...good, bad] }), /failed to sign/);
      for (const file of [...good, bad]) {
        assert.equal(existsSync(`${file}.asc`), false, `${file}.asc removed`);
      }
      assert.equal(existsSync(unrelated), true);
      assert.deepEqual(removedLines(), ['[pgp-sign] removed 3 signature file(s)']);

      await assert.rejects(
        pgpSign({ artifactPaths: [...good, path.join(dir, 'missing.AppImage')] }),
        /artifact missing/,
      );
      for (const file of good) {
        assert.equal(existsSync(`${file}.asc`), false, `${file}.asc removed`);
      }
      assert.deepEqual(removedLines(), ['[pgp-sign] removed 2 signature file(s)']);

      // gpg fails before writing; the earlier run's signature still goes.
      const [first] = good;
      assert.ok(first);
      writeFileSync(`${noWrite}.asc`, 'older signature');
      await assert.rejects(pgpSign({ artifactPaths: [first, noWrite] }), /failed to sign/);
      assert.equal(existsSync(`${first}.asc`), false);
      assert.equal(existsSync(`${noWrite}.asc`), false, 'older signature removed');
      assert.deepEqual(removedLines(), ['[pgp-sign] removed 2 signature file(s)']);

      // Only files that were there are counted.
      await assert.rejects(pgpSign({ artifactPaths: [first, noWrite] }), /failed to sign/);
      assert.deepEqual(removedLines(), ['[pgp-sign] removed 1 signature file(s)']);
      assert.equal(existsSync(unrelated), true);
    });
  },
);

test(
  'pgp-sign skips quietly without GPG_KEY_ID',
  { skip: process.platform === 'win32' },
  async (t) => {
    await withFakeGpg(t, undefined, async (dir, callLog) => {
      const artifact = path.join(dir, 'a.AppImage');
      writeFileSync(artifact, 'payload');
      assert.deepEqual(await pgpSign({ artifactPaths: [artifact] }), []);
      assert.equal(existsSync(callLog), false, 'gpg never ran');
      assert.equal(existsSync(`${artifact}.asc`), false);
    });
  },
);
