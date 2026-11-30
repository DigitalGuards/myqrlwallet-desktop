// @ts-check
'use strict';

/**
 * Cross-build guard: when packaging the Windows target from a non-Windows
 * host, npm has only installed the HOST platform's @node-rs/argon2 binding
 * (napi platform packages are os/cpu-filtered optionals). The packaged app
 * then ships without argon2.win32-*.node, the signer utilityProcess dies at
 * startup ("signer exited before ready (code 1)") and the app never shows a
 * window. Resolve each missing Windows binding from package-lock.json, verify
 * its SHA-512 integrity before invoking npm, and install with --ignore-scripts
 * and --no-save so package.json and the lockfile stay untouched.
 */
const { createHash, timingSafeEqual } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WIN_BINDINGS = ['@node-rs/argon2-win32-x64-msvc', '@node-rs/argon2-win32-arm64-msvc'];

/**
 * @typedef {{ pkg: string, version: string, resolved: string, integrity: string }} LockedBinding
 */

/**
 * Read lockfile metadata for the Windows @node-rs/argon2 platform packages.
 * @param {string} lockfilePath
 * @param {string} expectedVersion
 * @returns {LockedBinding[]}
 */
function readLockedWinBindings(lockfilePath, expectedVersion) {
  const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
  const packages = lockfile && typeof lockfile === 'object' ? lockfile.packages : null;
  if (!packages || typeof packages !== 'object') {
    throw new Error('package-lock.json is missing packages metadata');
  }

  return WIN_BINDINGS.map((pkg) => {
    const entry = packages[`node_modules/${pkg}`];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`package-lock.json is missing entry for ${pkg}`);
    }
    if (entry.version !== expectedVersion) {
      throw new Error(
        `${pkg} lockfile version ${String(entry.version)} does not match installed @node-rs/argon2@${expectedVersion}`,
      );
    }
    if (typeof entry.resolved !== 'string') {
      throw new Error(`${pkg} lockfile entry is missing resolved URL`);
    }
    const parsed = new URL(entry.resolved);
    if (parsed.protocol !== 'https:') {
      throw new Error(`${pkg} lockfile resolved URL must use https`);
    }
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
 * Download a locked tarball over HTTPS and verify its SHA-512 integrity.
 * @param {LockedBinding} binding
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<Buffer>}
 */
async function downloadVerifiedTarball(binding, fetchImpl = fetch) {
  const res = await fetchImpl(binding.resolved, {
    redirect: 'follow',
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    throw new Error(`failed to fetch ${binding.pkg}: HTTP ${res.status}`);
  }
  if (res.url && new URL(res.url).protocol !== 'https:') {
    throw new Error(`refused non-https redirect while fetching ${binding.pkg}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  verifyIntegrity(buffer, binding.integrity);
  return buffer;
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

  const argon2PkgPath = path.join(repoRoot, 'node_modules', '@node-rs', 'argon2', 'package.json');
  const installedVersion = JSON.parse(fs.readFileSync(argon2PkgPath, 'utf8')).version;
  const locked = readLockedWinBindings(path.join(repoRoot, 'package-lock.json'), installedVersion);
  const missing = locked.filter(
    (entry) => !fs.existsSync(path.join(repoRoot, 'node_modules', entry.pkg)),
  );

  if (missing.length === 0) {
    console.log('[ensure-win-napi] Windows argon2 bindings already present');
    return;
  }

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
