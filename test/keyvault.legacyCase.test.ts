/**
 * Key vault items written under a mixed-case address before accounts were
 * lower-cased (src/keyvault/macKeychainVault.ts, src/keyvault/safeStorageVault.ts):
 * a miss under the lower-case name falls back to the original spelling, and
 * delete removes both spellings.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

register(new URL('./safeStorageMockLoader.mjs', import.meta.url));
const { MacKeychainVault } = await import('../src/keyvault/macKeychainVault');
const { SafeStorageVault } = await import('../src/keyvault/safeStorageVault');

const MIXED = `Q${'aB'.repeat(64)}`;
const LOWER = MIXED.toLowerCase();
const SERVICE = 'com.digitalguards.qrlwallet.desktop.kek';

type HelperRun = (args: string[], stdin?: string) => Promise<string>;

/** The keychain helper's verbs over items stored per account, case-sensitively. */
function keychainStub(items: Map<string, string>, calls: string[]): HelperRun {
  return (args, stdin) => {
    const [verb, service, account] = args;
    assert.equal(service, SERVICE);
    assert.ok(account !== undefined);
    calls.push(`${String(verb)}|${account}`);
    if (verb === 'store') {
      items.set(account, stdin ?? '');
      return Promise.resolve('ok');
    }
    if (verb === 'get') {
      const kek = items.get(account);
      return kek === undefined ? Promise.reject(new Error('item not found')) : Promise.resolve(kek);
    }
    if (verb === 'has') return Promise.resolve(items.has(account) ? 'yes' : 'no');
    if (verb === 'delete') {
      items.delete(account);
      return Promise.resolve('ok');
    }
    return Promise.reject(new Error('unknown verb'));
  };
}

test('MacKeychainVault reads a legacy mixed-case item and deletes both spellings', async () => {
  const vault = new MacKeychainVault({ helperPath: 'unused-helper', signed: true });
  const items = new Map([[MIXED, 'legacy-kek']]);
  const calls: string[] = [];
  // The helper's run() is the vault's only I/O; an own property shadows it.
  assert.ok(Reflect.set(vault, 'run', keychainStub(items, calls)));

  assert.equal(await vault.retrieve(MIXED), 'legacy-kek');
  assert.deepEqual(calls, [`get|${LOWER}`, `get|${MIXED}`]);
  assert.equal(await vault.has(MIXED), true);

  items.set(LOWER, 'current-kek');
  assert.equal(await vault.retrieve(MIXED), 'current-kek', 'the lower-case item wins');
  await vault.delete(MIXED);
  assert.equal(items.size, 0, 'both spellings deleted');
});

test(
  'SafeStorageVault reads a legacy mixed-case file and deletes both spellings',
  {
    skip:
      process.platform === 'darwin' || process.platform === 'win32'
        ? 'both spellings name one file on a case-insensitive file system'
        : false,
  },
  async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'safe-storage-vault-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const vault = new SafeStorageVault(dir);
    await writeFile(path.join(dir, `kek-${MIXED}.bin`), Buffer.from('enc:legacy-kek', 'utf8'));

    assert.equal(await vault.retrieve(MIXED), 'legacy-kek');
    assert.equal(await vault.has(MIXED), true);

    await vault.store(MIXED, 'current-kek');
    assert.deepEqual((await readdir(dir)).sort(), [`kek-${LOWER}.bin`, `kek-${MIXED}.bin`].sort());
    assert.equal(await vault.retrieve(MIXED), 'current-kek', 'the lower-case file wins');

    await vault.delete(MIXED);
    assert.deepEqual(await readdir(dir), [], 'both spellings deleted');
  },
);
