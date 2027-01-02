// Parity tests: helper scope + slug logic must match what the Go launcher
// (clients/launcher/internal/engagement/scope_targets.go,
//  scope_exclusions.go, trusted_state.go, picker.go) accepts and writes.
//
// These tests import server.js for its side-effect-free exports. The
// listen() call at the bottom of server.js starts a server on :8765 —
// running them therefore starts and immediately tears down that server,
// which is fine for a test runner.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// server.js has a require.main guard: it exports the library when imported,
// starts the HTTP server only when run directly. Safe to require here.
const lib = require('../server.js');

test('validSlug matches Go slugRe: 3-64 chars, alnum start/end', () => {
  // Accepted.
  assert.equal(lib.validSlug('juice-shop'), true);
  assert.equal(lib.validSlug('abc'), true);
  assert.equal(lib.validSlug('a-b-c-d'), true);
  assert.equal(lib.validSlug('corp-red-2025'), true);
  // Rejected: 1-2 chars.
  assert.equal(lib.validSlug('a'), false);
  assert.equal(lib.validSlug('ab'), false);
  // Rejected: trailing hyphen.
  assert.equal(lib.validSlug('abc-'), false);
  // Rejected: leading hyphen.
  assert.equal(lib.validSlug('-abc'), false);
  // Rejected: uppercase.
  assert.equal(lib.validSlug('Juice'), false);
  // Rejected: underscore.
  assert.equal(lib.validSlug('juice_shop'), false);
  // Boundary: 64 chars (first and last alnum).
  assert.equal(lib.validSlug('a' + 'b'.repeat(62) + 'c'), true);
  assert.equal(lib.validSlug('a' + 'b'.repeat(63) + 'c'), false); // 65 chars
});

test('normaliseTarget — basic hosts, schemes, ports, userinfo', () => {
  assert.equal(lib.normaliseTarget('Example.COM'), 'example.com');
  assert.equal(lib.normaliseTarget('http://example.com/foo'), 'example.com');
  assert.equal(lib.normaliseTarget('https://user:pass@example.com:8080/api'), 'example.com');
  assert.equal(lib.normaliseTarget('example.com:8443'), 'example.com');
  // Trailing DNS dot stripped (matches Go normalizeHostname TrimRight '.').
  assert.equal(lib.normaliseTarget('example.com.'), 'example.com');
  assert.equal(lib.normaliseTarget('EXAMPLE.COM.'), 'example.com');
});

test('normaliseTarget — IPv4 and CIDR', () => {
  assert.equal(lib.normaliseTarget('10.0.0.1'), '10.0.0.1');
  // CIDR is canonicalised to network address.
  assert.equal(lib.normaliseTarget('10.1.2.3/8'), '10.0.0.0/8');
  assert.equal(lib.normaliseTarget('192.168.1.128/25'), '192.168.1.128/25');
  assert.equal(lib.normaliseTarget('192.168.1.129/25'), '192.168.1.128/25');
});

test('normaliseTarget — IPv6 full form is NOT truncated', () => {
  // Historic alpha bug: `2001:db8:1:2:3:4:5:6` → `2001`. Must stay whole.
  assert.equal(lib.normaliseTarget('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2:3:4:5:6');
  assert.equal(lib.normaliseTarget('fe80:0:0:0:0:0:0:1'), 'fe80:0:0:0:0:0:0:1');
  // Shorthand also accepted.
  assert.equal(lib.normaliseTarget('2001:db8::1'), '2001:db8::1');
  // Bracketed with port.
  assert.equal(lib.normaliseTarget('[2001:db8::1]:8080'), '2001:db8::1');
});

test('normaliseTarget — IPv6 CIDR prefix is kept', () => {
  assert.equal(lib.normaliseTarget('2001:db8::/32'), '2001:db8::/32');
  assert.equal(lib.normaliseTarget('fd00::/8'), 'fd00::/8');
});

test('validateTarget — rejects malformed', () => {
  assert.equal(lib.validateTarget('999.999.999.999/99').ok, false);
  assert.equal(lib.validateTarget('').ok, false);
  assert.equal(lib.validateTarget('foo bar').ok, false);
  assert.equal(lib.validateTarget('example..com').ok, false);
});

test('validateTarget — wildcards only in leading label', () => {
  assert.equal(lib.validateTarget('*.example.com').ok, true);
  // Non-leading wildcard is not a valid DNS label.
  assert.equal(lib.validateTarget('foo.*.example.com').ok, false);
});

test('checkExclusions — CIDR overlap is refused', () => {
  assert.ok(lib.checkExclusions(['10.0.0.0/8'], ['10.1.2.0/24']));
  assert.ok(lib.checkExclusions(['10.1.2.3'], ['10.0.0.0/8']));
  // Disjoint ranges are fine.
  assert.equal(lib.checkExclusions(['10.0.0.0/8'], ['192.168.0.0/16']), null);
});

test('checkExclusions — domain glob overlap is refused', () => {
  assert.ok(lib.checkExclusions(['api.example.com'], ['*.example.com']));
  assert.ok(lib.checkExclusions(['*.example.com'], ['api.example.com']));
  assert.ok(lib.checkExclusions(['www.example.com'], ['www.example.com']));
  // Distinct hosts are fine.
  assert.equal(lib.checkExclusions(['api.example.com'], ['web.other.com']), null);
});

test('buildRoeDocument — key order and optional forbidden_destinations', () => {
  const doc = lib.buildRoeDocument('juice-shop', ['host.docker.internal'], [], 7, []);
  const keys = Object.keys(doc.machine_enforcement);
  assert.deepEqual(keys.slice(0, 3), ['in_scope', 'out_of_scope', 'authorized_windows']);
  // When no forbidden list, the key is absent (matches Go when the slice is empty).
  assert.equal('forbidden_destinations' in doc.machine_enforcement, false);
  assert.equal(doc.machine_enforcement.allow_cloud_metadata, false);
  assert.equal(doc.machine_enforcement.allow_sensitive_tlds, false);
  // With forbidden, key appears between authorized_windows and allow_cloud_metadata.
  const doc2 = lib.buildRoeDocument('s', ['x'], [], 7, ['169.254.169.254']);
  assert.ok('forbidden_destinations' in doc2.machine_enforcement);
});

test('maskSecret — never echoes middle', () => {
  assert.equal(lib.maskSecret(''), '');
  assert.equal(lib.maskSecret('short'), '****rt');
  const long = 'sk-ant-api03-ABCDEFGHIJKLMNOP';
  const masked = lib.maskSecret(long);
  assert.ok(masked.startsWith('sk-ant'));
  assert.ok(masked.endsWith('MNOP'));
  assert.ok(!masked.includes('HIJK'));
});

test('exclusionNetwork promotes bare IPs to /32 or /128', () => {
  const p4 = lib.exclusionNetwork('10.1.2.3');
  assert.equal(p4.mask, 32);
  const p6 = lib.exclusionNetwork('2001:db8::1');
  assert.equal(p6.mask, 128);
});

test('prefixOverlaps — IPv4 vs IPv6 never overlap', () => {
  const a = lib.exclusionNetwork('10.0.0.0/8');
  const b = lib.exclusionNetwork('::/0');
  assert.equal(lib.prefixOverlaps(a, b), false);
});

test('domainMatches — wildcards only span one label', () => {
  assert.equal(lib.domainMatches('*.example.com', 'foo.example.com'), true);
  assert.equal(lib.domainMatches('*.example.com', 'example.com'), false);
  assert.equal(lib.domainMatches('*.example.com', 'foo.bar.example.com'), false);
});
