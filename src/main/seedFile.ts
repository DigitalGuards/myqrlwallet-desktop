/**
 * Persistence of the encrypted-seed envelopes. Main owns disk; the signer never
 * touches the filesystem. Every file contains only ciphertext + non-secret KDF
 * parameters (salt, iv, tag, argon2 cost) - never plaintext key material - so
 * at rest each wallet is an Argon2id-hardened AES-256-GCM blob.
 *
 * MULTI-WALLET LAYOUT (v2):
 *   userData/wallet/seeds/<address-lowercase>.json   one envelope per wallet
 *   userData/wallet/active.json                      { address } pointer
 * The legacy single-wallet file (userData/wallet/seed.json) is migrated into
 * this layout once at boot by migrateLegacySeed().
 *
 * Durability contract: writes are ATOMIC (write to a temp file, fsync, rename)
 * so a crash mid-write can never leave a truncated envelope, and presence
 * checks are defined as "the read would succeed" so an unreadable file cannot
 * strand the app on an unlock screen that can never unlock. A file that exists
 * but does not parse as an EncryptedSeed is quarantined (renamed aside), never
 * silently overwritten, so whatever bytes survived remain available for manual
 * recovery.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { logConsole } from './log';
import { errorCode, isRecord } from '../shared/guards';
import type { EncryptedSeed } from '../shared/protocol';
import { isEncryptedSeed } from '../shared/protocolGuards';
import { isLegacyQrlAddress, isQrlAddress } from '../shared/address';

function walletDir(): string {
  return path.join(app.getPath('userData'), 'wallet');
}

function seedsDir(): string {
  return path.join(walletDir(), 'seeds');
}

function legacySeedPath(): string {
  return path.join(walletDir(), 'seed.json');
}

function activePath(): string {
  return path.join(walletDir(), 'active.json');
}

/**
 * Per-wallet envelope path. The address doubles as the file name, so it is
 * validated against the strict address shape before ever touching a path
 * (defense against a tampered envelope smuggling path segments), and
 * LOWERCASED so two checksum casings of the same account cannot become two
 * files on a case-sensitive filesystem (or collide unpredictably on a
 * case-insensitive one).
 */
function seedPathFor(address: string): string {
  if (!isQrlAddress(address)) throw new Error('invalid wallet address');
  return path.join(seedsDir(), `${address.toLowerCase()}.json`);
}

// Monotonic per-process sequence for unique temp-file names (see writeSeed).
let tmpSeq = 0;
function nextTmpSeq(): number {
  return tmpSeq++;
}

async function readEnvelopeFile(p: string): Promise<EncryptedSeed | null> {
  let raw: string;
  try {
    raw = await fs.readFile(p, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isEncryptedSeed(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Atomic replace: write + fsync a 0600 temp file, then rename over target.
 * The temp name is UNIQUE per process (pid + a monotonic counter) so two
 * concurrent atomicWrite calls to the same path cannot clobber a shared
 * `${p}.tmp` and rename a half-written file into place; the final rename is
 * atomic. The single-instance lock guarantees one process, so pid+counter is
 * collision-free. */
async function atomicWrite(p: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.${nextTmpSeq()}.tmp`;
  const handle = await fs.open(tmp, 'w', 0o600); // 0600: owner read/write only
  try {
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => undefined);
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
  await handle.close();
  try {
    await fs.rename(tmp, p);
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

// ---- wallet listing / lookup ------------------------------------------------

export interface SeedListing {
  seeds: EncryptedSeed[];
  /** False when one of the two silent degradations below may hide a wallet. */
  complete: boolean;
}

/** Every readable wallet envelope on disk, ordered by creation time.
 *
 * Error contract: this list is AUTHORITATIVE for consumers (the renderer
 * destructively reconciles its account list against it; the settings panel's
 * remove UI keys off it), so an I/O failure must THROW rather than masquerade
 * as "no wallets": a swallowed EACCES/EBUSY (antivirus lock on userData is a
 * classic) would read as every wallet having been removed. Only two
 * degradations stay silent: a missing seeds directory (nothing provisioned
 * yet) and a file with corrupt CONTENT (unparsable/wrong shape), skipped so
 * one damaged envelope cannot hide the rest. Both make the listing incomplete,
 * for a consumer that would erase something for good. */
export async function readSeedListing(): Promise<SeedListing> {
  let names: string[];
  try {
    names = await fs.readdir(seedsDir());
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { seeds: [], complete: false };
    throw err;
  }
  let complete = true;
  // Read every envelope concurrently rather than serially.
  const jsonNames = names.filter((name) => name.endsWith('.json'));
  const read = await Promise.all(
    jsonNames.map(async (name) => {
      try {
        const raw = await fs.readFile(path.join(seedsDir(), name), 'utf8');
        try {
          const parsed: unknown = JSON.parse(raw);
          if (isEncryptedSeed(parsed)) return parsed;
        } catch {
          // Not JSON: as corrupt as a wrong shape.
        }
        complete = false; // corrupt content: skip this envelope, keep the rest
        return null;
      } catch (err) {
        // Deleted between readdir and read (a concurrent removal): fine.
        if (errorCode(err) === 'ENOENT') return null;
        throw err; // real I/O failure: the listing must fail loudly
      }
    }),
  );
  const seeds = read.filter((s): s is EncryptedSeed => s !== null);
  // Fall back to 0 for a missing createdAt so the comparator never returns NaN
  // (a legacy/hand-edited envelope could lack it), keeping the sort stable.
  seeds.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  return { seeds, complete };
}

/** The envelopes of {@link readSeedListing} alone. */
export async function listSeeds(): Promise<EncryptedSeed[]> {
  return (await readSeedListing()).seeds;
}

export async function readSeedByAddress(address: string): Promise<EncryptedSeed | null> {
  if (!isQrlAddress(address)) return null;
  return readEnvelopeFile(seedPathFor(address));
}

export async function hasAnySeed(): Promise<boolean> {
  return (await listSeeds()).length > 0;
}

// ---- active-wallet pointer ----------------------------------------------------

/**
 * The active wallet's address. Self-healing: a pointer at a missing/unreadable
 * envelope falls back to the oldest wallet on disk (and is rewritten), so a
 * stale pointer can never dead-end the unlock flow.
 */
export async function getActiveAddress(): Promise<string | null> {
  let pointed: string | null = null;
  let hasLegacyPointer = false;
  try {
    const raw = await fs.readFile(activePath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const a = isRecord(parsed) ? parsed['address'] : undefined;
    if (isQrlAddress(a)) pointed = a;
    else if (isLegacyQrlAddress(a)) hasLegacyPointer = true;
  } catch {
    /* absent or unreadable: fall through to self-heal */
  }
  if (pointed && (await readSeedByAddress(pointed))) return pointed;
  const first = (await listSeeds())[0] ?? null;
  if (first) await setActiveAddress(first.address);
  // Retain a Q+40 pointer while no current account exists. Its encrypted
  // envelope remains recoverable by a future seed-aware migration flow.
  else if (!hasLegacyPointer) await setActiveAddress(null);
  return first ? first.address : null;
}

export async function setActiveAddress(address: string | null): Promise<void> {
  if (address === null) {
    await fs.rm(activePath(), { force: true });
    return;
  }
  if (!isQrlAddress(address)) throw new Error('invalid wallet address');
  await atomicWrite(activePath(), JSON.stringify({ address }));
}

/** The active wallet's envelope (null when no wallet exists). */
export async function readActiveSeed(): Promise<EncryptedSeed | null> {
  const address = await getActiveAddress();
  return address ? readSeedByAddress(address) : null;
}

// ---- write / delete -----------------------------------------------------------

export async function writeSeed(enc: EncryptedSeed): Promise<void> {
  const p = seedPathFor(enc.address);
  // Never silently destroy an existing-but-unreadable file: quarantine it so
  // its bytes stay recoverable. (An intact wallet is protected by the explicit
  // duplicate-address checks upstream, not here.)
  let existsUnreadable = false;
  try {
    await fs.access(p);
    existsUnreadable = (await readEnvelopeFile(p)) === null;
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err;
  }
  if (existsUnreadable) {
    const quarantine = `${p}.corrupt-${Date.now()}`;
    await fs.rename(p, quarantine);
    logConsole.error(`writeSeed: quarantined unreadable seed file to ${quarantine}`);
  }
  await atomicWrite(p, JSON.stringify(enc, null, 2));
}

/**
 * Delete ONE wallet's encrypted seed from disk (the destructive "remove
 * wallet" path). Idempotent: succeeds whether or not the file exists. The blob
 * is ciphertext, so unlinking it is sufficient to make the wallet
 * unrecoverable without the recovery phrase.
 */
export async function deleteSeed(address: string): Promise<void> {
  if (!isQrlAddress(address)) return;
  await fs.rm(seedPathFor(address), { force: true });
  // Heal the pointer if it referenced the removed wallet.
  await getActiveAddress();
}

// ---- legacy migration -----------------------------------------------------------

/**
 * One-shot boot migration from the single-wallet layout (wallet/seed.json) to
 * the per-address store. A readable legacy envelope moves into seeds/ and
 * becomes the active wallet (unless one is already set); an unreadable legacy
 * file is left in place untouched (its bytes may still matter to the user).
 */
export async function migrateLegacySeed(): Promise<void> {
  const legacy = await readEnvelopeFile(legacySeedPath());
  if (!legacy) return;
  if (!(await readSeedByAddress(legacy.address))) {
    await writeSeed(legacy);
  }
  if (!(await hasActivePointer())) {
    await setActiveAddress(legacy.address);
  }
  await fs.rm(legacySeedPath(), { force: true });
  logConsole.log(`migrateLegacySeed: migrated ${legacy.address} to the multi-wallet store`);
}

async function hasActivePointer(): Promise<boolean> {
  try {
    await fs.access(activePath());
    return true;
  } catch {
    return false;
  }
}
