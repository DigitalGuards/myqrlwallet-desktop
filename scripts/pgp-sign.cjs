// @ts-check
'use strict';

/*
 * electron-builder `afterAllArtifactBuild` hook (CommonJS, loaded via
 * require()).
 *
 * Argument shape (electron-builder 26.x BuildResult):
 *   {
 *     outDir: string,
 *     artifactPaths: string[],   // every built artifact (.dmg, .zip, .exe,
 *                                // .AppImage, .deb, .rpm, .blockmap, ...)
 *     platformToTargets: Map,
 *     configuration: Configuration
 *   }
 *
 * Returning an array of additional file paths tells electron-builder to treat
 * them as build artifacts too (so a publisher would upload them). We PGP
 * detach-sign every real artifact into a <path>.asc sidecar, mirroring Railway
 * Wallet's signed Linux artifact set, and return the list of .asc files.
 *
 * Signing key is selected by GPG_KEY_ID (a key id, fingerprint, or uid). If it
 * is unset we log a skip and return [] so local/dev builds still succeed.
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

/**
 * Remove the signature files a failed run touched, so it leaves no partial set.
 * @param {string[]} written
 */
function removeWritten(written) {
  let removed = 0;
  for (const ascPath of written) {
    if (!fs.existsSync(ascPath)) continue;
    fs.rmSync(ascPath, { force: true });
    removed += 1;
  }
  if (removed > 0) {
    console.error(`[pgp-sign] removed ${removed} signature file(s)`);
  }
}

/**
 * @param {{ artifactPaths: string[] }} buildResult
 * @returns {Promise<string[]>}
 */
exports.default = async function pgpSign(buildResult) {
  const keyId = process.env.GPG_KEY_ID;
  if (!keyId) {
    console.log('[pgp-sign] skipping PGP signing (no GPG_KEY_ID env)');
    return [];
  }

  /** @type {string[]} */
  const signed = [];
  /** @type {string[]} */
  const written = [];

  for (const artifactPath of buildResult.artifactPaths) {
    // Never sign sidecars or update metadata: only the primary artifacts.
    if (artifactPath.endsWith('.asc') || artifactPath.endsWith('.blockmap')) {
      continue;
    }
    if (!fs.existsSync(artifactPath)) {
      removeWritten(written);
      throw new Error(`[pgp-sign] artifact missing: ${artifactPath}`);
    }

    const ascPath = `${artifactPath}.asc`;
    // Tracked before gpg runs, also when a file from an earlier run is there:
    // a failed signing never leaves an older signature next to a rebuilt
    // artifact, and gpg may leave a partial file when it fails.
    written.push(ascPath);
    try {
      execFileSync(
        'gpg',
        [
          '--batch',
          '--yes',
          '--detach-sign',
          '--armor',
          '--local-user',
          keyId,
          '--output',
          ascPath,
          '--',
          artifactPath,
        ],
        { stdio: ['ignore', 'inherit', 'inherit'] },
      );
      console.log(`[pgp-sign] signed ${artifactPath} -> ${ascPath}`);
      signed.push(ascPath);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[pgp-sign] failed to sign ${artifactPath}: ${detail}`);
      removeWritten(written);
      throw new Error(`[pgp-sign] failed to sign ${artifactPath}: ${detail}`, { cause: err });
    }
  }

  return signed;
};
