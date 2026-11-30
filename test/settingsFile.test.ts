/**
 * Settings store behaviour test (src/main/settingsFile.ts): the main-owned
 * userData/settings.json persistence and the autolock resolution order.
 *
 * Verified here:
 *   - write/read round-trip preserves the envelope
 *   - a partial update merges without clobbering the other field
 *   - a missing, corrupt, wrong-versioned, or extra-keyed file self-heals to
 *     defaults (and never throws)
 *   - stored autolockMs is clamped into [AUTOLOCK_MIN_MS, AUTOLOCK_MAX_MS]
 *   - the file is written 0600 (owner read/write only)
 *   - resolveAutolockMs order: env override > store > DEFAULT_AUTOLOCK_MS
 *
 * The pure file helpers take an explicit path, so this runs under
 * `node --test --import tsx` without the Electron runtime.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('origin migration completion preserves old settings and concurrent preference updates', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'settings-origin-migration-'));
  const file = path.join(directory, 'settings.json');
  await writeFile(
    file,
    JSON.stringify({
      v: 1,
      autolockMs: 120000,
      biometricUnlock: false,
      language: 'de',
      legacyNoticeAckV1: true,
    }),
  );
  assert.equal((await readSettingsFile(file)).walletOriginMigrationV1, undefined);
  await Promise.all([
    updateSettingsFile(file, { walletOriginMigrationV1: true }),
    updateSettingsFile(file, { language: 'zh-CN' }),
    updateSettingsFile(file, { autolockMs: 300000 }),
  ]);
  assert.deepEqual(await readSettingsFile(file), {
    v: 1,
    walletOriginMigrationV1: true,
    autolockMs: 300000,
    biometricUnlock: false,
    language: 'zh-CN',
    legacyNoticeAckV1: true,
  });
});

import {
  AUTOLOCK_MAX_MS,
  AUTOLOCK_MIN_MS,
  clampAutolockMs,
  readSettingsFile,
  resolveAutolockMs,
  updateSettingsFile,
  writeSettingsFile,
} from '../src/main/settingsFile';
import { DEFAULT_AUTOLOCK_MS } from '../src/shared/constants';
import { isRecord } from '../src/shared/guards';

async function tmpSettingsPath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qrl-settings-'));
  return path.join(dir, 'settings.json');
}

const preferences146 = {
  v: 1,
  language: 'ru',
  autolockMs: 900_000,
  biometricUnlock: false,
  legacyNoticeAckV1: true,
  walletOriginMigrationV1: true,
} as const;
const settings146 = { ...preferences146, unlockPhrase: 'Public blue river' };

test('a complete 1.4.6 file retains every preference and discards the legacy value on read', async () => {
  const file = await tmpSettingsPath();
  await writeFile(file, JSON.stringify(settings146));
  assert.deepEqual(await readSettingsFile(file), preferences146);
  assert.deepEqual(
    JSON.parse(await readFile(file, 'utf8')),
    settings146,
    'reads leave disk intact',
  );

  const updated = await updateSettingsFile(file, {});
  assert.deepEqual(updated, preferences146);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), preferences146);
  assert.deepEqual(await readSettingsFile(file), preferences146);
});

test('an update to a 1.4.6 file drops the legacy field and preserves all untouched preferences', async () => {
  const file = await tmpSettingsPath();
  await writeFile(file, JSON.stringify(settings146));
  const expected = { ...preferences146, language: 'es' };
  assert.deepEqual(await updateSettingsFile(file, { language: 'es' }), expected);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), expected);
  assert.deepEqual(await readSettingsFile(file), expected);
});

test('a complete 1.4.5 file reads without the legacy field or storage migration flag', async () => {
  const file = await tmpSettingsPath();
  const settings145 = {
    v: 1,
    language: 'de',
    autolockMs: 120_000,
    biometricUnlock: false,
    legacyNoticeAckV1: true,
  };
  await writeFile(file, JSON.stringify(settings145));
  assert.deepEqual(await readSettingsFile(file), settings145);
});

test('a truly unknown key in a 1.4.6 file still self-heals to defaults', async () => {
  const file = await tmpSettingsPath();
  await writeFile(file, JSON.stringify({ ...settings146, unknown: true }));
  assert.deepEqual(await readSettingsFile(file), { v: 1 });
  assert.deepEqual(await updateSettingsFile(file, { language: 'en' }), { v: 1, language: 'en' });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { v: 1, language: 'en' });
});

test('the ignored legacy field retains its string type and 64 UTF-16-unit bound', async () => {
  const file = await tmpSettingsPath();
  for (const unlockPhrase of ['W'.repeat(64), '𐐀'.repeat(32)]) {
    await writeFile(file, JSON.stringify({ ...preferences146, unlockPhrase }));
    assert.deepEqual(await readSettingsFile(file), preferences146);
  }
  for (const unlockPhrase of ['W'.repeat(65), '𐐀'.repeat(33), 42, null]) {
    await writeFile(file, JSON.stringify({ ...preferences146, unlockPhrase }));
    assert.deepEqual(await readSettingsFile(file), { v: 1 });
  }
});

test('write/read round-trip preserves the settings envelope', async () => {
  const file = await tmpSettingsPath();
  await writeSettingsFile(file, { v: 1, autolockMs: 900_000, biometricUnlock: false });
  const read = await readSettingsFile(file);
  assert.deepEqual(read, { v: 1, autolockMs: 900_000, biometricUnlock: false });
});

test('a partial update merges and preserves the untouched field', async () => {
  const file = await tmpSettingsPath();
  await writeSettingsFile(file, { v: 1, autolockMs: 900_000, biometricUnlock: false });
  const updated = await updateSettingsFile(file, { autolockMs: 60_000 });
  assert.deepEqual(updated, { v: 1, autolockMs: 60_000, biometricUnlock: false });
  assert.deepEqual(await readSettingsFile(file), updated, 'the merge must be persisted');
});

test('a missing file reads as defaults without throwing', async () => {
  const file = await tmpSettingsPath(); // never written
  assert.deepEqual(await readSettingsFile(file), { v: 1 });
});

test('corrupt JSON self-heals to defaults and stays writable', async () => {
  const file = await tmpSettingsPath();
  await writeFile(file, '{ not json at all', 'utf8');
  assert.deepEqual(await readSettingsFile(file), { v: 1 }, 'corrupt content must read as defaults');
  // Self-heal: the next write replaces the corrupt file cleanly.
  const updated = await updateSettingsFile(file, { biometricUnlock: true });
  assert.deepEqual(updated, { v: 1, biometricUnlock: true });
  assert.deepEqual(await readSettingsFile(file), updated);
});

test('an own __proto__ key counts as an extra key (strict envelope)', async () => {
  const file = await tmpSettingsPath();
  await writeFile(
    file,
    '{"v":1,"autolockMs":900000,"biometricUnlock":false,"__proto__":{"x":1}}',
    'utf8',
  );
  assert.deepEqual(await readSettingsFile(file), { v: 1 }, '__proto__ key -> defaults');
});

test('wrong version and extra keys count as corrupt (strict envelope)', async () => {
  const file = await tmpSettingsPath();
  await writeFile(file, JSON.stringify({ v: 2, autolockMs: 900_000 }), 'utf8');
  assert.deepEqual(await readSettingsFile(file), { v: 1 }, 'unknown version -> defaults');
  await writeFile(file, JSON.stringify({ v: 1, autolockMs: 900_000, extra: true }), 'utf8');
  assert.deepEqual(await readSettingsFile(file), { v: 1 }, 'extra key -> defaults');
  await writeFile(file, JSON.stringify({ v: 1, autolockMs: 'soon' }), 'utf8');
  assert.deepEqual(await readSettingsFile(file), { v: 1 }, 'wrong type -> defaults');
});

test('stored autolockMs is clamped into bounds on read and write', async () => {
  const file = await tmpSettingsPath();
  // A hand-edited file below/above the bounds reads back clamped.
  await writeFile(file, JSON.stringify({ v: 1, autolockMs: 5_000 }), 'utf8');
  assert.equal((await readSettingsFile(file)).autolockMs, AUTOLOCK_MIN_MS);
  await writeFile(file, JSON.stringify({ v: 1, autolockMs: 100_000_000 }), 'utf8');
  assert.equal((await readSettingsFile(file)).autolockMs, AUTOLOCK_MAX_MS);
  // A programmatic update clamps before persisting.
  const updated = await updateSettingsFile(file, { autolockMs: 1 });
  assert.equal(updated.autolockMs, AUTOLOCK_MIN_MS);
  const onDisk: unknown = JSON.parse(await readFile(file, 'utf8'));
  assert.ok(isRecord(onDisk));
  assert.equal(onDisk.autolockMs, AUTOLOCK_MIN_MS, 'the clamped value must be what hits disk');
});

test('clampAutolockMs bounds and non-finite handling', () => {
  assert.equal(clampAutolockMs(AUTOLOCK_MIN_MS), AUTOLOCK_MIN_MS);
  assert.equal(clampAutolockMs(AUTOLOCK_MAX_MS), AUTOLOCK_MAX_MS);
  assert.equal(clampAutolockMs(AUTOLOCK_MIN_MS - 1), AUTOLOCK_MIN_MS);
  assert.equal(clampAutolockMs(AUTOLOCK_MAX_MS + 1), AUTOLOCK_MAX_MS);
  assert.equal(clampAutolockMs(Number.NaN), DEFAULT_AUTOLOCK_MS);
  assert.equal(clampAutolockMs(Number.POSITIVE_INFINITY), DEFAULT_AUTOLOCK_MS);
});

test('the settings file is written 0600', { skip: process.platform === 'win32' }, async () => {
  const file = await tmpSettingsPath();
  await writeSettingsFile(file, { v: 1, autolockMs: 900_000 });
  const mode = (await stat(file)).mode & 0o777;
  assert.equal(mode, 0o600, 'owner read/write only');
});

test('autolock resolution order: env > store > default', () => {
  // A valid env override wins outright (and is deliberately NOT clamped:
  // operator escape hatch, matching the pre-store QRL_AUTOLOCK_MS behavior).
  assert.equal(resolveAutolockMs('120000', 900_000), 120_000);
  assert.equal(resolveAutolockMs('10000', 900_000), 10_000, 'env override is unclamped');
  // No env: the stored value applies, clamped.
  assert.equal(resolveAutolockMs(undefined, 900_000), 900_000);
  assert.equal(resolveAutolockMs('', 900_000), 900_000, 'blank env falls through');
  assert.equal(resolveAutolockMs(undefined, 1), AUTOLOCK_MIN_MS, 'stored value is clamped');
  // Invalid env values fall through to the store rather than yielding NaN.
  assert.equal(resolveAutolockMs('abc', 900_000), 900_000);
  assert.equal(resolveAutolockMs('-5', 900_000), 900_000);
  assert.equal(resolveAutolockMs('0', 900_000), 900_000);
  assert.equal(resolveAutolockMs('2147483648', 900_000), 900_000);
  // Nothing configured: the default.
  assert.equal(resolveAutolockMs(undefined, undefined), DEFAULT_AUTOLOCK_MS);
});

test('the legacy-notice acknowledgement round-trips and leaves other keys alone', async () => {
  const file = await tmpSettingsPath();
  await writeSettingsFile(file, { v: 1, autolockMs: 900_000 });
  assert.equal((await readSettingsFile(file)).legacyNoticeAckV1, undefined);

  const stored = await updateSettingsFile(file, { legacyNoticeAckV1: true });
  assert.equal(stored.legacyNoticeAckV1, true);
  assert.equal(stored.autolockMs, 900_000, 'an unrelated setting survives the patch');
  assert.equal((await readSettingsFile(file)).legacyNoticeAckV1, true);
});
