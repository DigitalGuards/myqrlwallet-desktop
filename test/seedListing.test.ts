/**
 * What the wallet listing says about itself: a consumer that erases something
 * for good may rely on it only when no wallet can be missing from it.
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { KDF_DEFAULTS, SEED_FILE_VERSION } from '../src/shared/constants';
import type { EncryptedSeed } from '../src/shared/protocol';

register(new URL('./nativeIpcMockLoader.mjs', import.meta.url));
const electron = await import('electron');
const { deleteSeed, listSeeds, readSeedListing, writeSeed } = await import('../src/main/seedFile');

function envelope(letter: string): EncryptedSeed {
  return {
    version: SEED_FILE_VERSION,
    address: `Q${letter.repeat(128)}`,
    kdf: KDF_DEFAULTS,
    salt: '00'.repeat(16),
    seed: { iv: '00'.repeat(12), tag: '00'.repeat(16), ciphertext: '01' },
    mnemonic: { iv: '00'.repeat(12), tag: '00'.repeat(16), ciphertext: '02' },
  };
}

test('a listing is complete unless a file or the folder may hide a wallet', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'seed-listing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(electron.app, 'getPath', () => directory);
  const one = envelope('1');
  const two = envelope('2');
  const file = path.join(directory, 'wallet/seeds', `${two.address.toLowerCase()}.json`);
  const listing = async () => {
    const { seeds, complete } = await readSeedListing();
    assert.deepEqual(await listSeeds(), seeds);
    return { wallets: seeds.map(({ address }) => address).sort(), complete };
  };

  // No folder: nothing was provisioned, or somebody moved it away.
  assert.deepEqual(await listing(), { wallets: [], complete: false });

  await writeSeed(one);
  await writeSeed(two);
  const both = { wallets: [one.address, two.address], complete: true };
  assert.deepEqual(await listing(), both);

  const intact = await readFile(file, 'utf8');
  for (const damaged of [intact.slice(0, 40), '', '{}', 'null']) {
    await writeFile(file, damaged);
    assert.deepEqual(await listing(), { wallets: [one.address], complete: false }, damaged);
  }
  await writeFile(file, intact);
  assert.deepEqual(await listing(), both);

  // Removed wallets are gone, down to the last one.
  await deleteSeed(two.address);
  assert.deepEqual(await listing(), { wallets: [one.address], complete: true });
  await deleteSeed(one.address);
  assert.deepEqual(await listing(), { wallets: [], complete: true });
});
