/**
 * Broadcast failover semantics (src/main/rpc.ts sendRawTransaction):
 *
 *   - a TRANSPORT failure on the primary (unreachable/reset/timeout/non-2xx)
 *     fails over to the secondary; the returned hash comes from there
 *   - a JSON-RPC error from the primary (a node ANSWERED and rejected the tx)
 *     surfaces immediately and the secondary is NEVER contacted
 *   - a transport failure on both endpoints throws an error that names the
 *     failing endpoint + detail (not undici's bare "fetch failed")
 *
 * fetch is mocked; the RPC endpoints are pinned via env BEFORE the module
 * import (config.ts reads env at import time), and rpc.ts is loaded with a
 * dynamic import so the pin is in place first.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { isRecord } from '../src/shared/guards';

process.env['QRL_RPC_URL'] = 'https://primary.example/api/qrl-rpc/testnet';
process.env['QRL_RPC_URL_SECONDARY'] = 'https://secondary.example/api/qrl-rpc/testnet';

const rpc = await import('../src/main/rpc');
const { pinnedNetwork } = await import('../src/main/config');
const { chainId: EXPECTED_CHAIN_ID, genesisHash: EXPECTED_GENESIS_HASH } = pinnedNetwork();

interface FetchArgs { url: string; body: unknown }
let calls: FetchArgs[] = [];
let responder: (url: string, id: unknown) => Response | Error;
let identityOverride:
  | ((url: string, method: string, id: unknown) => Response | undefined)
  | undefined;

const HASH_1 = `0x${'11'.repeat(32)}`;
const HASH_2 = `0x${'22'.repeat(32)}`;
const HASH_3 = `0x${'33'.repeat(32)}`;
const HASH_4 = `0x${'44'.repeat(32)}`;
const HASH_EXPECTED = `0x${'ee'.repeat(32)}`;
const HASH_NEVER = `0x${'ff'.repeat(32)}`;

function rpcOk(result: unknown, id: unknown = 1): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200 });
}

function rpcErr(message: string, id: unknown = 1): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }), {
    status: 200,
  });
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  identityOverride = undefined;
  globalThis.fetch = ((input: string | URL | Request, init?: { body?: unknown }) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const request: unknown = JSON.parse(String(init?.body));
    assert.ok(isRecord(request));
    const { id, method } = request;
    assert.ok(typeof method === 'string');
    const override = identityOverride?.(url, method, id);
    if (override) return Promise.resolve(override);
    if (method === 'qrl_getBlockByNumber') {
      return Promise.resolve(rpcOk({ hash: EXPECTED_GENESIS_HASH }, id));
    }
    if (method === 'qrl_chainId') {
      return Promise.resolve(rpcOk(`0x${EXPECTED_CHAIN_ID.toString(16)}`, id));
    }
    calls.push({ url, body: init?.body });
    const out = responder(url, id);
    if (out instanceof Error) return Promise.reject(out);
    return Promise.resolve(out);
  });
});

afterEach(() => {
  // Restore the real fetch so a later file in the same runner is not left with
  // this mock (node:test isolates per file, but leaking global state is a trap).
  globalThis.fetch = realFetch;
});

/** A 200 response whose body is NOT JSON (a Cloudflare challenge/error page). */
function htmlInterstitial(): Response {
  return new Response('<!DOCTYPE html><title>Just a moment...</title>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });
}

function connReset(): Error {
  // Shape of undici's failure: TypeError('fetch failed') with a coded cause.
  const cause = Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' });
  return Object.assign(new TypeError('fetch failed'), { cause });
}

test('primary transport failure fails over to the secondary', async () => {
  responder = (url, id) => (url.includes('primary') ? connReset() : rpcOk(HASH_1, id));
  const { transactionHash } = await rpc.sendRawTransaction('0xdead');
  assert.equal(transactionHash, HASH_1);
  assert.equal(calls.length, 2);
  assert.ok(calls[0]?.url.includes('primary'));
  assert.ok(calls[1]?.url.includes('secondary'));
});

test('a JSON-RPC rejection from the primary surfaces and never touches the secondary', async () => {
  responder = (url, id) =>
    url.includes('primary') ? rpcErr('nonce too low', id) : rpcOk(HASH_NEVER, id);
  await assert.rejects(rpc.sendRawTransaction('0xdead'), /nonce too low/);
  assert.equal(calls.length, 1, 'secondary must not be contacted');
});

test('a non-2xx gateway response counts as transport and fails over', async () => {
  responder = (url, id) =>
    url.includes('primary') ? new Response('bad gateway', { status: 502 }) : rpcOk(HASH_2, id);
  const { transactionHash } = await rpc.sendRawTransaction('0xdead');
  assert.equal(transactionHash, HASH_2);
  assert.equal(calls.length, 2);
});

test('transport failure on both endpoints names the endpoint and detail', async () => {
  responder = () => connReset();
  await assert.rejects(rpc.sendRawTransaction('0xdead'), (err: unknown) => {
    assert.ok(err instanceof rpc.RpcTransportError);
    assert.match(err.message, /secondary\.example/);
    assert.match(err.message, /ECONNRESET/);
    return true;
  });
  assert.equal(calls.length, 2);
});

test('reads fail over on ANY primary error, including JSON-RPC errors (unchanged semantics)', async () => {
  responder = (url, id) => (url.includes('primary') ? rpcErr('boom', id) : rpcOk('0x539', id));
  assert.equal(await rpc.getBalance(`Q${'a'.repeat(128)}`), '1337');
  assert.equal(calls.length, 2);
});

// --- 200 + non-JSON body (Cloudflare interstitial) counts as transport ------

test('a 200 non-JSON body on the primary fails over to the secondary (broadcast)', async () => {
  responder = (url, id) => (url.includes('primary') ? htmlInterstitial() : rpcOk(HASH_3, id));
  const { transactionHash } = await rpc.sendRawTransaction('0xdead');
  assert.equal(transactionHash, HASH_3);
  assert.equal(calls.length, 2, 'the HTML interstitial must trigger failover');
});

test('a 200 non-JSON body on the primary fails over (reads)', async () => {
  responder = (url, id) => (url.includes('primary') ? htmlInterstitial() : rpcOk('0x539', id));
  assert.equal(await rpc.getBalance(`Q${'a'.repeat(128)}`), '1337');
  assert.equal(calls.length, 2);
});

test('a 200 with neither result nor error counts as transport and fails over', async () => {
  responder = (url, id) =>
    url.includes('primary')
      ? new Response(JSON.stringify({ jsonrpc: '2.0', id }), { status: 200 })
      : rpcOk(HASH_4, id);
  const { transactionHash } = await rpc.sendRawTransaction('0xdead');
  assert.equal(transactionHash, HASH_4);
  assert.equal(calls.length, 2);
});

// --- duplicate-known broadcast resolves to the expected hash ----------------

test('an "already known" rejection on the failover leg resolves to the expected hash', async () => {
  // Primary times out AFTER delivering the tx; the secondary (same pool) now
  // reports it as already known. With the signer-computed hash in hand, that
  // is a successful idempotent broadcast, not a failure.
  responder = (url, id) => (url.includes('primary') ? connReset() : rpcErr('already known', id));
  const { transactionHash } = await rpc.sendRawTransaction('0xdead', HASH_EXPECTED);
  assert.equal(transactionHash, HASH_EXPECTED);
  assert.equal(calls.length, 2);
});

test('an "already known" rejection on the primary leg also resolves to the expected hash', async () => {
  responder = (_url, id) => rpcErr('known transaction', id);
  const { transactionHash } = await rpc.sendRawTransaction('0xdead', HASH_EXPECTED);
  assert.equal(transactionHash, HASH_EXPECTED);
  assert.equal(calls.length, 1, 'a same-hash duplicate needs no failover');
});

test('WITHOUT an expected hash, a duplicate rejection still surfaces (no fabricated success)', async () => {
  responder = (_url, id) => rpcErr('already known', id);
  await assert.rejects(rpc.sendRawTransaction('0xdead'), /already known/);
});

test('"nonce too low" is NOT treated as a duplicate success even with an expected hash', async () => {
  // A same-nonce tx may be a DIFFERENT tx; never fabricate success for it.
  responder = (_url, id) => rpcErr('nonce too low', id);
  await assert.rejects(rpc.sendRawTransaction('0xdead', HASH_EXPECTED), /nonce too low/);
});

test('a dual transport failure chains the primary error as cause', async () => {
  responder = () => connReset();
  await assert.rejects(rpc.sendRawTransaction('0xdead'), (err: unknown) => {
    assert.ok(err instanceof rpc.RpcTransportError);
    assert.match(err.message, /secondary\.example/);
    assert.ok(err.cause instanceof Error, 'primary error must be chained as cause');
    assert.match(err.cause.message, /primary\.example/);
    return true;
  });
});

test('broadcast rejects a primary with the wrong chain before sending raw bytes', async () => {
  responder = (_url, id) => rpcOk(HASH_NEVER, id);
  identityOverride = (_url, method, id) =>
    method === 'qrl_chainId' ? rpcOk('0x539', id) : undefined;
  await assert.rejects(rpc.sendRawTransaction('0xdead'), rpc.RpcIdentityError);
  assert.equal(calls.length, 0);
});

test('broadcast rejects same-chain wrong-genesis fallback without sending raw bytes there', async () => {
  responder = () => connReset();
  identityOverride = (url, method, id) =>
    url.includes('secondary') && method === 'qrl_getBlockByNumber'
      ? rpcOk({ hash: `0x${'0'.repeat(64)}` }, id)
      : undefined;
  await assert.rejects(rpc.sendRawTransaction('0xdead'), /does not match this v3 network/);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.url.includes('primary'));
});

test('account reads only fail over to an endpoint matching the pinned genesis', async () => {
  responder = (_url, id) => rpcOk('0x42', id);
  identityOverride = (url, method, id) =>
    url.includes('primary') && method === 'qrl_getBlockByNumber' ? rpcOk(null, id) : undefined;
  assert.equal(await rpc.getBalance(`Q${'a'.repeat(128)}`), '66');
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.url.includes('secondary'));
});

// The 512-bit test network desktop 1.4.13 ran on, which the backend still
// serves at /testnet512. An endpoint left on it (an old QRL_RPC_URL override,
// or a proxy route that was not moved) must never receive a raw transaction.
const PREVIOUS_CHAIN_ID = '0x301826';
const PREVIOUS_GENESIS =
  '0xf0866f8b77f56b0cc5e179300fd361a97e066df706f131a57dbb062f6f8a05ad3ccb7c4b3373565e75a8e5efff0d7d3fe06c6f3484058945d885e18b71089d10';

function previousNetwork(method: string, id: unknown): Response | undefined {
  if (method === 'qrl_chainId') return rpcOk(PREVIOUS_CHAIN_ID, id);
  if (method === 'qrl_getBlockByNumber') return rpcOk({ hash: PREVIOUS_GENESIS }, id);
  return undefined;
}

test('broadcast refuses endpoints still on the previous test network without sending raw bytes', async () => {
  assert.notEqual(BigInt(PREVIOUS_CHAIN_ID), BigInt(EXPECTED_CHAIN_ID));
  assert.notEqual(PREVIOUS_GENESIS, EXPECTED_GENESIS_HASH);
  responder = (_url, id) => rpcOk(HASH_NEVER, id);
  identityOverride = (_url, method, id) => previousNetwork(method, id);
  await assert.rejects(rpc.sendRawTransaction('0xdead'), rpc.RpcIdentityError);
  assert.equal(calls.length, 0);
});

test('account reads skip a primary still on the previous test network', async () => {
  responder = (_url, id) => rpcOk('0x42', id);
  identityOverride = (url, method, id) =>
    url.includes('primary') ? previousNetwork(method, id) : undefined;
  assert.equal(await rpc.getBalance(`Q${'a'.repeat(128)}`), '66');
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.url.includes('secondary'));
});

test('the main broker returns only the pinned v3 chain ID', async () => {
  assert.equal(await rpc.getChainId(), EXPECTED_CHAIN_ID);
});

test('broadcast rejects a result that is not a 32-byte or 64-byte hash', async () => {
  for (const result of ['0xshort', `0x${'11'.repeat(48)}`, `0x${'zz'.repeat(32)}`, 42]) {
    responder = (_url, id) => rpcOk(result, id);
    await assert.rejects(rpc.sendRawTransaction('0xdead', HASH_EXPECTED), /invalid hash/);
  }
});

test('broadcast accepts a 64-byte hash and returns it when the local hash has another length', async () => {
  const HASH_64 = `0x${'64'.repeat(64)}`;
  responder = (_url, id) => rpcOk(HASH_64, id);
  assert.equal((await rpc.sendRawTransaction('0xdead')).transactionHash, HASH_64);
  assert.equal((await rpc.sendRawTransaction('0xdead', HASH_EXPECTED)).transactionHash, HASH_64);
});

test('a same-length hash mismatch returns the local hash with one warning', async (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  responder = (_url, id) => rpcOk(HASH_1, id);
  const { transactionHash } = await rpc.sendRawTransaction('0xdead', HASH_EXPECTED);
  assert.equal(transactionHash, HASH_EXPECTED);
  assert.equal(calls.length, 1, 'an accepted transaction is broadcast once');
  assert.equal(warn.mock.callCount(), 1);
});

test('a JSON-RPC error with a null id keeps the node message and is broadcast once', async () => {
  responder = (url, id) =>
    url.includes('primary') ? rpcErr('nonce too low', null) : rpcOk(HASH_NEVER, id);
  await assert.rejects(rpc.sendRawTransaction('0xdead'), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.equal(err instanceof rpc.RpcTransportError, false);
    assert.match(err.message, /nonce too low/);
    return true;
  });
  assert.equal(calls.length, 1, 'secondary must not be contacted');
});

test('mismatched JSON-RPC response id and oversized body fail over as transport errors', async () => {
  responder = (url, id) =>
    url.includes('primary') ? rpcOk(HASH_1, Number(id) + 999) : rpcOk(HASH_2, id);
  const res = await rpc.sendRawTransaction('0xdead');
  assert.equal(res.transactionHash, HASH_2);
  assert.equal(calls.length, 2);

  calls = [];
  responder = (url, id) =>
    url.includes('primary')
      ? new Response('x'.repeat(2 * 1024 * 1024 + 64), { status: 200 })
      : rpcOk(HASH_3, id);
  const res2 = await rpc.sendRawTransaction('0xdead');
  assert.equal(res2.transactionHash, HASH_3);
  assert.equal(calls.length, 2);
});
