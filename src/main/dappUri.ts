/**
 * qrlconnect:// URI ingress for the OS protocol handler.
 *
 * Main treats the URI as an opaque hostile string: it validates ONLY the
 * shape (scheme, length, charset) and never parses the payload blob. Parsing
 * and fingerprint pinning stay in the renderer's audited dApp-connect stack
 * (myqrlwallet-frontend `qrUri.ts`), behind its consent modal, so there is
 * exactly one hostile-input parser for connection URIs across web, mobile
 * and desktop.
 *
 * The ingress also owns the two delivery quirks of protocol handlers:
 *   - Cold start: the URI arrives in argv before the renderer exists, so it
 *     is buffered (depth 1, latest wins) and flushed on renderer load.
 *   - Hostile flood: any webpage or local process can fire qrlconnect://
 *     launches; a rate limit keeps them from spamming the renderer with
 *     consent modals.
 */

/** Upper bound for an acceptable URI. QR-sized payloads are ~1KB; 4KB is generous. */
export const DAPP_URI_MAX_LENGTH = 4096;

/** Minimum interval between two accepted URIs (hostile-flood damping). */
export const DAPP_URI_RATE_LIMIT_MS = 2000;

const DAPP_URI_PREFIX = 'qrlconnect://?';

/**
 * The form the Windows shell hands the registered program: it adds the path
 * "/" after the empty host, so `qrlconnect://?q=...` arrives as
 * `qrlconnect:///?q=...`. Only this literal prefix followed by `q=` or
 * `wake=` is rewritten to the canonical prefix; the rest of the string is
 * kept byte for byte and the strict shape check then runs on the result.
 */
const WINDOWS_SHELL_PREFIX = 'qrlconnect:///?';

function toCanonicalDappUri(raw: string): string {
  if (typeof raw !== 'string') return raw;
  if (
    raw.startsWith(`${WINDOWS_SHELL_PREFIX}q=`) ||
    raw.startsWith(`${WINDOWS_SHELL_PREFIX}wake=`)
  ) {
    return DAPP_URI_PREFIX + raw.slice(WINDOWS_SHELL_PREFIX.length);
  }
  return raw;
}

/**
 * Shape-validate a candidate qrlconnect:// URI. PQP3 uses the exact canonical
 * `qrlconnect://?q=...` form; stored-session wake links use
 * `qrlconnect://?wake=...`. Main validates only that outer envelope, its
 * length, and its visible-ASCII serialization. The renderer remains the sole
 * parser for query parameters and never returns the bearer capability to main.
 */
export function isValidDappUri(uri: string): boolean {
  if (typeof uri !== 'string') return false;
  if (uri.length > DAPP_URI_MAX_LENGTH || !uri.startsWith(DAPP_URI_PREFIX)) return false;
  if (uri.includes('#')) return false;
  for (let i = 0; i < uri.length; i++) {
    const c = uri.charCodeAt(i);
    if (c <= 0x20 || c > 0x7e) return false;
  }
  const query = uri.slice(DAPP_URI_PREFIX.length);
  return (
    (query.startsWith('q=') && query.length > 2) || (query.startsWith('wake=') && query.length > 5)
  );
}

/**
 * Pick the first canonical qrlconnect:// URI out of an argv vector (cold start
 * or second-instance on Windows/Linux). Malformed lookalikes are skipped and
 * everything else in argv is ignored, never executed. The Windows shell form
 * is returned in its canonical form.
 */
export function extractDappUriFromArgv(argv: readonly string[]): string | null {
  for (const arg of argv) {
    const uri = toCanonicalDappUri(arg);
    if (isValidDappUri(uri)) return uri;
  }
  return null;
}

export type DappUriRefusalRule = 'prefix' | 'length' | 'character' | 'query';

/**
 * Which shape rule refuses a candidate (after the Windows shell rewrite), or
 * null when it is accepted. Mirrors `isValidDappUri` for the log only; a `#`
 * counts under `character`.
 */
export function dappUriRefusalRule(raw: string): DappUriRefusalRule | null {
  if (typeof raw !== 'string') return 'prefix';
  const uri = toCanonicalDappUri(raw);
  if (uri.length > DAPP_URI_MAX_LENGTH) return 'length';
  if (!uri.startsWith(DAPP_URI_PREFIX)) return 'prefix';
  for (let i = 0; i < uri.length; i++) {
    const c = uri.charCodeAt(i);
    if (c === 0x23 || c <= 0x20 || c > 0x7e) return 'character';
  }
  const query = uri.slice(DAPP_URI_PREFIX.length);
  const queryOk =
    (query.startsWith('q=') && query.length > 2) || (query.startsWith('wake=') && query.length > 5);
  return queryOk ? null : 'query';
}

/**
 * The raw argv argument that `extractDappUriFromArgv` takes its link from (the
 * first one whose canonical form is accepted), or null. For the log only.
 */
export function findDappUriArg(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (isValidDappUri(toCanonicalDappUri(arg))) return arg;
  }
  return null;
}

/**
 * Log-safe description of a candidate by SHAPE only: its length, the run of
 * slashes directly after the first colon, whether the Windows shell rewrite
 * applied (with the canonical length when it did), and the rule that refuses
 * it. The link is a bearer capability, so no character of it is ever
 * reproduced.
 */
export function describeDappUriShape(raw: string): string {
  if (typeof raw !== 'string') return 'len=0 slashes=0 rewritten=no refused=prefix';
  const colon = raw.indexOf(':');
  let slashes = 0;
  if (colon >= 0) {
    while (raw.charCodeAt(colon + 1 + slashes) === 0x2f) slashes++;
  }
  const canonical = toCanonicalDappUri(raw);
  const head =
    canonical === raw
      ? `len=${raw.length} slashes=${slashes} rewritten=no`
      : `len=${raw.length} canonical-len=${canonical.length} slashes=${slashes} rewritten=yes`;
  const rule = dappUriRefusalRule(raw);
  return `${head} ${rule === null ? 'shape=ok' : `refused=${rule}`}`;
}

/**
 * Shape description of the first argv argument whose scheme is `qrlconnect:`
 * in any letter case and that is refused, or null when argv holds no such
 * argument. Arguments that are not strings are skipped.
 */
export function describeRefusedDappUriArg(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (typeof arg !== 'string') continue;
    if (arg.slice(0, 11).toLowerCase() === 'qrlconnect:' && dappUriRefusalRule(arg) !== null) {
      return describeDappUriShape(arg);
    }
  }
  return null;
}

export type DappUriOfferResult = 'delivered' | 'buffered' | 'rejected';

interface DappUriIngressDeps {
  /**
   * Hand a validated URI to the renderer. MUST check live window state and
   * return false when the renderer cannot receive right now (no window,
   * window destroyed, main frame mid-load); the URI is then buffered for the
   * next rendererReady(). Readiness is deliberately NOT tracked here with
   * did-start-loading/did-finish-load bookkeeping: those events do not pair
   * one-to-one (a stray did-start-loading left the flag stuck false in the
   * field, silently buffering every warm-start URI forever).
   */
  deliver: (uri: string) => boolean;
  /** Injectable clock for tests. */
  now?: () => number;
}

export class DappUriIngress {
  private readonly deliver: (uri: string) => boolean;
  private readonly now: () => number;
  private pending: string | null = null;
  private lastAcceptedAt = Number.NEGATIVE_INFINITY;

  constructor(deps: DappUriIngressDeps) {
    this.deliver = deps.deliver;
    this.now = deps.now ?? Date.now;
  }

  /**
   * Offer a raw URI from any ingress path (argv, second-instance, open-url).
   * Invalid or rate-limited URIs are dropped; otherwise delivery is attempted
   * immediately and the URI is buffered on failure (depth 1, latest wins).
   * The Windows shell form is rewritten first, so the renderer and the buffer
   * only ever see the canonical form.
   */
  offer(raw: string): DappUriOfferResult {
    const uri = toCanonicalDappUri(raw);
    if (!isValidDappUri(uri)) return 'rejected';
    const t = this.now();
    if (t - this.lastAcceptedAt < DAPP_URI_RATE_LIMIT_MS) return 'rejected';
    this.lastAcceptedAt = t;
    if (this.deliver(uri)) return 'delivered';
    this.pending = uri;
    return 'buffered';
  }

  /** The renderer finished loading: flush any buffered URI. */
  rendererReady(): void {
    if (this.pending !== null) {
      const uri = this.pending;
      this.pending = null;
      if (!this.deliver(uri)) this.pending = uri;
    }
  }
}
