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
  findDappUriArg,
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

test('the first valid link in argv wins, in either form', () => {
  const shellFirst = 'qrlconnect:///?q=FIRSTPAYLOAD';
  const canonicalSecond = 'qrlconnect://?q=SECONDPAYLOAD';
  assert.equal(
    extractDappUriFromArgv([...WINDOWS_ARGV_HEAD, shellFirst, canonicalSecond]),
    'qrlconnect://?q=FIRSTPAYLOAD',
  );
  assert.equal(findDappUriArg([...WINDOWS_ARGV_HEAD, shellFirst, canonicalSecond]), shellFirst);

  const canonicalFirst = 'qrlconnect://?q=FIRSTPAYLOAD';
  const shellSecond = 'qrlconnect:///?q=SECONDPAYLOAD';
  assert.equal(
    extractDappUriFromArgv([...WINDOWS_ARGV_HEAD, canonicalFirst, shellSecond]),
    canonicalFirst,
  );
  assert.equal(findDappUriArg([...WINDOWS_ARGV_HEAD, canonicalFirst, shellSecond]), canonicalFirst);

  // A refused lookalike in front is skipped.
  const argv = [...WINDOWS_ARGV_HEAD, 'qrlconnect:////?q=FIRSTPAYLOAD', shellSecond];
  assert.equal(extractDappUriFromArgv(argv), 'qrlconnect://?q=SECONDPAYLOAD');
  assert.equal(findDappUriArg(argv), shellSecond);
  assert.equal(findDappUriArg(WINDOWS_ARGV_HEAD), null);
});

/**
 * Generated candidates for the agreement check: scheme spellings, slash runs,
 * authorities and paths, query openers, keys, values, lengths around the cap
 * and bad characters at the edges of the prefix.
 */
function generatedCandidates(): string[] {
  const schemes = ['qrlconnect:', 'QRLCONNECT:', 'Qrlconnect:', 'qrlconnet:', ' qrlconnect:', ''];
  const slashRuns = ['', '/', '//', '///', '////', '\\\\\\', '%2F%2F%2F'];
  const tails = ['', 'host', 'host/', '/path', 'h:80/'];
  const openers = ['?', '??', '?&', ''];
  const keys = ['q=', 'wake=', 'Q=', 'x=', 'q', ''];
  const values = [
    '',
    'TESTPAYLOAD',
    'TESTPAYLOAD%2B1+2*3',
    'A/B//C',
    'TEST PAYLOAD',
    'TEST\u0000',
    'TESTé',
    'TEST#F',
    'qrlconnect:///?q=INNER',
  ];
  const out: string[] = [];
  for (const scheme of schemes)
    for (const slashes of slashRuns)
      for (const tail of tails)
        for (const opener of openers)
          for (const key of keys)
            for (const value of values) out.push(scheme + slashes + tail + opener + key + value);

  const bases = [
    'qrlconnect://?q=',
    'qrlconnect:///?q=',
    'qrlconnect:///?wake=',
    'qrlconnect:////?q=',
  ];
  for (const base of bases) {
    for (let total = DAPP_URI_MAX_LENGTH - 2; total <= DAPP_URI_MAX_LENGTH + 2; total++) {
      out.push(base + 'A'.repeat(total - base.length));
    }
  }

  const badChars = [0x00, 0x09, 0x0a, 0x0d, 0x20, 0x23, 0x7f, 0x80, 0xe9, 0x2028, 0xd800, 0xfeff];
  for (const link of [URI, SHELL_URI, WAKE_URI, SHELL_WAKE_URI]) {
    for (const at of [0, 1, 11, 13, 14, 15, 16, 17, link.length]) {
      for (const code of badChars) {
        out.push(link.slice(0, at) + String.fromCharCode(code) + link.slice(at));
      }
    }
  }
  return out;
}

test('dappUriRefusalRule is null exactly when the ingress accepts, over generated inputs', () => {
  const candidates = generatedCandidates();
  assert.ok(candidates.length > 500, `${candidates.length} candidates`);
  let accepted = 0;
  const rules = new Set<string>();
  for (const candidate of candidates) {
    const rule = dappUriRefusalRule(candidate);
    const ingressAccepts = extractDappUriFromArgv([candidate]) !== null;
    if ((rule === null) !== ingressAccepts) {
      assert.fail(`rule and ingress disagree on ${JSON.stringify(candidate.slice(0, 60))}`);
    }
    if (findDappUriArg([candidate]) !== (ingressAccepts ? candidate : null)) {
      assert.fail(
        `findDappUriArg and the ingress disagree on ${JSON.stringify(candidate.slice(0, 60))}`,
      );
    }
    if (rule === null) accepted++;
    else rules.add(rule);
  }
  assert.ok(accepted > 0, 'the generated set holds accepted links');
  assert.deepEqual([...rules].sort(), ['character', 'length', 'prefix', 'query']);
});

test('dappUriRefusalRule names the rule that refuses', () => {
  assert.equal(dappUriRefusalRule('qrlconnect:////?q=TESTPAYLOAD'), 'prefix');
  assert.equal(dappUriRefusalRule('QRLCONNECT:///?q=TESTPAYLOAD'), 'prefix');
  assert.equal(dappUriRefusalRule('qrlconnect:///?q=' + 'A'.repeat(DAPP_URI_MAX_LENGTH)), 'length');
  assert.equal(dappUriRefusalRule('qrlconnect:///?q=TESTPAYLOAD#fragment'), 'character');
  assert.equal(dappUriRefusalRule('qrlconnect:///?q=TEST\nPAYLOAD'), 'character');
  assert.equal(dappUriRefusalRule('qrlconnect:///?q=TESTPAYLOADé'), 'character');
  assert.equal(dappUriRefusalRule('qrlconnect:///?q='), 'query');
  assert.equal(dappUriRefusalRule('qrlconnect://?Q=TESTPAYLOAD'), 'query');
  assert.equal(dappUriRefusalRule(SHELL_URI), null);
});

/** Digits and fixed words only: the description grammar. */
const SHAPE_GRAMMAR =
  /^len=\d+( canonical-len=\d+)? slashes=\d+ rewritten=(yes|no) (shape=ok|refused=(prefix|length|character|query))$/;

test('describeDappUriShape gives the lengths, the slashes after the colon, the rewrite and the rule', () => {
  assert.equal(
    describeDappUriShape(SHELL_URI),
    `len=${SHELL_URI.length} canonical-len=${SHELL_CANONICAL.length} slashes=3 rewritten=yes shape=ok`,
  );
  assert.equal(describeDappUriShape(URI), `len=${URI.length} slashes=2 rewritten=no shape=ok`);
  assert.equal(
    describeDappUriShape('qrlconnect:////?q=TESTPAYLOAD'),
    'len=29 slashes=4 rewritten=no refused=prefix',
  );
  assert.equal(
    describeDappUriShape('qrlconnect:?q=TESTPAYLOAD'),
    'len=25 slashes=0 rewritten=no refused=prefix',
  );
  assert.equal(
    describeDappUriShape('qrlconnect:///?q='),
    'len=17 canonical-len=16 slashes=3 rewritten=yes refused=query',
  );
  assert.equal(
    describeDappUriShape('qrlconnect:///?q=A/B//C'),
    'len=23 canonical-len=22 slashes=3 rewritten=yes shape=ok',
    'slashes inside the payload are not counted',
  );
  // The cap applies to the canonical form: the raw shell link may be one longer.
  const shellAtBound = 'qrlconnect:///?q=' + 'A'.repeat(DAPP_URI_MAX_LENGTH - 16);
  assert.equal(
    describeDappUriShape(shellAtBound),
    `len=${DAPP_URI_MAX_LENGTH + 1} canonical-len=${DAPP_URI_MAX_LENGTH} slashes=3 rewritten=yes shape=ok`,
  );
  assert.equal(
    describeDappUriShape(`${shellAtBound}A`),
    `len=${DAPP_URI_MAX_LENGTH + 2} canonical-len=${DAPP_URI_MAX_LENGTH + 1} slashes=3 rewritten=yes refused=length`,
  );
  const notString: unknown = 42;
  assert.equal(
    Reflect.apply(describeDappUriShape, undefined, [notString]),
    'len=0 slashes=0 rewritten=no refused=prefix',
  );
});

test('describeRefusedDappUriArg names a refused qrlconnect argument in any letter case', () => {
  assert.equal(describeRefusedDappUriArg(WINDOWS_ARGV_HEAD), null, 'no qrlconnect argument');
  assert.equal(describeRefusedDappUriArg([...WINDOWS_ARGV_HEAD, SHELL_URI]), null, 'accepted');
  assert.equal(
    describeRefusedDappUriArg([...WINDOWS_ARGV_HEAD, 'qrlconnect:////?q=TESTPAYLOAD']),
    'len=29 slashes=4 rewritten=no refused=prefix',
  );
  assert.equal(
    describeRefusedDappUriArg([...WINDOWS_ARGV_HEAD, 'QRLCONNECT:///?q=TESTPAYLOAD']),
    'len=28 slashes=3 rewritten=no refused=prefix',
  );
  assert.equal(
    describeRefusedDappUriArg([...WINDOWS_ARGV_HEAD, 'QrlConnect://?q=TESTPAYLOAD']),
    'len=27 slashes=2 rewritten=no refused=prefix',
  );
});

test('the log helpers skip arguments that are not strings', () => {
  const junk: unknown[] = [42, null, undefined, {}, Symbol('x'), ['qrlconnect://?q=TESTPAYLOAD']];
  const mixed: unknown[] = [...junk, 'qrlconnect:////?q=TESTPAYLOAD'];
  assert.equal(Reflect.apply(describeRefusedDappUriArg, undefined, [junk]), null);
  assert.equal(
    Reflect.apply(describeRefusedDappUriArg, undefined, [mixed]),
    'len=29 slashes=4 rewritten=no refused=prefix',
  );
  assert.equal(Reflect.apply(findDappUriArg, undefined, [junk]), null);
  assert.equal(Reflect.apply(extractDappUriFromArgv, undefined, [junk]), null);
});

test('the shape description depends on the shape alone', () => {
  // Same length, slash run, rewrite and rule; different payload of the same length.
  const other = (s: string) => s.replace(/TESTPAYLOAD/g, 'ZQXJVKWMBNY');
  const templates = [
    'qrlconnect:////?q=TESTPAYLOAD',
    'qrlconnect:/?q=TESTPAYLOAD',
    'QRLCONNECT:///?q=TESTPAYLOAD',
    'qrlconnect://host/?q=TESTPAYLOAD',
    `qrlconnect:///?q=${'TESTPAYLOAD'.repeat(400)}`,
    'qrlconnect:///?q=TESTPAYLOAD#TESTPAYLOAD',
    'qrlconnect:///?q=TESTPAYLOADé',
    'qrlconnect://?Q=TESTPAYLOAD',
    'qrlconnect:///?X=TESTPAYLOAD',
    'qrlconnect:///?q=TESTPAYLOAD',
    'qrlconnect://?wake=TESTPAYLOAD',
  ];
  for (const a of templates) {
    const b = other(a);
    assert.notEqual(a, b);
    assert.equal(a.length, b.length);
    const shape = describeDappUriShape(a);
    assert.equal(describeDappUriShape(b), shape, `equal descriptions for ${shape}`);
    assert.match(shape, SHAPE_GRAMMAR);
    if (dappUriRefusalRule(a) !== null) {
      assert.equal(describeRefusedDappUriArg([...WINDOWS_ARGV_HEAD, a]), shape);
      assert.equal(describeRefusedDappUriArg([...WINDOWS_ARGV_HEAD, b]), shape);
    }
  }
  for (const candidate of REFUSED) {
    assert.match(describeDappUriShape(candidate), SHAPE_GRAMMAR);
  }
});
