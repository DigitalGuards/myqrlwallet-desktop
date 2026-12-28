/**
 * Zod schemas for every value that crosses a process boundary.
 *
 * Defense-in-depth: the renderer is treated as fully untrusted, so the main
 * process validates every IPC argument against these schemas BEFORE acting,
 * and the signer re-validates the subset it receives. Parsing (not just
 * type-asserting) means malformed/oversized/extra-keyed inputs are rejected at
 * the boundary instead of reaching crypto code.
 *
 * zod 4 matches the version used by myqrlwallet-frontend.
 */
import { z } from 'zod';
import { LANGUAGES } from './language';
import { THEMES } from './theme';

export const LanguageSchema = z.enum(LANGUAGES);
/** The colour theme a renderer may pick: exactly one of three strings. */
export const ThemePreferenceSchema = z.enum(THEMES);
import { MLDSA87, SCHEME } from './constants';
import { QRL_ADDRESS_PATTERN } from './address';
import { assertValidQrlAddressCase } from './addressCase';
import { typedDataSchemeVersion, validateTypedDataPayload } from './typedData';
import { hasBoundedTypedDataIpcSize } from './typedDataIpcSize';

/** Preserve the desktop's UTF-16 input caps across Zod's code-point length change.
 * The password cap must also match the native unlock window's string.length check. */
function maxUtf16Length(maximum: number) {
  return (value: string, context: z.RefinementCtx<string>): void => {
    if (value.length > maximum) {
      context.addIssue({ code: 'too_big', origin: 'string', maximum, inclusive: true });
    }
  };
}

/** A native QIP-55 address: uppercase `Q` plus 128 hexadecimal characters.
 * This schema checks shape. Typed-data payloads also check public checksum
 * casing here; transaction addresses are checked again by the signer. */
export const AddressSchema = z
  .string()
  .regex(QRL_ADDRESS_PATTERN, 'must be an uppercase-Q-prefixed 64-byte hex address');

/** A wallet.js 51-byte hex extended seed (3-byte descriptor || 48-byte seed). */
export const HexSeedSchema = z
  .string()
  .regex(/^(0x)?[0-9a-fA-F]{102}$/, 'must be a 51-byte hex extended seed');

/** Bare or 0x-prefixed hex of even length. */
const HexSchema = z
  .string()
  .regex(/^(0x)?[0-9a-fA-F]*$/, 'must be hex')
  .refine((s) => (s.startsWith('0x') ? s.length % 2 === 0 : s.length % 2 === 0), 'odd hex length');

/** A non-negative integer-valued decimal string (wei/shor amounts). */
const DecimalAmountSchema = z.string().regex(/^\d+$/, 'must be a base-10 integer string').max(80);

export const FeeLevelSchema = z.enum(['low', 'medium', 'high']);

/**
 * A gas limit, in gas units, as a canonical base-10 string.
 *
 * Canonical means no `0x`, no leading zeros, no sign and no whitespace, so a
 * single decimal spelling reaches the builder, the signer and the trusted
 * confirm window: `350000` and `000000000000350000` can never both be shown
 * for the same limit. Zero is rejected, because a zero gas limit can never
 * produce an executable transaction. The 18-digit cap keeps the value far
 * below the BigInt range the builder does arithmetic in while staying orders
 * of magnitude above any real block gas limit; the authoritative upper bound
 * is the latest block's gas limit, which needs an RPC read and so is enforced
 * in `src/main/rpc.ts` on the build path and in `REQUEST_SIGNATURE`.
 *
 * Used for BOTH the dApp-requested limit on a build request and the limit on
 * the assembled transaction handed to `REQUEST_SIGNATURE`. Every renderer call
 * site passes main's own build output back, which is always in this form.
 */
export const GasLimitSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,17}$/, 'must be a canonical positive base-10 gas limit');

// ---------------------------------------------------------------------------
// Renderer -> main request payloads
// ---------------------------------------------------------------------------

export const GetBalanceRequestSchema = z.object({ address: AddressSchema }).strict();

export const BuildTransactionRequestSchema = z
  .object({
    from: AddressSchema,
    to: AddressSchema,
    /** Amount in the chain's smallest unit, as a decimal string. */
    value: DecimalAmountSchema,
    feeLevel: FeeLevelSchema.optional().default('medium'),
    /** Optional contract calldata (capped at 128 KiB plus optional 0x prefix). */
    data: HexSchema.max(2 * 128 * 1024 + 2).optional(),
    /**
     * Optional dApp-requested gas limit (canonical decimal gas units).
     *
     * Some contract flows need headroom the wallet's own estimate cannot see:
     * QuantaSwap's HTLCv3 settlement asks for `estimateGas + 250000` because a
     * claim/refund/release that runs out of gas defers the payout into a
     * credit. The builder therefore takes `max(this value, its own buffered
     * estimate)`: a request below the estimate cannot produce a failing
     * transaction, and a request above it is honoured exactly as asked.
     * Absent means "estimate it", which is the pre-existing behaviour.
     */
    gas: GasLimitSchema.optional(),
  })
  .strict();

/**
 * A fully-assembled unsigned transaction (output of buildTransaction).
 * QRL v3 uses EIP-1559 type-2 transactions, matching the web wallet
 * (`qrlStore.sendTransaction`): a `maxFeePerGas` / `maxPriorityFeePerGas`
 * pair rather than a legacy `gasPrice`. All amounts are decimal strings in
 * the smallest unit; the signer converts to the hex shape web3 expects.
 */
export const UnsignedTransactionSchema = z
  .object({
    from: AddressSchema,
    to: AddressSchema,
    value: DecimalAmountSchema,
    nonce: z.number().int().nonnegative(),
    /** Canonical decimal gas limit: main's own build output, round-tripped by
     * the renderer. See {@link GasLimitSchema}. */
    gas: GasLimitSchema,
    maxFeePerGas: DecimalAmountSchema,
    maxPriorityFeePerGas: DecimalAmountSchema,
    chainId: z.number().int().positive(),
    type: z.literal('0x2').default('0x2'),
    data: HexSchema.max(2 * 128 * 1024 + 2).optional(),
  })
  .strict();

/**
 * Optional dApp-connect provenance attached to a signature request by the
 * renderer when the request originated from a connected dApp session. It is
 * renderer-supplied and therefore UNTRUSTED display metadata: the trusted
 * confirm modal renders it under an explicit "unverified, dApp-supplied"
 * label so the user knows which dApp asked, while the tx facts themselves
 * stay main-computed. Strictly bounded so it cannot smuggle bulk data.
 */
/* eslint-disable no-control-regex -- the whole point of this pattern is to reject control chars */
// Reject C0+C1 control chars, Unicode line/paragraph separators (U+2028/9),
// bidi marks (U+200E/F) and bidi overrides/isolates (U+202A-E, U+2066-9) in a
// dApp display name: it is rendered into the trusted confirm dialog, so
// line-break/bidi injection must die at the boundary.
const DAPP_NAME_SAFE =
  /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+$/;
/* eslint-enable no-control-regex */

export const DAppOriginSchema = z
  .object({
    via: z.literal('dapp'),
    /** dApp display name from ORIGINATOR_INFO. Rejects C0+C1 control chars,
     * Unicode line/paragraph separators (U+2028/U+2029), bidi marks
     * (U+200E/U+200F), and bidi overrides/isolates (U+202A-E, U+2066-9): the
     * name is rendered into the trusted confirm dialog, so line-break/bidi
     * injection dies at the boundary (defense-in-depth; the qrlconnect URI
     * ingress is ASCII-only anyway). */
    name: z
      .string()
      .min(1)
      .superRefine(maxUtf16Length(64))
      .regex(DAPP_NAME_SAFE, 'control characters not allowed'),
    /** dApp URL from ORIGINATOR_INFO; a plain http(s) URL, or empty when the
     * dApp supplied something unusable (the renderer sanitiser maps a
     * non-http(s)/unparseable URL to '' rather than dropping provenance). */
    url: z
      .string()
      .superRefine(maxUtf16Length(256))
      .refine((s) => {
        if (s === '') return true;
        try {
          const u = new URL(s);
          return u.protocol === 'https:' || u.protocol === 'http:';
        } catch {
          return false;
        }
      }, 'must be an http(s) URL or empty'),
    /** Relay channel id of the session the request arrived on. */
    channelId: z
      .string()
      .min(1)
      .superRefine(maxUtf16Length(64))
      .regex(/^[0-9a-fA-F-]+$/, 'must be a hex/uuid channel id'),
  })
  .strict();

/**
 * Parse the bounded type graph and every value before main computes a summary.
 * Both boundaries check public address checksums using the same QIP-55 rule.
 */
export const TypedDataPayloadSchema = z
  .unknown()
  .refine(hasBoundedTypedDataIpcSize, 'typed data exceeds aggregate IPC size limit')
  .transform((value, context) => {
    try {
      return validateTypedDataPayload(value, (address) =>
        assertValidQrlAddressCase(address, 'typed-data'),
      );
    } catch (error) {
      context.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : 'invalid typed data payload',
      });
      return z.NEVER;
    }
  });

export const TypedDataSignatureRequestSchema = z
  .object({
    kind: z.literal('typedData'),
    payload: TypedDataPayloadSchema,
    signer: AddressSchema,
    origin: DAppOriginSchema.optional(),
  })
  .strict();

/** Signing requests mirror qrl_signTransaction, qrl_signMessage and qrl_signTypedData. */
export const SignatureRequestSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('transaction'),
      tx: UnsignedTransactionSchema,
      origin: DAppOriginSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('message'),
      messageHex: HexSchema.max(2 * 64 * 1024),
      // The account the caller intends to sign with. The signer REJECTS the
      // request when this differs from the unlocked session's address, so a
      // renderer whose account state has diverged from the signer (or a dApp
      // session pinned to another account) can never obtain a signature from
      // an unintended key. Transactions carry the same binding via tx.from.
      signer: AddressSchema,
      origin: DAppOriginSchema.optional(),
    })
    .strict(),
  TypedDataSignatureRequestSchema,
]);

/**
 * Passwords are never logged and never persisted. Bounded to defeat
 * resource-exhaustion via an absurd Argon2 input. Minimum length is enforced
 * at provisioning time, not unlock time (an existing wallet may predate a
 * stricter policy).
 */
export const PasswordSchema = z.string().min(1).superRefine(maxUtf16Length(1024));

/**
 * `password` is optional: omitting it asks main to unlock via a KEK retrieved
 * from the OS keychain (macOS Touch ID / passcode), the defense-in-depth path.
 * `address` selects which wallet to unlock (multi-wallet); omitted = active.
 */
export const UnlockRequestSchema = z
  .object({ password: PasswordSchema.optional(), address: AddressSchema.optional() })
  .strict();

/**
 * Import from EITHER a mnemonic or a raw hex extended seed (exactly one).
 * The two are equivalent encodings of the same 51 bytes, so the signer
 * regenerates the mnemonic from a hex-seed import and the stored envelope is
 * identical either way.
 */
export const ImportWalletRequestSchema = z
  .object({
    /** BIP39-style mnemonic; word count validated downstream by wallet.js. */
    mnemonic: z.string().min(1).superRefine(maxUtf16Length(4096)).optional(),
    /** Raw 51-byte hex extended seed (the web wallet's "hex seed" import). */
    hexSeed: HexSeedSchema.optional(),
    password: PasswordSchema,
    /** Opt-in: also stash the KEK in the OS keychain (macOS user-presence). */
    useKeychain: z.boolean().optional().default(false),
  })
  .strict()
  .refine((r) => (r.mnemonic === undefined) !== (r.hexSeed === undefined), {
    message: 'provide exactly one of mnemonic or hexSeed',
  });

/** Remove one wallet. Omitted address = the active wallet (back-compat). */
export const RemoveWalletRequestSchema = z
  .object({ address: AddressSchema.optional() })
  .strict()
  .optional();

export const SetActiveWalletRequestSchema = z.object({ address: AddressSchema }).strict();

/** Generate a brand-new wallet inside the signer (no mnemonic supplied). */
export const CreateWalletRequestSchema = z
  .object({
    password: PasswordSchema,
    useKeychain: z.boolean().optional().default(false),
  })
  .strict();

const RawTransactionSchema = z
  .string()
  .superRefine(maxUtf16Length(2 * 256 * 1024 + 2))
  .regex(/^0x(?:[0-9a-fA-F]{2})+$/, 'must be non-empty, byte-aligned 0x hex');

export const SendRawTransactionRequestSchema = z.object({ rawTx: RawTransactionSchema }).strict();

// ---------------------------------------------------------------------------
// main -> renderer response payloads (typed for the renderer's convenience)
// ---------------------------------------------------------------------------

export type GetBalanceRequest = z.infer<typeof GetBalanceRequestSchema>;
export type BuildTransactionRequest = z.infer<typeof BuildTransactionRequestSchema>;
export type UnsignedTransaction = z.infer<typeof UnsignedTransactionSchema>;
export type SignatureRequest = z.infer<typeof SignatureRequestSchema>;
export type DAppOrigin = z.infer<typeof DAppOriginSchema>;
export type UnlockRequest = z.infer<typeof UnlockRequestSchema>;
export type ImportWalletRequest = z.infer<typeof ImportWalletRequestSchema>;
export type CreateWalletRequest = z.infer<typeof CreateWalletRequestSchema>;
export type RemoveWalletRequest = z.infer<typeof RemoveWalletRequestSchema>;
export type SetActiveWalletRequest = z.infer<typeof SetActiveWalletRequestSchema>;
export type SendRawTransactionRequest = z.infer<typeof SendRawTransactionRequestSchema>;
export type FeeLevel = z.infer<typeof FeeLevelSchema>;

/** One provisioned wallet as reported to the renderer (public data only). */
export interface WalletInfo {
  address: string;
  /** Whether this wallet's KEK is currently backed by the OS keychain. */
  keychainBacked: boolean;
}

export interface WalletListResult {
  wallets: WalletInfo[];
  /** The active wallet's address, or null when no wallet exists. */
  active: string | null;
  /**
   * True when `wallets` is every wallet on this device. False while a damaged
   * file or a missing folder may hide one: that wallet comes back with its
   * file, so nothing may be erased for good because it is not in the list.
   */
  complete: boolean;
}

export interface BalanceResult {
  address: string;
  /** Balance in the smallest unit, decimal string. */
  balance: string;
}

export interface WalletStatus {
  hasWallet: boolean;
  locked: boolean;
  /** The unlocked session's address, else the active wallet's address. */
  address: string | null;
  /** Epoch ms when the current session auto-locks, or null if locked. */
  unlockExpiresAt: number | null;
  /** Whether the active wallet's KEK is currently backed by the OS keychain. */
  keychainBacked: boolean;
  /** Every provisioned wallet on this device (public data only). */
  wallets: WalletInfo[];
  /** The active wallet's address, or null when no wallet exists. */
  activeAddress: string | null;
}

export interface CreateWalletResult {
  status: WalletStatus;
  /** One-time recovery mnemonic for the user to back up. Never persisted in
   * plaintext; display it once and drop it. The hex seed never leaves the signer. */
  mnemonic: string;
}

function fixedHexSchema(bytes: number): z.ZodString {
  return z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`));
}

const TransactionSignatureResultSchema = z
  .object({
    kind: z.literal('transaction'),
    /** The signed raw transaction, duplicated under both names for renderer
     * compatibility. The union-level refinement requires exact equality. */
    signature: RawTransactionSchema,
    rawTransaction: RawTransactionSchema,
    /** Signer address in the native `Q` + 128-hex-character form. */
    signer: AddressSchema,
    /** Signer-computed transaction hash when supplied by web3: 64 bytes on
     * the Keccak-512 network, 32 bytes on earlier ones. */
    transactionHash: z.union([fixedHexSchema(32), fixedHexSchema(64)]).optional(),
  })
  .strict();

const AccountBoundSignatureFields = {
  /** Hex ML-DSA-87 signature (exactly 4627 bytes). */
  signature: fixedHexSchema(MLDSA87.SIGNATURE_BYTES),
  /** Hex ML-DSA-87 public key (exactly 2592 bytes). */
  publicKey: fixedHexSchema(MLDSA87.PUBLIC_KEY_BYTES),
  /** Three-byte ML-DSA wallet descriptor used with the key to derive `signer`. */
  descriptor: z.string().regex(/^0x01[0-9a-fA-F]{4}$/, 'must be a 3-byte ML-DSA descriptor'),
  /** Signer address in the native `Q` + 128-hex-character form. */
  signer: AddressSchema,
  /** SHAKE256 digest that was signed (exactly 64 bytes). */
  digest: fixedHexSchema(MLDSA87.DIGEST_BYTES),
} as const;

const MessageSignatureResultSchema = z
  .object({
    kind: z.literal('message'),
    ...AccountBoundSignatureFields,
    /** Byte-matches the web wallet and SDK message-signing domain. */
    schemeVersion: z.literal(SCHEME.TAG_MSG),
  })
  .strict();

const TypedDataSignatureResultSchema = z
  .object({
    kind: z.literal('typedData'),
    ...AccountBoundSignatureFields,
    /** Byte-matches the web wallet and SDK typed-data signing domain. */
    schemeVersion: z.enum([SCHEME.TAG_TYPED, SCHEME.TAG_TYPED_V2]),
  })
  .strict();

/** Runtime parser for every successful signer response. The signer is a
 * separate process, so TypeScript types alone do not enforce this boundary. */
export const SignatureResultSchema = z
  .discriminatedUnion('kind', [
    TransactionSignatureResultSchema,
    MessageSignatureResultSchema,
    TypedDataSignatureResultSchema,
  ])
  .refine((result) => result.kind !== 'transaction' || result.signature === result.rawTransaction, {
    message: 'transaction signature and rawTransaction must match',
  });

export type TransactionSignatureResult = z.infer<typeof TransactionSignatureResultSchema>;
export type MessageSignatureResult = z.infer<typeof MessageSignatureResultSchema>;
export type TypedDataSignatureResult = z.infer<typeof TypedDataSignatureResultSchema>;
export type SignatureResult = z.infer<typeof SignatureResultSchema>;

/** Parse a signer-process response and bind it to the request main sent. This
 * prevents a malformed, stale, or wrong-arm child response from crossing the
 * context bridge under a valid TypeScript assertion. */
export function parseSignatureResultForRequest(
  value: unknown,
  request: SignatureRequest,
): SignatureResult {
  const result = SignatureResultSchema.parse(value);
  if (result.kind !== request.kind) {
    throw new Error('signer returned a result for a different request kind');
  }
  const expectedSigner = request.kind === 'transaction' ? request.tx.from : request.signer;
  if (result.signer.toLowerCase() !== expectedSigner.toLowerCase()) {
    throw new Error('signer returned a result for a different account');
  }
  if (
    request.kind === 'typedData' &&
    result.kind === 'typedData' &&
    result.schemeVersion !== typedDataSchemeVersion(request.payload)
  ) {
    throw new Error('signer returned a result for a different typed-data scheme');
  }
  return result;
}
