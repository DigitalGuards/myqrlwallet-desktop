/**
 * External-link policy: the wallet UI may hand a clicked link to the OS browser
 * only if it targets a trusted QRL-ecosystem host over https.
 *
 * Without an allowlist, a compromised renderer could call `window.open` (or
 * drive a `will-navigate`) to make the main process launch an ARBITRARY https
 * URL in the user's real browser, a phishing and tracking vector. Restricting
 * `shell.openExternal` to known ecosystem hosts contains that. Arbitrary
 * token / NFT / dApp-supplied URLs (e.g. an NFT `external_url`, a dApp site) are
 * deliberately NOT auto-opened: clicking them is a no-op rather than a launch.
 *
 * Pure (no Electron runtime import) so the host-matching boundary is unit
 * testable; `security.ts` wires it into the navigation handlers.
 */

/**
 * Trusted external hosts. A URL is allowed if its host is one of these exactly,
 * or a subdomain of one (matched on a dot boundary).
 */
export const EXTERNAL_ALLOWLIST = [
  'qrlwallet.com', // first-party site (incl. dev.qrlwallet.com staging)
  'shorscan.com', // block explorer: transaction / address links
  'myqrlproof.com', // first-party site: the printable certificate of a sealed file
  'theqrl.org', // QRL project
  'github.com', // DigitalGuards repository / issue links
  't.me', // community / support telegram
];

/**
 * Normalize and validate `url`. Returns the parsed canonical `https:` href when
 * the URL carries no embedded credentials and its host is in EXTERNAL_ALLOWLIST
 * (exact match or dot-bounded subdomain), or null otherwise.
 */
export function normalizeAllowedExternalUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const host = parsed.hostname.toLowerCase();
  const allowed = EXTERNAL_ALLOWLIST.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
  return allowed ? parsed.href : null;
}

/**
 * True iff `url` is an https URL without embedded credentials whose host is in
 * EXTERNAL_ALLOWLIST, matched as an exact host or a subdomain on a dot boundary
 * (so `evil-shorscan.com` and `shorscan.com.evil.test` are rejected).
 */
export function isAllowedExternalUrl(url: string): boolean {
  return normalizeAllowedExternalUrl(url) !== null;
}
