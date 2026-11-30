/**
 * The lock screen after the signer dropped its session (src/main/sessionDrop.ts,
 * wired in src/main/index.ts). "Locked means the main window is never visible"
 * (src/main/unlockWindow.ts): a lock shows the lock screen synchronously; a
 * signer exit shows it when a wallet exists or when the wallet check fails.
 */
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { showLockAfterDrop } from '../src/main/sessionDrop';

test('a lock shows the lock screen synchronously without a wallet check', () => {
  const showLockScreen = mock.fn();
  const hasAnySeed = mock.fn(() => Promise.resolve(false));
  void showLockAfterDrop('lock', { showLockScreen, hasAnySeed });
  assert.equal(showLockScreen.mock.callCount(), 1, 'shown before any await');
  assert.equal(hasAnySeed.mock.callCount(), 0);
});

test('a signer exit shows the lock screen when a wallet exists or the check fails', async () => {
  const cases: readonly (readonly [string, () => Promise<boolean>, number])[] = [
    ['a wallet exists', () => Promise.resolve(true), 1],
    ['no wallet is left', () => Promise.resolve(false), 0],
    ['the check fails', () => Promise.reject(new Error('EIO')), 1],
  ];
  for (const [name, check, expected] of cases) {
    const showLockScreen = mock.fn();
    await showLockAfterDrop('exit', { showLockScreen, hasAnySeed: check });
    assert.equal(showLockScreen.mock.callCount(), expected, name);
  }
});
