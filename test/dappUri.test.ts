/**
 * qrlconnect:// ingress tests: shape validation (scheme/length/charset), argv
 * extraction (only the first canonical arg is data), rate limiting (hostile
 * protocol-launch floods), and the cold-start buffer/flush lifecycle. Pure
 * logic, no Electron, so it runs under `node --test --import tsx`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DAPP_URI_MAX_LENGTH,
  DAPP_URI_RATE_LIMIT_MS,
  DappUriIngress,
  dappUriRefusalRule,
  describeDappUriShape,
  describeRefusedDappUriArg,
  extractDappUriFromArgv,
  isValidDappUri,
} from '../src/main/dappUri';

// Main deliberately does not decode the bearer payload. The renderer's PQP3
// parser owns q/base45 validation and capability zeroization.
const URI = 'qrlconnect://?q=PQP3-OPAQUE-BEARER';
const WAKE_URI = 'qrlconnect://?wake=00112233-4455-6677-8899-aabbccddeeff';

test('isValidDappUri accepts real URIs and rejects junk', () => {
  assert.equal(isValidDappUri(URI), true);
  assert.equal(isValidDappUri(WAKE_URI), true, 'canonical stored-session wake URI accepted');
  assert.equal(
    isValidDappUri('QRLCONNECT://?q=ABC'),
    false,
    'non-canonical scheme casing rejected',
  );
  // Wrong scheme / not a URI at all.
  assert.equal(isValidDappUri('https://example.com'), false);
  assert.equal(isValidDappUri('qrlconnect'), false, 'bare scheme with no payload');
  assert.equal(isValidDappUri('qrlconnect:?q=ABC'), false, 'missing canonical slashes');
  assert.equal(isValidDappUri('qrlconnect://host?q=ABC'), false, 'authority rejected');
  assert.equal(isValidDappUri('qrlconnect://?'), false, 'empty query rejected');
  assert.equal(isValidDappUri('qrlconnect://?q='), false, 'empty bearer payload rejected');
  assert.equal(isValidDappUri('qrlconnect://?wake='), false, 'empty wake id rejected');
  assert.equal(isValidDappUri('qrlconnect://?q=ABC#fragment'), false, 'fragment rejected');
  assert.equal(
    isValidDappUri('qrlconnect://connect?v=2&data=PQP1abcdef'),
    false,
    'retired PQP1/v2 route rejected',
  );
  assert.equal(isValidDappUri(''), false);
  // Oversized.
  assert.equal(isValidDappUri('qrlconnect://?q=' + 'A'.repeat(DAPP_URI_MAX_LENGTH)), false);
  // At the bound is fine.
  const prefix = 'qrlconnect://?q=';
  const atBound = prefix + 'A'.repeat(DAPP_URI_MAX_LENGTH - prefix.length);
  assert.equal(isValidDappUri(atBound), true);
  // Control chars and non-ASCII rejected.
  assert.equal(isValidDappUri('qrlconnect://a\nb'), false);
  assert.equal(isValidDappUri('qrlconnect://a\u0000b'), false);
  assert.equal(isValidDappUri('qrlconnect://café'), false);
});

test('extractDappUriFromArgv picks the first canonical arg only', () => {
  assert.equal(extractDappUriFromArgv(['/usr/bin/app', '--flag', URI]), URI);
  assert.equal(
    extractDappUriFromArgv([URI, 'qrlconnect://?q=second']),
    URI,
    'only the first qrlconnect arg is consumed',
  );
  assert.equal(
    extractDappUriFromArgv(['qrlconnect://connect?v=2', URI]),
    URI,
    'malformed lookalikes cannot mask a later canonical URI',
  );
  assert.equal(extractDappUriFromArgv(['/usr/bin/app', '--no-uri']), null);
  assert.equal(extractDappUriFromArgv([]), null);
});

function makeIngress() {
  let now = 0;
  const delivered: string[] = [];
  // Mirrors the real deliver(): consults LIVE window state on every call.
  const state = { deliverable: true };
  const ingress = new DappUriIngress({
    deliver: (uri) => {
      if (!state.deliverable) return false;
      delivered.push(uri);
      return true;
    },
    now: () => now,
  });
  return {
    ingress,
    delivered,
    state,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

test('ingress buffers while the renderer cannot receive and flushes on ready', () => {
  const { ingress, delivered, state } = makeIngress();
  state.deliverable = false; // cold start: main frame still loading
  assert.equal(ingress.offer(URI), 'buffered');
  assert.deepEqual(delivered, []);
  state.deliverable = true;
  ingress.rendererReady();
  assert.deepEqual(delivered, [URI], 'buffered URI flushed on renderer load');
});

test('ingress delivers immediately whenever live delivery succeeds', () => {
  const { ingress, delivered, state, tick } = makeIngress();
  assert.equal(ingress.offer(URI), 'delivered');
  assert.deepEqual(delivered, [URI]);

  // Renderer goes away (reload/close): live check fails, URI buffers, and the
  // next renderer load flushes it. No stateful ready flag to get stuck.
  state.deliverable = false;
  tick(DAPP_URI_RATE_LIMIT_MS);
  const second = 'qrlconnect://?q=second';
  assert.equal(ingress.offer(second), 'buffered');
  state.deliverable = true;
  ingress.rendererReady();
  assert.deepEqual(delivered, [URI, second]);
});

test('ingress rejects invalid URIs and rate-limits floods (latest buffered wins)', () => {
  const { ingress, delivered, state, tick } = makeIngress();
  state.deliverable = false;
  assert.equal(ingress.offer('https://not-qrlconnect'), 'rejected');

  // Flood: first accepted (buffered), the rest inside the window dropped.
  assert.equal(ingress.offer(URI), 'buffered');
  assert.equal(ingress.offer('qrlconnect://?q=flood1'), 'rejected');
  assert.equal(ingress.offer('qrlconnect://?q=flood2'), 'rejected');

  // After the window, a new URI is accepted and REPLACES the buffered one.
  tick(DAPP_URI_RATE_LIMIT_MS);
  const replacement = 'qrlconnect://?q=replacement';
  assert.equal(ingress.offer(replacement), 'buffered');
  state.deliverable = true;
  ingress.rendererReady();
  assert.deepEqual(delivered, [replacement], 'buffer depth is 1, latest wins');
});

test('ingress keeps the URI pending when a flush delivery fails mid-flight', () => {
  const { ingress, delivered, state } = makeIngress();
  state.deliverable = false;
  assert.equal(ingress.offer(URI), 'buffered');
  // Flush attempt fails (window torn down between events): URI stays pending.
  ingress.rendererReady();
  assert.deepEqual(delivered, []);
  // Next renderer load gets it.
  state.deliverable = true;
  ingress.rendererReady();
  assert.deepEqual(delivered, [URI]);
});

// The Windows shell adds the path "/" after the empty host when it starts the
// registered program, so `qrlconnect://?q=...` arrives with a third slash.
// Percent escapes, plus signs and stars arrive as sent. Made-up payloads only.
const SHELL_PAYLOAD = 'TESTPAYLOAD%2B1+2*3';
const SHELL_URI = `qrlconnect:///?q=${SHELL_PAYLOAD}`;
const SHELL_CANONICAL = `qrlconnect://?q=${SHELL_PAYLOAD}`;
const SHELL_WAKE_URI = 'qrlconnect:///?wake=00112233-4455-6677-8899-aabbccddeeff';

/** A second-instance argv as Windows hands it over: program, switches, link. */
const WINDOWS_ARGV_HEAD = [
  'MyQRLWallet.exe',
  '--standard-schemes=app',
  '--secure-schemes=app',
  '--fetch-schemes=app',
  '--code-cache-schemes=app',
  '--streaming-schemes',
  '--allow-file-access-from-files',
  '--original-process-start-time=1',
];

/** Lookalikes of the shell form and the earlier negative cases: all refused. */
const REFUSED = [
  'qrlconnect:?q=TESTPAYLOAD',
  'qrlconnect:/?q=TESTPAYLOAD',
  'qrlconnect:////?q=TESTPAYLOAD',
  'qrlconnect://host/?q=TESTPAYLOAD',
  'qrlconnect://host?q=TESTPAYLOAD',
  'qrlconnect:///host?q=TESTPAYLOAD',
  'qrlconnect:///path/?q=TESTPAYLOAD',
  'qrlconnect:\\\\\\?q=TESTPAYLOAD',
  'qrlconnect:%2F%2F%2F?q=TESTPAYLOAD',
  'QRLCONNECT:///?q=TESTPAYLOAD',
  'Qrlconnect:///?q=TESTPAYLOAD',
  'QRLCONNECT://?q=TESTPAYLOAD',
  'qrlconnect:///?q=TESTPAYLOAD#fragment',
  'qrlconnect://?q=TESTPAYLOAD#fragment',
  'qrlconnect:///?q=',
  'qrlconnect://?q=',
  'qrlconnect:///?wake=',
  'qrlconnect://?wake=',
  'qrlconnect:///?',
  'qrlconnect:///',
  'qrlconnect:///?Q=TESTPAYLOAD',
  'qrlconnect:///?v=2&q=TESTPAYLOAD',
  'qrlconnect:///??q=TESTPAYLOAD',
  ' qrlconnect:///?q=TESTPAYLOAD',
  'qrlconnect:///?q=TESTPAYLOAD ',
  'qrlconnect:///?q=TEST\nPAYLOAD',
  'qrlconnect:///?q=TEST\u0000PAYLOAD',
  'qrlconnect://?q=TEST\u0000PAYLOAD',
  'qrlconnect:///?q=TESTPAYLOADé',
  'qrlconnect://?q=TESTPAYLOADé',
  'qrlconnect:///?q=' + 'A'.repeat(DAPP_URI_MAX_LENGTH),
  'qrlconnect://?q=' + 'A'.repeat(DAPP_URI_MAX_LENGTH),
];

test('extractDappUriFromArgv turns the Windows shell form into the canonical link', () => {
  assert.equal(extractDappUriFromArgv([...WINDOWS_ARGV_HEAD, SHELL_URI]), SHELL_CANONICAL);
  assert.equal(extractDappUriFromArgv([...WINDOWS_ARGV_HEAD, SHELL_WAKE_URI]), WAKE_URI);
  // Cold start reads process.argv.slice(1): the program entry is gone.
  assert.equal(extractDappUriFromArgv([...WINDOWS_ARGV_HEAD.slice(1), SHELL_URI]), SHELL_CANONICAL);
});

test('offer() delivers the canonical link for the Windows shell form', () => {
  const q = makeIngress();
  assert.equal(q.ingress.offer(SHELL_URI), 'delivered');
  assert.deepEqual(q.delivered, [SHELL_CANONICAL]);

  const wake = makeIngress();
  assert.equal(wake.ingress.offer(SHELL_WAKE_URI), 'delivered');
  assert.deepEqual(wake.delivered, [WAKE_URI]);
});

test('offer() buffers the canonical link for the Windows shell form and flushes it', () => {
  const q = makeIngress();
  const attempts: string[] = [];
  const ingress = new DappUriIngress({
    deliver: (uri) => {
      attempts.push(uri);
      return q.state.deliverable;
    },
    now: () => 0,
  });
  q.state.deliverable = false;
  assert.equal(ingress.offer(SHELL_URI), 'buffered');
  q.state.deliverable = true;
  ingress.rendererReady();
  assert.deepEqual(
    attempts,
    [SHELL_CANONICAL, SHELL_CANONICAL],
    'every attempt sees the canonical link',
  );

  const wake = makeIngress();
  wake.state.deliverable = false;
  assert.equal(wake.ingress.offer(SHELL_WAKE_URI), 'buffered');
  wake.state.deliverable = true;
  wake.ingress.rendererReady();
  assert.deepEqual(wake.delivered, [WAKE_URI]);
});

test('lookalikes of the Windows shell form and the earlier negative cases stay refused', () => {
  for (const candidate of REFUSED) {
    const label = JSON.stringify(candidate.slice(0, 40));
    assert.equal(isValidDappUri(candidate), false, `isValidDappUri refuses ${label}`);
    assert.equal(
      extractDappUriFromArgv([...WINDOWS_ARGV_HEAD, candidate]),
      null,
      `argv refuses ${label}`,
    );
    const { ingress, delivered } = makeIngress();
    assert.equal(ingress.offer(candidate), 'rejected', `offer() refuses ${label}`);
    assert.deepEqual(delivered, []);
  }
});

test('the length cap applies to the canonical form of a Windows shell link', () => {
  const canonicalPrefix = 'qrlconnect://?q=';
  const payloadAtBound = 'A'.repeat(DAPP_URI_MAX_LENGTH - canonicalPrefix.length);
  const shellAtBound = `qrlconnect:///?q=${payloadAtBound}`;
  assert.equal(shellAtBound.length, DAPP_URI_MAX_LENGTH + 1, 'the shell adds one character');
  assert.equal(
    extractDappUriFromArgv([shellAtBound]) === canonicalPrefix + payloadAtBound,
    true,
    'accepted at the bound and rewritten to the canonical link',
  );
  assert.equal(extractDappUriFromArgv([`${shellAtBound}A`]), null, 'one more character is refused');
});

test('the rate limit counts a Windows shell link like any other', () => {
  const { ingress, delivered, tick } = makeIngress();
  assert.equal(ingress.offer(SHELL_URI), 'delivered');
  assert.equal(ingress.offer(URI), 'rejected', 'canonical link inside the window');
  assert.equal(ingress.offer(SHELL_WAKE_URI), 'rejected', 'shell link inside the window');
  tick(DAPP_URI_RATE_LIMIT_MS - 1);
  assert.equal(ingress.offer(SHELL_URI), 'rejected', 'still inside the window');
  tick(1);
  assert.equal(ingress.offer(SHELL_WAKE_URI), 'delivered');
  assert.equal(ingress.offer(SHELL_URI), 'rejected', 'a fresh window starts');
  assert.deepEqual(delivered, [SHELL_CANONICAL, WAKE_URI]);
});

test('dappUriRefusalRule reports a refusal exactly when the ingress refuses', () => {
  const accepted = [URI, WAKE_URI, SHELL_URI, SHELL_WAKE_URI];
  for (const candidate of [...accepted, ...REFUSED]) {
    const label = JSON.stringify(candidate.slice(0, 40));
    assert.equal(
      dappUriRefusalRule(candidate) === null,
      extractDappUriFromArgv([candidate]) !== null,
      `rule and ingress agree on ${label}`,
    );
  }
  assert.equal(dappUriRefusalRule('qrlconnect:////?q=TESTPAYLOAD'), 'prefix');
  assert.equal(dappUriRefusalRule('QRLCONNECT:///?q=TESTPAYLOAD'), 'prefix');
  assert.equal(dappUriRefusalRule('qrlconnect:///?q=' + 'A'.repeat(DAPP_URI_MAX_LENGTH)), 'length');
  assert.equal(dappUriRefusalRule('qrlconnect:///?q=TESTPAYLOAD#fragment'), 'character');
  assert.equal(dappUriRefusalRule('qrlconnect:///?q=TEST\nPAYLOAD'), 'character');
  assert.equal(dappUriRefusalRule('qrlconnect:///?q=TESTPAYLOADé'), 'character');
  assert.equal(dappUriRefusalRule('qrlconnect:///?q='), 'query');
  assert.equal(dappUriRefusalRule('qrlconnect://?Q=TESTPAYLOAD'), 'query');
});

test('describeDappUriShape gives the length, the slashes after the colon and the rule', () => {
  assert.equal(describeDappUriShape(SHELL_URI), `len=${SHELL_URI.length} slashes=3 shape=ok`);
  assert.equal(describeDappUriShape(URI), `len=${URI.length} slashes=2 shape=ok`);
  assert.equal(
    describeDappUriShape('qrlconnect:////?q=TESTPAYLOAD'),
    'len=29 slashes=4 refused=prefix',
  );
  assert.equal(
    describeDappUriShape('qrlconnect:?q=TESTPAYLOAD'),
    'len=25 slashes=0 refused=prefix',
  );
  assert.equal(describeDappUriShape('qrlconnect:///?q='), 'len=17 slashes=3 refused=query');
  assert.equal(
    describeDappUriShape('qrlconnect:///?q=A/B//C'),
    'len=23 slashes=3 shape=ok',
    'slashes inside the payload are not counted',
  );
});

test('describeRefusedDappUriArg names a refused qrlconnect argument by shape only', () => {
  assert.equal(describeRefusedDappUriArg(WINDOWS_ARGV_HEAD), null, 'no qrlconnect argument');
  assert.equal(describeRefusedDappUriArg([...WINDOWS_ARGV_HEAD, SHELL_URI]), null, 'accepted');
  assert.equal(
    describeRefusedDappUriArg([...WINDOWS_ARGV_HEAD, 'qrlconnect:////?q=TESTPAYLOAD']),
    'len=29 slashes=4 refused=prefix',
  );
});

test('the shape description of a refused argument holds no character of the payload', () => {
  // Upper case and symbols only: disjoint from the description alphabet
  // (lower case, digits, "=" and the space).
  const payload = 'TESTPAYLOAD%*+!~_.()';
  const refused = [
    `qrlconnect:////?q=${payload}`,
    `qrlconnect:/?q=${payload}`,
    `qrlconnect://HOST/?q=${payload}`,
    `qrlconnect:///?q=${payload.repeat(Math.ceil(DAPP_URI_MAX_LENGTH / payload.length))}`,
    `qrlconnect:///?q=${payload}#FRAGMENT`,
    `qrlconnect:///?q=${payload}É`,
    `qrlconnect://?Q=${payload}`,
    `qrlconnect:///?X=${payload}`,
  ];
  const payloadChars = new Set(`${payload}#FRAGMENTHOSQXÉ`);
  for (const arg of refused) {
    const shape = describeRefusedDappUriArg([...WINDOWS_ARGV_HEAD, arg]);
    assert.ok(shape !== null, 'the argument is refused');
    assert.match(shape, /^len=\d+ slashes=\d+ refused=(prefix|length|character|query)$/);
    for (const ch of shape) {
      assert.equal(payloadChars.has(ch), false, 'no payload character in the description');
    }
  }
});
