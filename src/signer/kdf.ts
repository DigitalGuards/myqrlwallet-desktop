/**
 * Argon2id key-encryption-key derivation, via the Rust-backed @node-rs/argon2.
 *
 * This is the load-bearing control: even if every OS app-binding layer is
 * defeated by same-context malware, the attacker still only has an
 * Argon2id-hardened blob. We derive RAW key bytes (hashRaw), NOT a PHC string,
 * because we need a deterministic 32-byte KEK that the same password + stored
 * salt + stored params re-produces exactly.
 *
 * The single most dangerous mistake here is omitting the salt: @node-rs/argon2
 * auto-generates a random salt when none is supplied, which would make the KEK
 * unreproducible and brick the wallet. We ALWAYS pass the caller's stored salt.
 */
import { hashRaw, type Options } from '@node-rs/argon2';
import { AEAD, KDF_DEFAULTS, type KdfParams } from '../shared/constants';

const KDF_BOUNDS = {
  minSaltBytes: 8,
  maxSaltBytes: 64,
  minMemoryCost: 8,
  maxMemoryCost: 1_048_576,
  minTimeCost: 1,
  maxTimeCost: 64,
  minParallelism: 1,
  maxParallelism: 16,
} as const;

function assertValidKdfParams(salt: Buffer, params: KdfParams): void {
  if (salt.length < KDF_BOUNDS.minSaltBytes || salt.length > KDF_BOUNDS.maxSaltBytes) {
    throw new Error('argon2 salt length out of bounds');
  }
  if (params.algorithm !== KDF_DEFAULTS.algorithm) {
    throw new Error('unsupported argon2 algorithm');
  }
  if (params.version !== KDF_DEFAULTS.version) {
    throw new Error('unsupported argon2 version');
  }
  if (params.outputLen !== AEAD.KEY_BYTES) {
    throw new Error('unsupported argon2 output length');
  }
  if (
    !Number.isSafeInteger(params.memoryCost) ||
    params.memoryCost < KDF_BOUNDS.minMemoryCost ||
    params.memoryCost > KDF_BOUNDS.maxMemoryCost
  ) {
    throw new Error('argon2 memoryCost out of bounds');
  }
  if (
    !Number.isSafeInteger(params.timeCost) ||
    params.timeCost < KDF_BOUNDS.minTimeCost ||
    params.timeCost > KDF_BOUNDS.maxTimeCost
  ) {
    throw new Error('argon2 timeCost out of bounds');
  }
  if (
    !Number.isSafeInteger(params.parallelism) ||
    params.parallelism < KDF_BOUNDS.minParallelism ||
    params.parallelism > KDF_BOUNDS.maxParallelism
  ) {
    throw new Error('argon2 parallelism out of bounds');
  }
}

/**
 * Derive a 256-bit KEK. `password` is taken as a string (the only place a
 * password exists as a JS string in this process); it is converted to bytes by
 * the binding. `salt` and `params` come from the stored EncryptedSeed so the
 * derivation is deterministic across unlocks.
 */
export async function deriveKek(
  password: string,
  salt: Buffer,
  params: KdfParams,
): Promise<Buffer> {
  assertValidKdfParams(salt, params);
  const options: Options = {
    // KdfParams stores the enum values as plain numbers so they serialize into
    // the on-disk envelope; numeric enums accept them directly.
    algorithm: params.algorithm,
    version: params.version,
    salt,
    outputLen: params.outputLen,
    memoryCost: params.memoryCost,
    timeCost: params.timeCost,
    parallelism: params.parallelism,
  };
  const kek = await hashRaw(password, options);
  if (kek.length !== AEAD.KEY_BYTES) {
    throw new Error(`derived KEK length ${kek.length} != ${AEAD.KEY_BYTES}`);
  }
  // hashRaw returns a Node Buffer; hand it back as-is so the caller can wipe it.
  return kek;
}
