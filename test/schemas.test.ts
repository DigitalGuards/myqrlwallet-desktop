import { payloadWith } from './typedDataFixtures';
/**
 * IPC boundary-validation test. Security invariant #4 (CLAUDE.md): every IPC
 * handler zod-PARSES its argument before acting, so malformed / oversized /
 * extra-keyed payloads from a (possibly compromised) renderer are rejected at
 * the boundary, never reaching crypto code. These are pure schema checks, so
 * they run under `node --test --import tsx` with no Electron.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BuildTransactionRequestSchema,
  CreateWalletRequestSchema,
  GetBalanceRequestSchema,
  ImportWalletRequestSchema,
  PasswordSchema,
  RemoveWalletRequestSchema,
  SendRawTransactionRequestSchema,
  SetActiveWalletRequestSchema,
  SignatureRequestSchema,
  SignatureResultSchema,
  UnlockRequestSchema,
  UnsignedTransactionSchema,
  parseSignatureResultForRequest,
} from '../src/shared/schemas';
import { isLegacyQrlAddress, isQrlAddress } from '../src/shared/address';

const ADDR = 'Q' + 'a'.repeat(128);
const ADDR2 = 'Q' + 'b'.repeat(128);

test('address helpers separate current accounts from preserved legacy metadata', () => {
  assert.equal(isQrlAddress(ADDR), true);
  assert.equal(isQrlAddress('Q' + 'a'.repeat(40)), false);
  assert.equal(isLegacyQrlAddress('Q' + 'a'.repeat(40)), true);
  assert.equal(isLegacyQrlAddress(ADDR), false);
});

const validTx = {
  from: ADDR,
  to: ADDR2,
  value: '1000',
  nonce: 0,
  gas: '21000',
  maxFeePerGas: '2000000000',
  maxPriorityFeePerGas: '1000000000',
  chainId: 1337,
  type: '0x2' as const,
};

test('GetBalanceRequest accepts a valid Q-address and rejects junk + extra keys', () => {
  assert.equal(GetBalanceRequestSchema.safeParse({ address: ADDR }).success, true);
  assert.equal(GetBalanceRequestSchema.safeParse({ address: '0xdeadbeef' }).success, false);
  assert.equal(GetBalanceRequestSchema.safeParse({ address: ADDR + 'ff' }).success, false);
  assert.equal(
    GetBalanceRequestSchema.safeParse({ address: 'Q' + 'a'.repeat(40) }).success,
    false,
    'legacy 20-byte address rejected',
  );
  // .strict(): an unexpected extra field fails the whole parse.
  assert.equal(GetBalanceRequestSchema.safeParse({ address: ADDR, evil: 1 }).success, false);
});

test('BuildTransactionRequest defaults feeLevel, bounds data, and rejects bad levels', () => {
  const ok = BuildTransactionRequestSchema.safeParse({ from: ADDR, to: ADDR2, value: '10' });
  assert.equal(ok.success, true);
  assert.equal(ok.data.feeLevel, 'medium', 'feeLevel defaults to medium');

  assert.equal(
    BuildTransactionRequestSchema.safeParse({
      from: ADDR,
      to: ADDR2,
      value: '10',
      feeLevel: 'ludicrous',
    }).success,
    false,
    'an unknown fee level is rejected',
  );
  assert.equal(
    BuildTransactionRequestSchema.safeParse({ from: ADDR, to: ADDR2, value: 'not-a-number' })
      .success,
    false,
    'value must be a decimal string',
  );
  const hugeData = '0x' + 'a'.repeat(2 * 128 * 1024 + 2);
  assert.equal(
    BuildTransactionRequestSchema.safeParse({ from: ADDR, to: ADDR2, value: '10', data: hugeData })
      .success,
    false,
    'oversized calldata is rejected',
  );
});

test('UnsignedTransaction enforces a complete type-2 shape', () => {
  assert.equal(UnsignedTransactionSchema.safeParse(validTx).success, true);
  assert.equal(
    UnsignedTransactionSchema.safeParse({ ...validTx, nonce: -1 }).success,
    false,
    'negative nonce rejected',
  );
  const { maxFeePerGas: _omit, ...missingFee } = validTx;
  assert.equal(
    UnsignedTransactionSchema.safeParse(missingFee).success,
    false,
    'missing maxFeePerGas rejected',
  );
  assert.equal(
    UnsignedTransactionSchema.safeParse({ ...validTx, chainId: 0 }).success,
    false,
    'chainId must be positive',
  );
});

test('SignatureRequest validates each arm and bounds payload size', () => {
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'transaction', tx: validTx }).success,
    true,
  );
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'message', messageHex: '0xdeadbeef', signer: ADDR })
      .success,
    true,
  );
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'message', messageHex: '0xdeadbeef' }).success,
    false,
    'message arm requires the signer binding',
  );
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'typedData', payload: {} }).success,
    false,
    'typedData arm requires the signer binding',
  );
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'nonsense', tx: validTx }).success,
    false,
    'unknown kind rejected by the discriminated union',
  );
  const hugeMessage = '0x' + 'a'.repeat(2 * 64 * 1024 + 2);
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'message', messageHex: hugeMessage, signer: ADDR })
      .success,
    false,
    'oversized message rejected',
  );
  const hugePayload = {
    kind: 'typedData',
    payload: { big: 'a'.repeat(70 * 1024) },
    signer: ADDR,
  };
  assert.equal(
    SignatureRequestSchema.safeParse(hugePayload).success,
    false,
    'oversized typedData payload rejected',
  );
});

test('SignatureResult strictly validates message identity material and request binding', () => {
  const request = { kind: 'message', messageHex: '0xab', signer: ADDR } as const;
  const result = {
    kind: 'message' as const,
    signature: `0x${'ab'.repeat(4627)}`,
    publicKey: `0x${'cd'.repeat(2592)}`,
    descriptor: '0x010000',
    signer: ADDR,
    digest: `0x${'ef'.repeat(64)}`,
    schemeVersion: 'QRL-SIGN-MSG-v1' as const,
  };

  assert.equal(SignatureResultSchema.safeParse(result).success, true);
  assert.deepEqual(parseSignatureResultForRequest(result, request), result);
  assert.equal(
    SignatureResultSchema.safeParse({ ...result, descriptor: undefined }).success,
    false,
    'descriptor is mandatory',
  );
  assert.equal(
    SignatureResultSchema.safeParse({ ...result, descriptor: '0x020000' }).success,
    false,
    'non-ML-DSA descriptor rejected',
  );
  assert.equal(
    SignatureResultSchema.safeParse({ ...result, publicKey: '0x00' }).success,
    false,
    'wrong public-key length rejected',
  );
  assert.equal(
    SignatureResultSchema.safeParse({ ...result, extra: true }).success,
    false,
    'extra response keys rejected',
  );
  assert.throws(
    () => parseSignatureResultForRequest({ ...result, signer: ADDR2 }, request),
    /different account/,
  );
  assert.throws(
    () =>
      parseSignatureResultForRequest(
        {
          kind: 'transaction',
          signature: '0xab',
          rawTransaction: '0xab',
          signer: ADDR,
        },
        request,
      ),
    /different request kind/,
  );
});

test('SignatureResult requires identical transaction aliases and a fixed-width hash', () => {
  const result = {
    kind: 'transaction' as const,
    signature: '0xabcd',
    rawTransaction: '0xabcd',
    signer: ADDR,
    transactionHash: `0x${'12'.repeat(32)}`,
  };
  assert.equal(SignatureResultSchema.safeParse(result).success, true);
  assert.equal(
    SignatureResultSchema.safeParse({ ...result, rawTransaction: '0xabce' }).success,
    false,
    'transaction aliases must match exactly',
  );
  assert.equal(
    SignatureResultSchema.safeParse({ ...result, transactionHash: `0x${'12'.repeat(64)}` })
      .success,
    true,
    'the Keccak-512 network returns a 64-byte transaction hash',
  );
  for (const bad of ['0x12', `0x${'12'.repeat(48)}`, `0x${'12'.repeat(65)}`]) {
    assert.equal(
      SignatureResultSchema.safeParse({ ...result, transactionHash: bad }).success,
      false,
      'transaction hash must be exactly 32 or 64 bytes',
    );
  }
});

test('SendRawTransactionRequest requires 0x-prefixed hex', () => {
  assert.equal(SendRawTransactionRequestSchema.safeParse({ rawTx: '0xabcdef' }).success, true);
  assert.equal(SendRawTransactionRequestSchema.safeParse({ rawTx: 'abcdef' }).success, false);
  assert.equal(SendRawTransactionRequestSchema.safeParse({ rawTx: '0xzz' }).success, false);
});

test('Password + provisioning schemas bound their inputs', () => {
  assert.equal(PasswordSchema.safeParse('').success, false, 'empty password rejected');
  assert.equal(
    PasswordSchema.safeParse('a'.repeat(1025)).success,
    false,
    'over-long password rejected',
  );
  assert.equal(PasswordSchema.safeParse('a decent password').success, true);

  const create = CreateWalletRequestSchema.safeParse({ password: 'pw' });
  assert.equal(create.success, true);
  assert.equal(create.data.useKeychain, false, 'useKeychain defaults to false');
});

test('ImportWalletRequest takes exactly one of mnemonic or hexSeed', () => {
  const hexSeed = '0x' + 'ab'.repeat(51);
  assert.equal(
    ImportWalletRequestSchema.safeParse({ mnemonic: 'word '.repeat(31) + 'word', password: 'pw' })
      .success,
    true,
    'mnemonic-only accepted',
  );
  assert.equal(
    ImportWalletRequestSchema.safeParse({ hexSeed, password: 'pw' }).success,
    true,
    'hexSeed-only accepted',
  );
  assert.equal(
    ImportWalletRequestSchema.safeParse({ password: 'pw' }).success,
    false,
    'neither source rejected',
  );
  assert.equal(
    ImportWalletRequestSchema.safeParse({ mnemonic: 'words', hexSeed, password: 'pw' }).success,
    false,
    'both sources rejected',
  );
  assert.equal(
    ImportWalletRequestSchema.safeParse({ hexSeed: '0x' + 'ab'.repeat(50), password: 'pw' })
      .success,
    false,
    'wrong-length hexSeed rejected',
  );
  assert.equal(
    ImportWalletRequestSchema.safeParse({ hexSeed: 'zz'.repeat(51), password: 'pw' }).success,
    false,
    'non-hex hexSeed rejected',
  );
});

test('Unlock / removeWallet / setActiveWallet multi-wallet arguments', () => {
  assert.equal(UnlockRequestSchema.safeParse({}).success, true, 'bare unlock (keychain) accepted');
  assert.equal(
    UnlockRequestSchema.safeParse({ password: 'pw', address: ADDR }).success,
    true,
    'unlock with target address accepted',
  );
  assert.equal(
    UnlockRequestSchema.safeParse({ address: 'not-an-address' }).success,
    false,
    'malformed unlock address rejected',
  );

  assert.equal(
    RemoveWalletRequestSchema.safeParse(undefined).success,
    true,
    'argless removeWallet (active wallet) accepted for back-compat',
  );
  assert.equal(RemoveWalletRequestSchema.safeParse({ address: ADDR }).success, true);
  assert.equal(
    RemoveWalletRequestSchema.safeParse({ address: ADDR, extra: 1 }).success,
    false,
    'extra keys rejected',
  );

  assert.equal(SetActiveWalletRequestSchema.safeParse({ address: ADDR }).success, true);
  assert.equal(
    SetActiveWalletRequestSchema.safeParse({}).success,
    false,
    'setActiveWallet requires an address',
  );
});

test('SignatureRequest rejects arm-mixing, extra keys and empty typed-data payloads', () => {
  // Strict discriminated union: a message arm carrying a tx field is rejected.
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'message', messageHex: '0xab', tx: validTx }).success,
    false,
    'arm-mixing rejected',
  );
  // .strict(): an extra key on the transaction arm is rejected.
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'transaction', tx: validTx, foo: 1 }).success,
    false,
    'extra key rejected',
  );
  // Empty message bytes are valid; typed data requires its complete signed structure.
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'message', messageHex: '0x', signer: ADDR }).success,
    true,
  );
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'typedData', payload: {}, signer: ADDR }).success,
    false,
  );
  // The message bound is on the TOTAL string length (incl. the 0x prefix).
  const maxLen = 2 * 64 * 1024;
  assert.equal(
    SignatureRequestSchema.safeParse({
      kind: 'message',
      messageHex: '0x' + 'a'.repeat(maxLen - 2),
      signer: ADDR,
    }).success,
    true,
    'message at the length bound is accepted',
  );
  assert.equal(
    SignatureRequestSchema.safeParse({
      kind: 'message',
      messageHex: '0x' + 'a'.repeat(maxLen),
      signer: ADDR,
    }).success,
    false,
    'message over the length bound is rejected',
  );
});

test('BuildTransactionRequest accepts only a canonical positive dApp gas limit', () => {
  const withGas = (gas: unknown): boolean =>
    BuildTransactionRequestSchema.safeParse({ from: ADDR, to: ADDR2, value: '10', gas }).success;

  assert.equal(withGas('250000'), true, 'a plain decimal gas limit is accepted');
  assert.equal(withGas('1'), true, 'the smallest positive limit is accepted');
  assert.equal(withGas('9'.repeat(18)), true, '18 digits is the cap and is accepted');

  assert.equal(withGas('0'), false, 'zero can never produce an executable transaction');
  assert.equal(withGas('0250000'), false, 'leading zeros are not canonical');
  assert.equal(withGas('0x3d090'), false, 'hex quantities are rejected; the field is decimal');
  assert.equal(withGas('-250000'), false, 'a negative limit is rejected');
  assert.equal(withGas(' 250000'), false, 'surrounding whitespace is rejected');
  assert.equal(withGas('250000\n'), false, 'a trailing newline is rejected');
  assert.equal(withGas('2.5e5'), false, 'exponent notation is rejected');
  assert.equal(withGas('9'.repeat(19)), false, 'past the 18-digit cap is rejected');
  assert.equal(withGas(250000), false, 'a number is rejected; the wire form is a string');
  assert.equal(withGas(null), false, 'null is rejected');

  const absent = BuildTransactionRequestSchema.safeParse({
    from: ADDR,
    to: ADDR2,
    value: '10',
  });
  assert.equal(absent.success, true);
  assert.equal(absent.data.gas, undefined, 'gas stays optional');

  // .strict() means an OLDER main rejects the whole request when a newer
  // renderer adds an unknown field. That is exactly why the bridge advertises
  // `features.dappGasLimit`; assert the strictness the guard exists for.
  assert.equal(
    BuildTransactionRequestSchema.safeParse({
      from: ADDR,
      to: ADDR2,
      value: '10',
      gasLimit: '250000',
    }).success,
    false,
    'an unknown gas-ish key is rejected at the boundary',
  );
});

test('UnsignedTransaction requires a canonical gas limit on the signing path', () => {
  const withGas = (gas: unknown): boolean =>
    UnsignedTransactionSchema.safeParse({ ...validTx, gas }).success;

  assert.equal(withGas('21000'), true);
  assert.equal(withGas('350000'), true);

  // REQUEST_SIGNATURE takes a renderer-supplied transaction, and the gas limit
  // it carries drives the fee and max cost the user is shown. A second
  // spelling of the same number, or a value no build could have produced, must
  // die at the boundary before it can be displayed or signed.
  assert.equal(withGas('0'), false, 'a zero gas limit can never execute');
  assert.equal(withGas('000000000000350000'), false, 'leading zeros are a second spelling');
  assert.equal(withGas('9'.repeat(80)), false, 'an 80-digit limit is rejected');
  assert.equal(withGas('9'.repeat(19)), false, 'past the 18-digit cap is rejected');
  assert.equal(withGas('9'.repeat(18)), true, '18 digits is the cap and is accepted');
  assert.equal(withGas('0x55730'), false, 'hex is rejected; the field is decimal');
  assert.equal(withGas(350000), false, 'a number is rejected; the wire form is a string');
  assert.equal(withGas(' 350000'), false, 'surrounding whitespace is rejected');

  // The same bound reaches the full signing request, which is what the IPC
  // handler actually parses.
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'transaction', tx: { ...validTx, gas: '0' } }).success,
    false,
    'the signing request inherits the gas bound',
  );
  assert.equal(
    SignatureRequestSchema.safeParse({
      kind: 'transaction',
      tx: { ...validTx, gas: '9'.repeat(80) },
    }).success,
    false,
  );
});

test('Decimal + hex + address boundary values', () => {
  // Zero transfer and leading-zero decimals are valid amounts.
  assert.equal(
    BuildTransactionRequestSchema.safeParse({ from: ADDR, to: ADDR2, value: '0' }).success,
    true,
  );
  assert.equal(
    BuildTransactionRequestSchema.safeParse({ from: ADDR, to: ADDR2, value: '0001' }).success,
    true,
  );
  // Mixed-case Q-address is accepted; checksum validation belongs at the wallet boundary.
  assert.equal(
    GetBalanceRequestSchema.safeParse({ address: 'Q' + 'a'.repeat(64) + 'A'.repeat(64) }).success,
    true,
    'mixed-case address accepted',
  );
  // Calldata: bare even-length hex ok; odd-length (incl. 0x parity) rejected.
  assert.equal(
    BuildTransactionRequestSchema.safeParse({ from: ADDR, to: ADDR2, value: '1', data: 'abcd' })
      .success,
    true,
    'bare even hex calldata accepted',
  );
  assert.equal(
    BuildTransactionRequestSchema.safeParse({ from: ADDR, to: ADDR2, value: '1', data: '0xabc' })
      .success,
    false,
    'odd-length hex calldata rejected',
  );
});

// ---------------------------------------------------------------------------
// dApp origin block (desktop dApp-connect provenance on signature requests)
// ---------------------------------------------------------------------------

const validOrigin = {
  via: 'dapp' as const,
  name: 'QuantaPool',
  url: 'https://quantapool.com',
  channelId: 'a1b2c3d4-e5f6-a1b2-c3d4-e5f6a1b2c3d4',
};

test('SignatureRequest accepts a bounded dApp origin block on every arm', () => {
  assert.equal(
    SignatureRequestSchema.safeParse({ kind: 'transaction', tx: validTx, origin: validOrigin })
      .success,
    true,
  );
  assert.equal(
    SignatureRequestSchema.safeParse({
      kind: 'message',
      messageHex: '0xab',
      signer: ADDR,
      origin: validOrigin,
    }).success,
    true,
  );
  assert.equal(
    SignatureRequestSchema.safeParse({
      kind: 'typedData',
      payload: payloadWith(),
      signer: ADDR,
      origin: validOrigin,
    }).success,
    true,
  );
});

test('dApp origin rejects oversized, non-http(s), control-char and extra-keyed values', () => {
  const parse = (origin: unknown) =>
    SignatureRequestSchema.safeParse({ kind: 'message', messageHex: '0xab', signer: ADDR, origin })
      .success;
  // wrong discriminator
  assert.equal(parse({ ...validOrigin, via: 'wallet' }), false);
  // oversized name / url / channelId
  assert.equal(parse({ ...validOrigin, name: 'x'.repeat(65) }), false);
  assert.equal(parse({ ...validOrigin, url: 'https://a.com/' + 'x'.repeat(256) }), false);
  assert.equal(parse({ ...validOrigin, channelId: 'a'.repeat(65) }), false);
  // control chars in the display name (dialog spoofing via injected newlines)
  assert.equal(parse({ ...validOrigin, name: 'evil\nOnly approve: yes' }), false);
  assert.equal(parse({ ...validOrigin, name: 'evil\u0007bell' }), false);
  // C1 controls, Unicode line/paragraph separators, bidi marks and overrides:
  // the same dialog-spoofing class, outside the C0 range.
  assert.equal(parse({ ...validOrigin, name: 'evil\u0085next-line' }), false);
  assert.equal(parse({ ...validOrigin, name: 'evil\u2028Only approve: yes' }), false);
  assert.equal(parse({ ...validOrigin, name: 'evil\u2029para' }), false);
  assert.equal(parse({ ...validOrigin, name: 'evil\u202egnihsihp' }), false, 'RLO override');
  assert.equal(parse({ ...validOrigin, name: 'evil\u200e' }), false);
  assert.equal(parse({ ...validOrigin, name: 'evil\u2066isolate' }), false);
  // dangerous URL schemes
  assert.equal(parse({ ...validOrigin, url: 'javascript:alert(1)' }), false);
  assert.equal(parse({ ...validOrigin, url: 'file:///etc/passwd' }), false);
  assert.equal(parse({ ...validOrigin, url: 'not a url' }), false);
  // empty url allowed (sanitiser maps unusable dApp URLs to '')
  assert.equal(parse({ ...validOrigin, url: '' }), true);
  // channelId charset
  assert.equal(parse({ ...validOrigin, channelId: '../../etc' }), false);
  // extra keys rejected (.strict())
  assert.equal(parse({ ...validOrigin, extra: 1 }), false);
  // empty name rejected
  assert.equal(parse({ ...validOrigin, name: '' }), false);
});
