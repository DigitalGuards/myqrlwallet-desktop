import type { QrlWalletNetwork } from '../shared/bridge';

/**
 * Runtime configuration for the main process.
 *
 * The network the app runs on is fixed when it is built: QRL_NETWORK_PROFILE
 * selects one row of NETWORKS below, and every network pin in main, the wallet
 * bridge and the bundled renderer comes from that row.
 *
 * RPC endpoints are read from the environment so a build can be repointed
 * without code changes; defaults are the wallet BACKEND's JSON-RPC proxies
 * (the same path the bundled renderer uses), NOT bare node hosts: the proxy
 * is CF-fronted HTTPS (reachable from consumer networks that drop plain HTTP
 * to raw IPs) and does its own server-side node failover. `connect-src` in
 * the CSP is derived from exactly these origins so the renderer can reach the
 * configured RPC and nothing else.
 */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

function parseRpcEndpointUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.username !== '' || parsed.password !== '') return null;
    const allowedProtocol =
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
    if (!allowedProtocol) return null;
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

function parseConnectOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.username !== '' || parsed.password !== '') return null;
    const secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
    const loopback =
      (parsed.protocol === 'http:' || parsed.protocol === 'ws:') && isLoopbackHost(parsed.hostname);
    if (!secure && !loopback) return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

/**
 * One message per RPC URL variable that is set to a URL parseRpcEndpointUrl
 * rejects. pinnedNetwork() throws the first, so main refuses to start with it
 * (src/main/index.ts). A message names the variable and the rule and never the
 * value, which may carry credentials.
 */
const rejectedRpcUrls: string[] = [];

function rejectRpcUrl(name: string, hint = ''): void {
  rejectedRpcUrls.push(
    `${name} is set to a URL this wallet does not accept. Use https, or http on a loopback host (localhost, 127.0.0.1 or ::1), with no user name or password in the URL.${hint}`,
  );
}

function envUrl(name: string, fallback: string): string {
  const v = process.env[name];
  if (!v) return fallback;
  const parsed = parseRpcEndpointUrl(v);
  if (parsed !== null) return parsed;
  // A rejected value leaves no endpoint, and main refuses to start.
  rejectRpcUrl(name);
  return '';
}

/** Sentinels that explicitly DISABLE an optional endpoint (no failover). */
const DISABLE_TOKENS = new Set(['', 'none', 'off', 'disabled']);

/**
 * An OPTIONAL endpoint: unset -> the default; explicitly blank/none/off ->
 * disabled (undefined); a valid URL -> that URL; a set value parseRpcEndpointUrl
 * rejects -> no endpoint, and main refuses to start, so a typo never silently
 * leaks a signed raw tx to the prod proxy (or lands it on a colliding chain id).
 */
function envUrlOptional(name: string, fallback: string | undefined): string | undefined {
  const v = process.env[name];
  if (v === undefined) return fallback;
  const trimmed = v.trim();
  if (DISABLE_TOKENS.has(trimmed.toLowerCase())) return undefined;
  const parsed = parseRpcEndpointUrl(trimmed);
  if (parsed !== null) return parsed;
  rejectRpcUrl(name, ' To disable failover, set it to off.');
  return undefined;
}

/** Build profiles. QRL_NETWORK_PROFILE picks one when the app is BUILT; testnet is the default. */
export type NetworkProfileName = 'testnet' | 'mainnet';

/** One network the desktop wallet can be built for. */
export interface NetworkTableEntry {
  /** Advertised to the renderer as window.qrlWallet.network.networkProfile. */
  readonly networkProfile: 'v3-private' | 'v3-mainnet';
  /** userData subdirectory: each network keeps its own wallets, settings and browser storage. */
  readonly userDataDir: 'v3-private' | 'v3-mainnet';
  /** Chain id pin; null until the network's identity is published. */
  readonly chainId: number | null;
  /** Genesis block hash pin (lowercase hex); null until the network's identity is published. */
  readonly genesisHash: string | null;
  /** The network segment of the backend RPC proxy path, /api/qrl-rpc/<rpcPath>. */
  readonly rpcPath: 'rc1' | 'mainnet';
  /** Default primary JSON-RPC endpoint. QRL_RPC_URL replaces it at runtime. */
  readonly rpcUrl: string;
  /** Default failover endpoint, null for none. QRL_RPC_URL_SECONDARY replaces it at runtime. */
  readonly rpcUrlSecondary: string | null;
  /** QNS registry the renderer resolves .qrl names with; empty builds it without names. */
  readonly qnsRegistry: string;
  /** Contract the renderer's Proof page seals files with; empty builds it without the page. */
  readonly proofContract: string;
  /** Contract the renderer's Create a token page calls; empty builds it without token creation. */
  readonly tokenFactory: string;
}

/**
 * The network table: the one place the desktop wallet's network identity is
 * written down. Main pins every RPC endpoint and every signature to the
 * selected row, the wallet bridge advertises it, and scripts/build-renderer.sh
 * bakes the same values into the renderer.
 *
 * Mainnet is dormant. Its chain id and genesis hash stay null until QRL 2.0
 * mainnet publishes them, and while they are null a mainnet build refuses to
 * build and to start. It has no failover endpoint by default because the dev
 * backend pins no mainnet identity yet. Launch day: fill in both pins here.
 */
export const NETWORKS: Readonly<Record<NetworkProfileName, NetworkTableEntry>> = Object.freeze({
  // The QRL Foundation's QRL v2.0 RC1 Testnet (chain 32382), live since
  // 12 Dec 2026, with 64-byte (Keccak-512) block and transaction hashes. The
  // backend serves it at /rc1. It replaces the 512-bit test network of
  // desktop 1.4.13 (chain 3151910, /testnet512) and, before that, chain
  // 3151909 (/testnet). The profile name and data directory stay v3-private,
  // so wallets made on the earlier test networks open unchanged.
  testnet: Object.freeze({
    networkProfile: 'v3-private',
    userDataDir: 'v3-private',
    chainId: 32382,
    genesisHash:
      '0x880e3f8219e3973925460db9301c8a7c5a749ba112bf53d2cf147753d9a95aab5b9daea6da1e87e9d55ec622db2e98bf71b6728e1b8a65585d7a59b93785b1e7',
    rpcPath: 'rc1',
    rpcUrl: 'https://qrlwallet.com/api/qrl-rpc/rc1',
    // The dev backend's RPC proxy: an independent deployment over the same
    // node pool.
    rpcUrlSecondary: 'https://dev.qrlwallet.com/api/qrl-rpc/rc1',
    // The QNS registry qrlwallet.com uses: Send resolves names ending in .qrl.
    // RC1 carries it at the same address with the same code as chain 3151910.
    qnsRegistry:
      'Q71D5194EaaBF33e753b9F5ae7375C9c77F063Ed0CB2908De65D0ba00354da0bf40403Eb0247A536760625Ca6AB9bBB58B875A72c8DCdB67FEDA2266580D05405',
    // The MyQRLProof contract, the one myqrlproof.com reads.
    proofContract:
      'QBb0AEd05D273Bb217b555d43F7D1884559ADf47db3919e5DFc0Eb39E1ee27Bf892bd104500Fd1DD829cc7464A1C7f3fACF24218343B8F3b7dBFB051bB73C856A',
    // The QRC20 token factory qrlwallet.com uses for Create a token.
    tokenFactory:
      'Qcfc5f3242cE7d413F308D4181fd45D441d535298d78fd2d26833c2650408f636B46590dc10D23221480eFac958705Ba6C266eEB16B5aeafA64202715Adc84424',
  }),
  mainnet: Object.freeze({
    networkProfile: 'v3-mainnet',
    userDataDir: 'v3-mainnet',
    chainId: null,
    genesisHash: null,
    rpcPath: 'mainnet',
    rpcUrl: 'https://qrlwallet.com/api/qrl-rpc/mainnet',
    rpcUrlSecondary: null,
    qnsRegistry: '',
    proofContract: '',
    tokenFactory: '',
  }),
});

/** A network with both identity pins: the only kind this app runs on. */
export interface PinnedNetwork extends NetworkTableEntry {
  readonly profile: NetworkProfileName;
  readonly chainId: number;
  readonly genesisHash: string;
}

/**
 * The build's network profile cannot run: it is unknown, its identity is not
 * pinned, or an RPC URL variable is set to a URL the wallet rejects.
 */
export class NetworkProfileError extends Error {}

const GENESIS_HASH_RE = /^0x[0-9a-f]{128}$/;
const OPTIONAL_CONTRACT_RE = /^(?:Q[0-9a-fA-F]{128})?$/;

/** Reads a QRL_NETWORK_PROFILE value. Unset or empty selects testnet. */
export function networkProfileName(value: unknown): NetworkProfileName {
  if (value === undefined || value === '') return 'testnet';
  if (value === 'testnet' || value === 'mainnet') return value;
  throw new NetworkProfileError('QRL_NETWORK_PROFILE must be testnet or mainnet');
}

/**
 * The pinned network for a build profile. Throws NetworkProfileError for an
 * unknown profile, a network missing either identity pin, a malformed pin, a
 * network whose chain id or genesis hash equals another row's, and a network
 * whose RPC endpoint, profile name or data directory equals another pinned
 * row's. `table` is a parameter so tests can exercise a pinned mainnet
 * without editing NETWORKS.
 */
export function resolveNetwork(
  value: unknown,
  table: Readonly<Record<NetworkProfileName, NetworkTableEntry>> = NETWORKS,
): PinnedNetwork {
  const profile = networkProfileName(value);
  const entry = table[profile];
  const { chainId, genesisHash } = entry;
  if (chainId === null && genesisHash === null) {
    throw new NetworkProfileError(
      `The ${profile} network has no pinned chain id and genesis hash yet, so this build cannot run on it.`,
    );
  }
  if (chainId === null || genesisHash === null) {
    throw new NetworkProfileError(
      `The ${profile} network needs both a chain id and a genesis hash.`,
    );
  }
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new NetworkProfileError(`The ${profile} chain id must be a positive integer.`);
  }
  if (!GENESIS_HASH_RE.test(genesisHash)) {
    throw new NetworkProfileError(`The ${profile} genesis hash must be a lowercase 64-byte hash.`);
  }
  if (!OPTIONAL_CONTRACT_RE.test(entry.qnsRegistry)) {
    throw new NetworkProfileError(`The ${profile} QNS registry must be empty or a QRL address.`);
  }
  if (!OPTIONAL_CONTRACT_RE.test(entry.proofContract)) {
    throw new NetworkProfileError(`The ${profile} proof contract must be empty or a QRL address.`);
  }
  if (!OPTIONAL_CONTRACT_RE.test(entry.tokenFactory)) {
    throw new NetworkProfileError(`The ${profile} token factory must be empty or a QRL address.`);
  }
  if (!entry.rpcUrl.endsWith(`/${entry.rpcPath}`)) {
    throw new NetworkProfileError(`The ${profile} RPC endpoint must end with /${entry.rpcPath}.`);
  }
  const ownEndpoints = [entry.rpcUrl, entry.rpcUrlSecondary].filter((url) => url !== null);
  for (const [name, other] of Object.entries(table)) {
    if (name === profile) continue;
    if (other.chainId === chainId || other.genesisHash?.toLowerCase() === genesisHash) {
      throw new NetworkProfileError(`The ${profile} network identity must differ from ${name}.`);
    }
    // The checks below compare against pinned rows only, so a typo in a
    // dormant row (mainnet before launch) cannot stop a testnet build. The
    // dormant row meets them once both of its pins are filled in.
    if (other.chainId === null || other.genesisHash === null) continue;
    const otherEndpoints = [other.rpcUrl, other.rpcUrlSecondary];
    if (ownEndpoints.some((url) => otherEndpoints.includes(url))) {
      throw new NetworkProfileError(`The ${profile} RPC endpoints must differ from ${name}.`);
    }
    if (
      other.networkProfile === entry.networkProfile ||
      other.userDataDir === entry.userDataDir ||
      other.rpcPath === entry.rpcPath
    ) {
      throw new NetworkProfileError(
        `The ${profile} profile and data directory must differ from ${name}.`,
      );
    }
  }
  return Object.freeze({ ...entry, profile, chainId, genesisHash });
}

/**
 * Whether a build handles data left by earlier desktop releases: the pre-v3
 * wallet notice, the file-origin storage copy and the single-wallet seed
 * migration (src/main/index.ts). Every earlier release ran on testnet, so a
 * mainnet build starts in its own empty data directory and skips all three.
 */
export function migratesLegacyData(network: PinnedNetwork): boolean {
  return network.profile === 'testnet';
}

const chainIdHex = (chainId: number): string => `0x${chainId.toString(16)}`;

/** The network record the wallet bridge advertises as window.qrlWallet.network. */
export function nativeNetworkCapability(network: PinnedNetwork): QrlWalletNetwork {
  return {
    networkProfile: network.networkProfile,
    chainId: chainIdHex(network.chainId),
    genesisHash: network.genesisHash,
  };
}

/**
 * Build-time constants for the main and preload bundles (electron.vite.config.ts).
 * Throws for a profile that cannot run, so an unpinned mainnet stops
 * `electron-vite build` and `dev`, which every `dist*` script runs first.
 */
export function networkBuildDefines(
  value: unknown,
): Readonly<Record<'__QRL_NETWORK_PROFILE__' | '__QRL_WALLET_NETWORK__', string>> {
  const network = resolveNetwork(value);
  return {
    __QRL_NETWORK_PROFILE__: JSON.stringify(network.profile),
    __QRL_WALLET_NETWORK__: JSON.stringify(nativeNetworkCapability(network)),
  };
}

/**
 * The network values scripts/build-renderer.sh bakes into the renderer
 * (printed by scripts/network-values.mjs). The testnet block is always there
 * because the reused frontend's v3 profile requires it; a mainnet build adds
 * the mainnet block. Throws for a profile that cannot run.
 */
export function rendererNetworkValues(
  value: unknown,
  table: Readonly<Record<NetworkProfileName, NetworkTableEntry>> = NETWORKS,
): readonly (readonly [string, string])[] {
  const network = resolveNetwork(value, table);
  const testnet = resolveNetwork('testnet', table);
  const values: (readonly [string, string])[] = [
    ['NETWORK_PROFILE', network.profile],
    ['TESTNET_CHAIN_ID', chainIdHex(testnet.chainId)],
    ['TESTNET_GENESIS_HASH', testnet.genesisHash],
    ['TESTNET_RPC_PATH', testnet.rpcPath],
    ['TESTNET_QNS_REGISTRY', testnet.qnsRegistry],
    ['TESTNET_PROOF_ADDRESS', testnet.proofContract],
    ['TESTNET_FACTORY_ADDRESS', testnet.tokenFactory],
  ];
  if (network.profile === 'mainnet') {
    values.push(
      ['MAINNET_CHAIN_ID', chainIdHex(network.chainId)],
      ['MAINNET_GENESIS_HASH', network.genesisHash],
      ['MAINNET_RPC_PATH', network.rpcPath],
      ['MAINNET_QNS_REGISTRY', network.qnsRegistry],
      ['MAINNET_PROOF_ADDRESS', network.proofContract],
      ['MAINNET_FACTORY_ADDRESS', network.tokenFactory],
    );
  }
  return values;
}

// Replaced by electron-vite with the build's profile (networkBuildDefines), so
// a packaged app keeps the network it was built for and no launch-time
// environment can move it to another one. The environment is read only where
// the constant is absent: source-level tests and tooling.
declare const __QRL_NETWORK_PROFILE__: string | undefined;
const BUILD_NETWORK_PROFILE: unknown =
  typeof __QRL_NETWORK_PROFILE__ === 'string'
    ? __QRL_NETWORK_PROFILE__
    : process.env['QRL_NETWORK_PROFILE'];

/** The pinned network a build profile runs on, or the reason it cannot run. */
export type NetworkSelection =
  | { readonly network: PinnedNetwork; readonly error: null }
  | { readonly network: null; readonly error: string };

/**
 * resolveNetwork as a value: the pinned network, or the NetworkProfileError
 * message for a profile that cannot run. pinnedNetwork() serves the build's
 * selection from NETWORKS; tests pass a table with a pinned mainnet row.
 */
export function selectNetwork(
  value: unknown,
  table: Readonly<Record<NetworkProfileName, NetworkTableEntry>> = NETWORKS,
): NetworkSelection {
  try {
    return { network: resolveNetwork(value, table), error: null };
  } catch (err) {
    if (err instanceof NetworkProfileError) return { network: null, error: err.message };
    throw err;
  }
}

/** Never throws at import: electron.vite.config.ts and the tests load this module. */
const SELECTION = selectNetwork(BUILD_NETWORK_PROFILE);

/** The table row the build names, pinned or not; undefined for an unknown profile. */
function buildTableEntry(value: unknown): NetworkTableEntry | undefined {
  try {
    return NETWORKS[networkProfileName(value)];
  } catch {
    return undefined;
  }
}
const BUILD_ENTRY = buildTableEntry(BUILD_NETWORK_PROFILE);

/**
 * The pinned network this build runs on. Throws NetworkProfileError when the
 * build's network has no pinned identity, or when QRL_RPC_URL or
 * QRL_RPC_URL_SECONDARY is set to a URL the wallet rejects: main refuses to
 * start on it (src/main/index.ts), and RPC and signing refuse before any
 * request.
 */
export function pinnedNetwork(): PinnedNetwork {
  if (SELECTION.network === null) throw new NetworkProfileError(SELECTION.error);
  const rejectedRpcUrl = rejectedRpcUrls[0];
  if (rejectedRpcUrl !== undefined) throw new NetworkProfileError(rejectedRpcUrl);
  return SELECTION.network;
}

/** Primary JSON-RPC endpoint (QRL v3 `qrl_*` namespace): the prod backend's
 * RPC proxy for the build's network, matching the bundled renderer's provider
 * URL. Export QRL_RPC_URL (and the VITE_* dev vars for the renderer) to
 * build/run a staging app. Every endpoint must serve the pinned identity. */
export const RPC_URL = envUrl('QRL_RPC_URL', BUILD_ENTRY?.rpcUrl ?? '');

/** Secondary endpoint for failover, by default the table row's. Set
 * QRL_RPC_URL_SECONDARY to an empty string / "none" / "off" to disable failover
 * entirely (e.g. when the primary is a private node no shared proxy must ever
 * see). */
export const RPC_URL_SECONDARY = envUrlOptional(
  'QRL_RPC_URL_SECONDARY',
  BUILD_ENTRY?.rpcUrlSecondary ?? undefined,
);

// The autolock idle timeout is no longer a boot-time constant: it resolves per
// unlock as env QRL_AUTOLOCK_MS > settings store > DEFAULT_AUTOLOCK_MS. See
// getEffectiveAutolockMs() in src/main/settingsFile.ts.

/**
 * Origins the reused myqrlwallet-frontend talks to at runtime: the backend
 * tx-history/token API + the dApp-connect relay + the explorer. The desktop
 * build targets PRODUCTION (qrlwallet.com); the bundled renderer is built
 * with matching prod env vars (scripts/build-renderer.sh). Override with
 * QRL_FRONTEND_ORIGINS (space-separated) to repoint at the dev stack.
 */
let frontendOriginsWarned = false;

function frontendOrigins(): string[] {
  const fromEnv = process.env['QRL_FRONTEND_ORIGINS'];
  if (fromEnv) {
    const entries = fromEnv.split(/\s+/).filter(Boolean);
    const origins = entries
      .map(parseConnectOrigin)
      .filter((origin): origin is string => origin !== null);
    // Dropping an entry is the safe direction; say so once, by count only,
    // because an entry may carry credentials. A process warning keeps this
    // module free of runtime imports (scripts/build-renderer.sh runs it alone).
    if (origins.length < entries.length && !frontendOriginsWarned) {
      frontendOriginsWarned = true;
      process.emitWarning(
        `QRL_FRONTEND_ORIGINS: dropped ${entries.length - origins.length} entries. An origin must use https or wss, or http or ws on a loopback host, with no user name or password.`,
      );
    }
    return origins;
  }
  return [
    // prod backend: tx-history / token API, its websocket, and the
    // dApp-connect relay (same origin).
    'https://qrlwallet.com',
    'wss://qrlwallet.com',
    // block explorer API (token + NFT discovery). The explorer moved from
    // zondscan.com to shorscan.com; the bundled renderer builds every explorer
    // link and API call from the shorscan.com base (scripts/build-renderer.sh).
    'https://shorscan.com',
  ];
}

/**
 * `connect-src` allowlist for the renderer CSP: `self` plus the configured RPC
 * origins plus the frontend's backend/relay/explorer origins. Nothing else is
 * reachable from the renderer.
 */
export function connectSrcOrigins(): string[] {
  const origins = new Set<string>();
  for (const url of [RPC_URL, RPC_URL_SECONDARY]) {
    if (!url) continue; // secondary may be disabled (undefined)
    try {
      origins.add(new URL(url).origin);
    } catch {
      /* ignore malformed */
    }
  }
  for (const o of frontendOrigins()) origins.add(o);
  return [...origins];
}

/** Backend image origin, selected from the same build inputs as build-renderer.sh. */
export function rendererServerOrigin(): string {
  const mode = process.env.VITE_NODE_ENV;
  const production = !mode || mode === 'production';
  const server = production
    ? process.env.VITE_SERVER_URL_PRODUCTION
    : process.env.VITE_SERVER_URL_DEVELOPMENT;
  const fallback = production ? 'https://qrlwallet.com/api' : 'https://dev.qrlwallet.com/api';
  const raw = server === undefined || server === '' ? fallback : server;
  const parsed = parseRpcEndpointUrl(raw);
  if (!parsed) throw new Error('configured backend server URL must use https or loopback http');
  return new URL(parsed).origin;
}

export const APP_ID = 'com.digitalguards.qrlwallet.desktop';
export const PRODUCT_NAME = 'MyQRLWallet';
