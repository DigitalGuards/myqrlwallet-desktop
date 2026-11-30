// @ts-check
'use strict';

/**
 * Cross-build guard: when packaging the Windows target from a non-Windows
 * host, npm has only installed the HOST platform's @node-rs/argon2 binding
 * (napi platform packages are os/cpu-filtered optionals). The packaged app
 * then ships without argon2.win32-*.node, the signer utilityProcess dies at
 * startup ("signer exited before ready (code 1)") and the app never shows a
 * window. When both Windows bindings are installed at the version
 * package-lock.json names, this is a no-op. Otherwise each missing binding is
 * resolved from package-lock.json, downloaded from the npm registry (no
 * redirects, at most 32 MiB), checked against its SHA-512 integrity before
 * anything is written, and installed with --ignore-scripts and --no-save so
 * package.json and the lockfile stay untouched.
 */
const { createHash, timingSafeEqual } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WIN_BINDINGS = ['@node-rs/argon2-win32-x64-msvc', '@node-rs/argon2-win32-arm64-msvc'];
const REGISTRY_ORIGIN = 'https://registry.npmjs.org';
const MAX_TARBALL_BYTES = 32 * 1024 * 1024;

/**
 * @typedef {{ pkg: string, version: string, resolved: string, integrity: string }} LockedBinding
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The version field of a JSON manifest, or undefined when it cannot be read.
 * @param {string} file
 * @returns {string | undefined}
 */
function readVersion(file) {
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isRecord(manifest) && typeof manifest.version === 'string'
      ? manifest.version
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The lockfile's packages map, or undefined when it cannot be read.
 * @param {string} lockfilePath
 * @returns {Record<string, unknown> | undefined}
 */
function readLockPackages(lockfilePath) {
  try {
    const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
    return isRecord(lockfile) && isRecord(lockfile.packages) ? lockfile.packages : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read lockfile metadata for the Windows @node-rs/argon2 platform packages.
 * @param {string} lockfilePath
 * @param {string} expectedVersion
 * @param {readonly string[]} [pkgs]
 * @returns {LockedBinding[]}
 */
function readLockedWinBindings(lockfilePath, expectedVersion, pkgs = WIN_BINDINGS) {
  const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
  const packages = lockfile && typeof lockfile === 'object' ? lockfile.packages : null;
  if (!packages || typeof packages !== 'object') {
    throw new Error('package-lock.json is missing packages metadata');
  }

  return pkgs.map((pkg) => {
    const entry = packages[`node_modules/${pkg}`];
    if (!entry || typeof entry !== 'object') {
      throw new Error(
        `package-lock.json has no entry for ${pkg}, so it cannot be downloaded and verified. Install it by hand with npm install --no-save ${pkg}@${expectedVersion}.`,
      );
    }
    if (entry.version !== expectedVersion) {
      throw new Error(
        `${pkg} lockfile version ${String(entry.version)} does not match installed @node-rs/argon2@${expectedVersion}`,
      );
    }
    if (typeof entry.resolved !== 'string') {
      throw new Error(`${pkg} lockfile entry is missing resolved URL`);
    }
    const parsed = registryUrl(entry.resolved, pkg);
    if (typeof entry.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/=]+$/.test(entry.integrity)) {
      throw new Error(`${pkg} lockfile entry is missing a sha512 integrity hash`);
    }
    return {
      pkg,
      version: entry.version,
      resolved: parsed.href,
      integrity: entry.integrity,
    };
  });
}

/**
 * Parse a download URL and accept it only on the npm registry origin.
 * @param {string} resolved
 * @param {string} pkg
 * @returns {URL}
 */
function registryUrl(resolved, pkg) {
  let parsed;
  try {
    parsed = new URL(resolved);
  } catch {
    throw new Error(`${pkg} lockfile resolved URL is not a URL`);
  }
  if (parsed.origin !== REGISTRY_ORIGIN) {
    throw new Error(`${pkg} lockfile resolved URL must be on ${REGISTRY_ORIGIN}: ${resolved}`);
  }
  return parsed;
}

/**
 * Verify a tarball buffer matches its lockfile sha512 SRI integrity string.
 * @param {Buffer} buffer
 * @param {string} integrity
 */
function verifyIntegrity(buffer, integrity) {
  const prefix = 'sha512-';
  if (!integrity.startsWith(prefix)) {
    throw new Error(`unsupported integrity algorithm: ${integrity}`);
  }
  const expected = Buffer.from(integrity.slice(prefix.length), 'base64');
  const actual = createHash('sha512').update(buffer).digest();
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new Error('tarball sha512 integrity mismatch against package-lock.json');
  }
}

/**
 * Read a response body, stopping as soon as it passes MAX_TARBALL_BYTES.
 * @param {Response} res
 * @param {string} pkg
 * @returns {Promise<Buffer>}
 */
async function readBoundedBody(res, pkg) {
  const declared = Number(res.headers.get('content-length'));
  if (declared > MAX_TARBALL_BYTES) {
    await res.body?.cancel();
    throw new Error(
      `${pkg} tarball of ${declared} bytes is over the ${MAX_TARBALL_BYTES} byte limit`,
    );
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_TARBALL_BYTES) {
      await reader.cancel();
      throw new Error(`${pkg} tarball is over the ${MAX_TARBALL_BYTES} byte limit`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Download a locked tarball from the npm registry and verify its SHA-512 integrity.
 * @param {LockedBinding} binding
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<Buffer>}
 */
async function downloadVerifiedTarball(binding, fetchImpl = fetch) {
  const url = registryUrl(binding.resolved, binding.pkg);
  let res;
  try {
    res = await fetchImpl(url.href, {
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    const cause =
      err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : '';
    const detail = err instanceof Error ? `${err.message}${cause}` : String(err);
    throw new Error(`failed to fetch ${binding.pkg}: ${detail}`, { cause: err });
  }
  if (!res.ok) {
    throw new Error(`failed to fetch ${binding.pkg}: HTTP ${res.status}`);
  }
  const buffer = await readBoundedBody(res, binding.pkg);
  verifyIntegrity(buffer, binding.integrity);
  return buffer;
}

/**
 * The Windows bindings that are absent or at another version than the lock
 * names. A binding without a lock entry is compared with the installed
 * @node-rs/argon2 version, which is what the lock records for it.
 * @param {string} repoRoot
 * @returns {string[]}
 */
function bindingsToInstall(repoRoot) {
  const packages = readLockPackages(path.join(repoRoot, 'package-lock.json'));
  return WIN_BINDINGS.filter((pkg) => {
    const entry = packages?.[`node_modules/${pkg}`];
    const expected =
      isRecord(entry) && typeof entry.version === 'string'
        ? entry.version
        : readVersion(path.join(repoRoot, 'node_modules', '@node-rs', 'argon2', 'package.json'));
    const installed = readVersion(path.join(repoRoot, 'node_modules', pkg, 'package.json'));
    return installed === undefined || installed !== expected;
  });
}

/**
 * Ensure all locked Windows argon2 bindings exist in node_modules.
 * @param {{
 *   repoRoot?: string,
 *   platform?: NodeJS.Platform,
 *   fetchImpl?: typeof fetch,
 *   execFile?: typeof execFileSync,
 * }} [options]
 */
async function ensureWinBindings(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return;

  const repoRoot = options.repoRoot ?? path.join(__dirname, '..');
  const fetchImpl = options.fetchImpl ?? fetch;
  const execFile = options.execFile ?? execFileSync;

  const toInstall = bindingsToInstall(repoRoot);
  if (toInstall.length === 0) {
    console.log('[ensure-win-napi] Windows argon2 bindings already present');
    return;
  }

  const argon2PkgPath = path.join(repoRoot, 'node_modules', '@node-rs', 'argon2', 'package.json');
  const installedVersion = JSON.parse(fs.readFileSync(argon2PkgPath, 'utf8')).version;
  const missing = readLockedWinBindings(
    path.join(repoRoot, 'package-lock.json'),
    installedVersion,
    toInstall,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qrl-win-napi-'));
  try {
    /** @type {string[]} */
    const tarballs = [];
    for (const binding of missing) {
      console.log(
        `[ensure-win-napi] downloading verified binding: ${binding.pkg}@${binding.version}`,
      );
      const buf = await downloadVerifiedTarball(binding, fetchImpl);
      const safeName = `${binding.pkg.replace(/^@/, '').replaceAll('/', '-')}-${binding.version}.tgz`;
      const tgzPath = path.join(tmpDir, safeName);
      fs.writeFileSync(tgzPath, buf);
      tarballs.push(tgzPath);
    }
    execFile(
      'npm',
      [
        'install',
        '--no-save',
        '--force',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        ...tarballs,
      ],
      { cwd: repoRoot, stdio: 'inherit' },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

module.exports = {
  WIN_BINDINGS,
  MAX_TARBALL_BYTES,
  readLockedWinBindings,
  verifyIntegrity,
  downloadVerifiedTarball,
  ensureWinBindings,
};

if (require.main === module) {
  ensureWinBindings().catch((err) => {
    console.error('[ensure-win-napi] failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
