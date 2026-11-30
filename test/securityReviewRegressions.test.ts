/**
 * Regression tests for desktop security core fixes:
 *   - schema payload caps on UnsignedTransaction.data and SendRawTransaction.rawTx
 *   - SignerSession concurrent lock() superseding an in-flight unlock()
 *   - signWithConfirmation rejecting maxPriorityFeePerGas > maxFeePerGas
 *   - confirmSummary formatting for short tx.data and lowercase hex messages
 *   - MacKeychainVault strict Q-address validation and case-insensitive normalization
 */
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  SendRawTransactionRequestSchema,
  UnsignedTransactionSchema,
} from '../src/shared/schemas';
import { KDF_DEFAULTS, SEED_FILE_VERSION } from '../src/shared/constants';
import { isRecord } from '../src/shared/guards';
import type { EncryptedSeed } from '../src/shared/protocol';
import { aesGcmEncrypt } from '../src/signer/aead';
import { deriveKek } from '../src/signer/kdf';
import { SignerSession } from '../src/signer/session';
import { deriveSeedFromMnemonic, generateMnemonic } from '../src/signer/signing';
import { summariseSignatureRequest } from '../src/main/confirmSummary';
import { signWithConfirmation } from '../src/main/signatureRequest';
import { pinnedNetwork } from '../src/main/config';
import { MacKeychainVault } from '../src/keyvault/macKeychainVault';

const ADDRESS_A = `Q${'aB'.repeat(64)}`;
const ADDRESS_B = `Q${'cD'.repeat(64)}`;
const { chainId: EXPECTED_CHAIN_ID, genesisHash: EXPECTED_GENESIS_HASH } = pinnedNetwork();

test('UnsignedTransactionSchema caps calldata and SendRawTransactionRequestSchema validates byte-aligned bounded hex', () => {
  const baseTx = {
    from: ADDRESS_A,
    to: ADDRESS_B,
    value: '0',
    nonce: 1,
    gas: '21000',
    maxFeePerGas: '100',
    maxPriorityFeePerGas: '10',
    chainId: EXPECTED_CHAIN_ID,
    type: '0x2' as const,
  };
  const maxData = `0x${'ab'.repeat(128 * 1024)}`;
  assert.equal(UnsignedTransactionSchema.safeParse({ ...baseTx, data: maxData }).success, true);
  assert.equal(
    UnsignedTransactionSchema.safeParse({ ...baseTx, data: `${maxData}00` }).success,
    false,
  );

  assert.equal(SendRawTransactionRequestSchema.safeParse({ rawTx: '0xdeadbeef' }).success, true);
  assert.equal(SendRawTransactionRequestSchema.safeParse({ rawTx: '0xabc' }).success, false);
  assert.equal(SendRawTransactionRequestSchema.safeParse({ rawTx: '0x' }).success, false);
  assert.equal(
    SendRawTransactionRequestSchema.safeParse({
      rawTx: `0x${'aa'.repeat(256 * 1024 + 1)}`,
    }).success,
    false,
  );
});

test('SignerSession lock() supersedes an in-flight async unlock()', async () => {
  const mnemonic = generateMnemonic();
  const { hexSeed, address } = deriveSeedFromMnemonic(mnemonic);
  const salt = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  const kdf = { ...KDF_DEFAULTS, memoryCost: 32768, timeCost: 2 };
  const kek = await deriveKek('secret-pass', salt, kdf);
  const seedEnv = aesGcmEncrypt(Buffer.from(hexSeed, 'utf8'), kek);
  const mnEnv = aesGcmEncrypt(Buffer.from(mnemonic, 'utf8'), kek);
  const encrypted: EncryptedSeed = {
    version: SEED_FILE_VERSION,
    address,
    kdf,
    salt: salt.toString('hex'),
    seed: {
      iv: seedEnv.iv.toString('hex'),
      ciphertext: seedEnv.ciphertext.toString('hex'),
      tag: seedEnv.tag.toString('hex'),
    },
    mnemonic: {
      iv: mnEnv.iv.toString('hex'),
      ciphertext: mnEnv.ciphertext.toString('hex'),
      tag: mnEnv.tag.toString('hex'),
    },
    createdAt: Date.now(),
  };

  const session = new SignerSession(() => undefined);
  const unlockPromise = session.unlock(encrypted, 60_000, { password: 'secret-pass' }, Date.now());
  // Call lock() synchronously while deriveKek is running on the libuv worker pool.
  session.lock();
  await assert.rejects(unlockPromise, /unlock superseded/);
  assert.equal(session.unlocked, false);
  assert.equal(session.address, null);
});

test('signWithConfirmation rejects transactions whose priority fee exceeds maxFeePerGas', async () => {
  const realFetch = globalThis.fetch;
  let confirmCalled = false;
  globalThis.fetch = (_input: string | URL | Request, init?: { body?: unknown }) => {
    const req: unknown = JSON.parse(String(init?.body));
    assert.ok(isRecord(req));
    const id = req['id'];
    const method = req['method'];
    const params = req['params'];
    const result =
      method === 'qrl_chainId'
        ? `0x${EXPECTED_CHAIN_ID.toString(16)}`
        : method === 'qrl_getBlockByNumber' && Array.isArray(params) && params[0] === '0x0'
          ? { hash: EXPECTED_GENESIS_HASH }
          : { gasLimit: '0x1c9c380', baseFeePerGas: '0x7' };
    return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id, result })));
  };
  try {
    await assert.rejects(
      signWithConfirmation(
        {
          kind: 'transaction',
          tx: {
            from: ADDRESS_A,
            to: ADDRESS_B,
            value: '0',
            nonce: 0,
            gas: '21000',
            maxFeePerGas: '100',
            maxPriorityFeePerGas: '101',
            chainId: EXPECTED_CHAIN_ID,
            type: '0x2',
          },
        },
        {
          signer: {
            status: () =>
              Promise.resolve({ unlocked: true, address: ADDRESS_A, unlockExpiresAt: null }),
            sign: () => Promise.reject(new Error('signer must not be called')),
          },
          confirm: () => {
            confirmCalled = true;
            return Promise.resolve(true);
          },
        },
      ),
      /priority fee exceeds maxFeePerGas/,
    );
    assert.equal(confirmCalled, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('summariseSignatureRequest omits ellipsis on short calldata and lowercases hex messages', () => {
  const txSummary = summariseSignatureRequest({
    kind: 'transaction',
    tx: {
      from: ADDRESS_A,
      to: ADDRESS_B,
      value: '0',
      nonce: 1,
      gas: '21000',
      maxFeePerGas: '100',
      maxPriorityFeePerGas: '10',
      chainId: EXPECTED_CHAIN_ID,
      type: '0x2',
      data: '0x1234',
    },
  });
  const detail = txSummary.pages.join('\n');
  assert.match(detail, /Data:\s+0x1234(?:\n|$)/);
  assert.doesNotMatch(detail, /0x1234…/);

  const msgSummary = summariseSignatureRequest({
    kind: 'message',
    signer: ADDRESS_A,
    messageHex: '0xFFFEABCD',
  });
  const msgDetail = msgSummary.pages.join('\n');
  assert.match(msgDetail, /fffeabcd/);
  assert.doesNotMatch(msgDetail, /FFFEABCD/);
});

test(
  'MacKeychainVault validates Q-addresses and normalizes account casing',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mac-keychain-vault-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const logFile = path.join(dir, 'calls.log');
    const helper = path.join(dir, 'helper.sh');
    await writeFile(
      helper,
      `#!/bin/sh
echo "$1|$2|$3" >> "${logFile}"
if [ "$1" = "has" ]; then
  echo "yes"
elif [ "$1" = "get" ]; then
  echo "deadbeef"
else
  echo "ok"
fi
`,
      'utf8',
    );
    await chmod(helper, 0o700);
    const vault = new MacKeychainVault({ helperPath: helper, signed: true });

    await assert.rejects(vault.store('../evil', 'deadbeef'), /invalid wallet address/);
    assert.equal(await vault.has('../evil'), false);
    assert.equal(await vault.retrieve('../evil'), null);
    await vault.delete('../evil');

    await vault.store(ADDRESS_A, 'deadbeef');
    assert.equal(await vault.has(ADDRESS_A), true);
    assert.equal(await vault.retrieve(ADDRESS_A), 'deadbeef');
    await vault.delete(ADDRESS_A);

    const logged = (await readFile(logFile, 'utf8')).trim().split('\n');
    const lower = ADDRESS_A.toLowerCase();
    assert.equal(logged[0], `store|com.digitalguards.qrlwallet.desktop.kek|${lower}`);
    assert.equal(logged[1], `has|com.digitalguards.qrlwallet.desktop.kek|${lower}`);
    assert.equal(logged[2], `get|com.digitalguards.qrlwallet.desktop.kek|${lower}`);
  },
);
