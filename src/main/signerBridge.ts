/**
 * Main-side proxy to the signer utilityProcess.
 *
 * The renderer NEVER holds a handle to the signer. This bridge is the only
 * thing that calls `child.postMessage` and listens on `child.on('message')`,
 * enforcing the path renderer -> preload -> main -> signer. Requests are
 * correlated by a monotonic id; responses resolve the matching pending promise.
 */
import path from 'node:path';
import { utilityProcess, type UtilityProcess } from 'electron';
import { toError } from '../shared/guards';
import type {
  CreateResult,
  EncryptedSeed,
  ImportResult,
  SignerRequest,
  SignerStatus,
  UnlockResult,
} from '../shared/protocol';
import {
  parseCreateResult,
  parseImportResult,
  parseNullResult,
  parseSignerMessage,
  parseSignerStatus,
  parseUnlockResult,
  type ResultParser,
  type SignerMessage,
} from '../shared/protocolGuards';
import { parseSignatureResultForRequest } from '../shared/schemas';
import type { SignatureRequest, SignatureResult } from '../shared/schemas';
import { abortPendingConfirms } from './confirm';
import { logMain } from './log';

/** One in-flight request. `settle` runs the per-request result parser, so a
 * malformed signer result rejects and never reaches a caller. */
interface Pending {
  settle: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const REQUEST_TIMEOUT_MS = 120_000; // generous: Argon2id can take ~0.5-1.5s
const READY_TIMEOUT_MS = 15_000;
const MAX_RESTARTS = 3;
/** A child that stays up this long after 'ready' ends a crash streak. */
const STABLE_UPTIME_MS = 60_000;

/**
 * Why the signer's session is gone: 'lock' when the signer locked it (autolock,
 * or the forced lock after an unlock timed out), 'exit' when the signer
 * process exited.
 */
export type SessionDropReason = 'lock' | 'exit';

/**
 * Pass the signer a MINIMAL environment. The signer holds keys, so it should
 * not inherit arbitrary parent-shell variables (which during a build can
 * include APPLE_API_KEY, signing passwords, etc.). It needs no app config of
 * its own (signing is fully offline), only the handful of OS vars that native
 * module loading may rely on.
 */
function minimalSignerEnv(): Record<string, string> {
  const allow = [
    'PATH',
    'HOME',
    'TMPDIR',
    'TEMP',
    'TMP',
    'SystemRoot',
    'windir',
    'USERPROFILE',
    'LANG',
    'LC_ALL',
  ];
  const env: Record<string, string> = {};
  for (const k of allow) {
    const v = process.env[k];
    if (typeof v === 'string') env[k] = v;
  }
  return env;
}

export class SignerBridge {
  private child: UtilityProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readyResolve: (() => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;
  private restarts = 0;
  private stableTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private modulePath: string;

  constructor(private readonly onSessionDropped: (reason: SessionDropReason) => void) {
    this.modulePath = path.join(__dirname, 'signer.js');
  }

  /** Fork the signer and resolve once it reports ready, or reject if it dies
   * or fails to report ready within the startup timeout. Call once at boot. */
  start(signerModulePath?: string): Promise<void> {
    if (signerModulePath) this.modulePath = signerModulePath;
    return this.fork();
  }

  private fork(): Promise<void> {
    const ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    const child = utilityProcess.fork(this.modulePath, [], {
      serviceName: 'qrl-signer',
      // stdin must be 'ignore'; keep stdout/stderr off in production.
      stdio: 'ignore',
      env: minimalSignerEnv(),
    });
    this.child = child;

    const startupTimer = setTimeout(() => {
      if (this.child !== child) return;
      this.readyReject?.(new Error('signer did not report ready in time'));
      this.readyReject = null;
      this.readyResolve = null;
      child.kill();
    }, READY_TIMEOUT_MS);
    if (typeof startupTimer.unref === 'function') startupTimer.unref();
    // Reset the restart count only once this child has stayed up for
    // STABLE_UPTIME_MS after 'ready', so a child that reports ready and then
    // crashes still counts toward MAX_RESTARTS.
    let stableTimer: NodeJS.Timeout | null = null;

    child.on('message', (data: unknown) => {
      if (this.child !== child) return;
      // Wire input from the signer process: a malformed message is dropped.
      const msg = parseSignerMessage(data);
      if (!msg) return;
      if (msg.kind === 'ready') {
        clearTimeout(startupTimer);
        if (stableTimer) clearTimeout(stableTimer);
        stableTimer = setTimeout(() => {
          if (this.child === child) this.restarts = 0;
        }, STABLE_UPTIME_MS);
        if (typeof stableTimer.unref === 'function') stableTimer.unref();
        this.stableTimer = stableTimer;
      }
      this.onMessage(msg);
    });
    child.on('exit', (code) => {
      clearTimeout(startupTimer);
      if (stableTimer) clearTimeout(stableTimer);
      if (this.child !== child) return;
      this.onExit(code);
    });
    return ready;
  }

  private onMessage(msg: SignerMessage): void {
    if (msg.kind === 'ready') {
      this.readyResolve?.();
      this.readyResolve = null;
      this.readyReject = null;
      return;
    }
    if (msg.kind === 'autolock') {
      abortPendingConfirms();
      this.onSessionDropped('lock');
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.kind === 'ok') p.settle(msg.result);
    else p.reject(new Error(msg.error));
  }

  private onExit(code: number): void {
    // Electron UtilityProcess exposes only the exit code.
    logMain(`[signer] exited (code ${code}, signal unavailable)`);
    abortPendingConfirms();
    // Reject everything in flight; the signer is gone.
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`signer exited (code ${code})`));
    }
    this.pending.clear();
    // Reject a still-pending startup so boot does not hang forever.
    this.readyReject?.(new Error(`signer exited before ready (code ${code})`));
    this.readyReject = null;
    this.readyResolve = null;
    this.child = null;

    if (this.shuttingDown) return;
    // Unexpected crash: any unlocked session died with the process, so tell the
    // renderer it is locked, then attempt a bounded auto-restart so the wallet
    // is not permanently wedged.
    this.onSessionDropped('exit');
    if (this.restarts < MAX_RESTARTS) {
      this.restarts += 1;
      logMain(`[signer] restarting (attempt ${this.restarts}/${MAX_RESTARTS})`);
      void this.fork().catch(() => undefined);
    }
  }

  private send<T>(build: (id: number) => SignerRequest, parse: ResultParser<T>): Promise<T> {
    const child = this.child;
    if (!child) return Promise.reject(new Error('signer not running'));
    const id = this.nextId++;
    const full = build(id);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (full.type === 'signer:unlock' && this.child === child) {
          // The forced lock also closes any session opened since this request
          // was sent, so run the autolock path once it settles: main and the
          // renderer then show the lock screen over a locked signer.
          void this.lock()
            .catch(() => null)
            .then(() => {
              if (this.shuttingDown) return;
              abortPendingConfirms();
              this.onSessionDropped('lock');
            });
        }
        reject(new Error('signer request timed out'));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        settle: (result) => {
          try {
            resolve(parse(result));
          } catch (err) {
            reject(toError(err));
          }
        },
        reject,
        timer,
      });
      child.postMessage(full);
    });
  }

  create(password: string): Promise<CreateResult> {
    return this.send((id) => ({ type: 'signer:create', id, password }), parseCreateResult);
  }

  /** Import from a mnemonic OR a hex extended seed (exactly one). */
  importWallet(
    source: { mnemonic?: string; hexSeed?: string },
    password: string,
  ): Promise<ImportResult> {
    return this.send(
      (id) => ({ type: 'signer:import', id, ...source, password }),
      parseImportResult,
    );
  }

  unlock(args: {
    encrypted: EncryptedSeed;
    autolockMs: number;
    password?: string;
    kekHex?: string;
    wantKek?: boolean;
  }): Promise<UnlockResult> {
    return this.send((id) => ({ type: 'signer:unlock', id, ...args }), parseUnlockResult);
  }

  async sign(request: SignatureRequest, chainId: number): Promise<SignatureResult> {
    const result = await this.send<unknown>(
      (id) => ({ type: 'signer:sign', id, request, chainId }),
      (value) => value,
    );
    return parseSignatureResultForRequest(result, request);
  }

  async lock(): Promise<null> {
    const result = await this.send((id) => ({ type: 'signer:lock', id }), parseNullResult);
    abortPendingConfirms();
    return result;
  }

  /** Re-arm the open session's autolock timer with a new bound (no-op success
   * while locked). Main <-> signer private; never reachable from the renderer. */
  setAutolock(autolockMs: number): Promise<null> {
    return this.send((id) => ({ type: 'signer:setAutolock', id, autolockMs }), parseNullResult);
  }

  status(): Promise<SignerStatus> {
    return this.send((id) => ({ type: 'signer:status', id }), parseSignerStatus);
  }

  async shutdown(): Promise<void> {
    // Mark shutting-down so onExit does not auto-restart the signer.
    this.shuttingDown = true;
    if (this.stableTimer) clearTimeout(this.stableTimer);
    try {
      await this.send((id) => ({ type: 'signer:shutdown', id }), parseNullResult);
    } catch {
      /* may already be gone */
    }
    this.child?.kill();
    this.child = null;
  }
}
