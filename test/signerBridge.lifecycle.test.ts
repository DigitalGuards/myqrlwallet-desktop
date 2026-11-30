/**
 * SignerBridge child lifecycle with a fake utilityProcess (src/main/signerBridge.ts):
 *   - events from a replaced child are ignored
 *   - a crash loop stops after MAX_RESTARTS, and only a child that stays up
 *     for 60 s after ready resets the restart count
 *   - an unlock that times out locks the signer and runs the session-dropped
 *     path, so main and the renderer show the lock screen
 *   - the session-dropped callback says whether the signer locked or exited
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { register } from 'node:module';
import { test, type TestContext } from 'node:test';
import { KDF_DEFAULTS, SEED_FILE_VERSION } from '../src/shared/constants';
import { parseSignerRequest } from '../src/shared/protocolGuards';
import type { EncryptedSeed, SignerRequest } from '../src/shared/protocol';

register(new URL('./electronMockLoader.mjs', import.meta.url));
const { utilityProcess } = await import('electron');
const { SignerBridge } = await import('../src/main/signerBridge');

// The packaged main bundle supplies this CommonJS global.
Object.defineProperty(globalThis, '__dirname', { value: '.', configurable: true });

const ENVELOPE: EncryptedSeed = {
  version: SEED_FILE_VERSION,
  address: `Q${'a'.repeat(128)}`,
  kdf: KDF_DEFAULTS,
  salt: '00'.repeat(16),
  seed: { iv: '00'.repeat(12), tag: '00'.repeat(16), ciphertext: '01' },
  mnemonic: { iv: '00'.repeat(12), tag: '00'.repeat(16), ciphertext: '02' },
};

/** Answers every request with null, except an unlock, which never answers. */
class FakeSigner extends EventEmitter {
  readonly requests: SignerRequest[] = [];
  readonly pid = 1;
  readonly stdout = null;
  readonly stderr = null;

  postMessage(data: unknown): void {
    const req = parseSignerRequest(data);
    assert.ok(req);
    this.requests.push(req);
    if (req.type === 'signer:unlock') return;
    queueMicrotask(() => this.emit('message', { ok: true, id: req.id, result: null }));
  }

  kill(): boolean {
    this.emit('exit', 0);
    return true;
  }
}

/** Let queued microtasks and the forks they trigger run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function startBridge(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'log', () => undefined);
  const children: FakeSigner[] = [];
  t.mock.method(utilityProcess, 'fork', () => {
    const child = new FakeSigner();
    children.push(child);
    queueMicrotask(() => child.emit('message', { type: 'signer:ready' }));
    return child;
  });
  const dropped = t.mock.fn((_reason: string) => undefined);
  const bridge = new SignerBridge(dropped);
  await bridge.start();
  t.after(() => bridge.shutdown());
  return { bridge, children, dropped };
}

function latest(children: FakeSigner[]): FakeSigner {
  const child = children.at(-1);
  assert.ok(child);
  return child;
}

test('events from a replaced signer child neither drop the session nor restart', async (t) => {
  const { children, dropped } = await startBridge(t);
  const first = latest(children);
  first.emit('exit', 1);
  await settle();
  assert.equal(children.length, 2);
  assert.equal(dropped.mock.callCount(), 1);

  first.emit('message', { type: 'signer:autolock' });
  first.emit('exit', 1);
  await settle();
  assert.equal(children.length, 2, 'no second restart');
  assert.equal(dropped.mock.callCount(), 1, 'no second drop');
});

test('a signer that crashes within 60 s of ready stops after three restarts', async (t) => {
  const { children } = await startBridge(t);
  for (let cycle = 0; cycle < 6; cycle++) {
    t.mock.timers.tick(59_999);
    latest(children).emit('exit', 1);
    await settle();
  }
  assert.equal(children.length, 4, 'the first child and three restarts');
});

test('a signer that stays up for 60 s after ready resets the restart count', async (t) => {
  const { children } = await startBridge(t);
  for (let cycle = 0; cycle < 3; cycle++) {
    latest(children).emit('exit', 1);
    await settle();
  }
  assert.equal(children.length, 4);
  t.mock.timers.tick(60_000);
  latest(children).emit('exit', 1);
  await settle();
  assert.equal(children.length, 5, 'a fresh restart after a stable run');
});

test('an unlock that times out locks the signer and runs the session-dropped path', async (t) => {
  const { bridge, children, dropped } = await startBridge(t);
  const child = latest(children);
  const timedOut = assert.rejects(
    bridge.unlock({ encrypted: ENVELOPE, autolockMs: 60_000, password: 'throwaway' }),
    /signer request timed out/,
  );
  t.mock.timers.tick(120_000);
  await timedOut;
  await settle();
  assert.deepEqual(
    child.requests.map((req) => req.type),
    ['signer:unlock', 'signer:lock'],
  );
  assert.deepEqual(
    dropped.mock.calls.map((call) => call.arguments),
    [['lock']],
  );
});

test('the session-dropped callback says whether the signer locked or exited', async (t) => {
  const { children, dropped } = await startBridge(t);
  latest(children).emit('message', { type: 'signer:autolock' });
  latest(children).emit('exit', 1);
  await settle();
  assert.deepEqual(
    dropped.mock.calls.map((call) => call.arguments),
    [['lock'], ['exit']],
  );
});
