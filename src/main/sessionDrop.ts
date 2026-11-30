/**
 * The lock screen after the signer dropped its session (src/main/index.ts).
 *
 * "Locked means the main window is never visible" (src/main/unlockWindow.ts):
 * when the signer locked the session (autolock, or the forced lock after an
 * unlock timed out) the lock screen is shown synchronously. When the signer
 * process exited, it is shown if a wallet exists, because an install with no
 * wallet left has nothing to unlock; if that check fails, it is shown.
 */
import type { SessionDropReason } from './signerBridge';

export interface SessionDropDeps {
  readonly showLockScreen: () => void;
  readonly hasAnySeed: () => Promise<boolean>;
}

export function showLockAfterDrop(
  reason: SessionDropReason,
  deps: SessionDropDeps,
): Promise<void> {
  if (reason === 'lock') {
    deps.showLockScreen();
    return Promise.resolve();
  }
  return deps.hasAnySeed().then(
    (hasSeed) => {
      if (hasSeed) deps.showLockScreen();
    },
    () => {
      deps.showLockScreen();
    },
  );
}
