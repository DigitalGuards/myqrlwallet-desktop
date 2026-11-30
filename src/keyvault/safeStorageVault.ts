/**
 * safeStorage-backed vault (cross-platform, NO user-presence gate).
 *
 * Electron's safeStorage encrypts with an OS-held key: DPAPI (per-user) on
 * Windows, the login keychain on macOS, and libsecret on Linux. We persist the
 * resulting ciphertext to a 0600 file under userData.
 *
 * HONEST CAVEAT (surfaced in the UI and THREAT_MODEL.md): this protects the KEK
 * from OTHER apps / at rest, but NOT from other code running as the SAME user,
 * and it never prompts for Touch ID/passcode. It is the Windows v1 "interim
 * per-user DPAPI wrap" from the research, and a convenience layer only. The
 * macOS user-presence path lives in MacKeychainVault.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { isQrlAddress } from '../shared/address';
import { errorCode } from '../shared/guards';
import type { KeyVault } from './index';

let tmpSeq = 0;

export class SafeStorageVault implements KeyVault {
  readonly label = 'OS safeStorage (no Touch ID; same-user readable)';
  readonly hardwareBacked = false;

  constructor(private readonly dir: string) {}

  private file(account: string): string {
    if (!isQrlAddress(account)) throw new Error('invalid wallet address');
    return path.join(this.dir, `kek-${account.toLowerCase()}.bin`);
  }

  private legacyFile(account: string): string | null {
    if (!isQrlAddress(account)) return null;
    const lower = account.toLowerCase();
    return account === lower ? null : path.join(this.dir, `kek-${account}.bin`);
  }

  isAvailable(): Promise<boolean> {
    try {
      return Promise.resolve(safeStorage.isEncryptionAvailable());
    } catch {
      return Promise.resolve(false);
    }
  }

  async store(account: string, kekHex: string): Promise<void> {
    const target = this.file(account);
    const enc = safeStorage.encryptString(kekHex);
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${process.pid}.${tmpSeq++}.tmp`;
    const handle = await fs.open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(enc);
      await handle.sync();
    } catch (err) {
      await handle.close().catch(() => undefined);
      await fs.unlink(tmp).catch(() => undefined);
      throw err;
    }
    await handle.close();
    try {
      await fs.rename(tmp, target);
    } catch (err) {
      await fs.unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  async retrieve(account: string): Promise<string | null> {
    if (!isQrlAddress(account)) return null;
    const candidates = [this.file(account)];
    const legacy = this.legacyFile(account);
    if (legacy) candidates.push(legacy);
    for (const candidate of candidates) {
      try {
        const enc = await fs.readFile(candidate);
        return safeStorage.decryptString(enc);
      } catch (err) {
        if (errorCode(err) === 'ENOENT') continue;
        return null;
      }
    }
    return null;
  }

  async has(account: string): Promise<boolean> {
    if (!isQrlAddress(account)) return false;
    const candidates = [this.file(account)];
    const legacy = this.legacyFile(account);
    if (legacy) candidates.push(legacy);
    for (const candidate of candidates) {
      try {
        await fs.access(candidate);
        return true;
      } catch {
        /* try legacy candidate if any */
      }
    }
    return false;
  }

  async delete(account: string): Promise<void> {
    if (!isQrlAddress(account)) return;
    await fs.rm(this.file(account), { force: true });
    const legacy = this.legacyFile(account);
    if (legacy) await fs.rm(legacy, { force: true });
  }
}
