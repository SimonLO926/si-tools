import test from 'node:test';
import assert from 'node:assert/strict';
import { pruneSDP, encodeSignal, decodeSignal, extractSignalToken } from './p2p-codec.mjs';

const SAMPLE_OFFER_SDP = [
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=extmap-allow-mixed',
  'a=msid-semantic: WMS',
  'm=application 52123 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 192.168.1.24',
  'a=ice-ufrag:abcd',
  'a=ice-pwd:012345678901234567890123',
  'a=ice-options:trickle',
  'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:262144',
  'a=candidate:1 1 tcp 1518280447 192.168.1.24 9 typ host tcptype active generation 0',
  'a=candidate:2 1 udp 2122262783 fe80::1 52124 typ host generation 0',
  'a=candidate:3 1 udp 2122194687 abcdef12-3456-7890-abcd-ef1234567890.local 52125 typ host generation 0',
  'a=candidate:4 1 udp 1686052607 203.0.113.5 52126 typ srflx raddr 192.168.1.24 rport 52125 generation 0',
  'a=candidate:5 1 udp 2122129151 192.168.1.24 52127 typ host generation 0',
  'a=candidate:6 1 udp 2122063615 10.0.0.8 52128 typ host generation 0',
  'a=candidate:7 1 udp 1685987071 203.0.113.6 52129 typ srflx raddr 10.0.0.8 rport 52128 generation 0',
  'a=candidate:8 1 udp 2121998079 fd00::2 52130 typ host generation 0',
  'a=end-of-candidates',
].join('\r\n');

test('pruneSDP prefers UDP, prioritizes IPv4 host > mDNS > srflx > IPv6, and caps at 6', () => {
  const pruned = pruneSDP(SAMPLE_OFFER_SDP);
  const candLines = pruned.split('\r\n').filter((l) => l.startsWith('a=candidate:'));
  assert.equal(candLines.length, 6);
  assert.ok(!candLines.some((l) => l.includes(' tcp ')), 'TCP should be excluded when UDP exists');
  assert.ok(candLines[0].includes('192.168.1.24'), 'IPv4 LAN host #1 first');
  assert.ok(candLines[1].includes('10.0.0.8'), 'IPv4 LAN host #2 second');
  assert.ok(candLines[2].includes('.local'), 'mDNS host after IPv4 host');
  assert.ok(candLines[3].includes('typ srflx'), 'srflx after mDNS');
  assert.ok(candLines[4].includes('typ srflx'));
  assert.ok(candLines[5].includes('fe80::1'), 'IPv6 host last');
  assert.ok(pruned.includes('a=fingerprint:sha-256'), 'non-candidate lines preserved');
  assert.ok(!pruned.includes('a=end-of-candidates'));
});

test('pruneSDP falls back to TCP when no UDP candidates exist', () => {
  const tcpOnly = SAMPLE_OFFER_SDP.split('\r\n')
    .filter((l) => !l.startsWith('a=candidate:') || l.includes(' tcp '))
    .join('\r\n');
  const pruned = pruneSDP(tcpOnly);
  const candLines = pruned.split('\r\n').filter((l) => l.startsWith('a=candidate:'));
  assert.equal(candLines.length, 1);
  assert.ok(candLines[0].includes(' tcp '));
});

test('encodeSignal / decodeSignal round-trip with z1 compression and compact size', async () => {
  const token = await encodeSignal('offer', SAMPLE_OFFER_SDP);
  assert.ok(token.startsWith('z1.'), `expected z1 prefix, got ${token.slice(0, 10)}`);
  assert.ok(token.length < 750, `token too long: ${token.length}`);

  const decoded = await decodeSignal(token);
  assert.equal(decoded.type, 'offer');
  assert.ok(decoded.sdp.includes('v=0\r\n'));
  assert.ok(decoded.sdp.includes('m=application'));
  assert.ok(decoded.sdp.includes('192.168.1.24'));
});

test('encodeSignal / decodeSignal supports p1 uncompressed fallback', async () => {
  const token = await encodeSignal('answer', SAMPLE_OFFER_SDP, { disableCompression: true });
  assert.ok(token.startsWith('p1.'));
  const decoded = await decodeSignal(token);
  assert.equal(decoded.type, 'answer');
  assert.ok(decoded.sdp.includes('a=ice-ufrag:abcd'));
});

test('extractSignalToken parses URLs, prefixed codes, bare tokens, and rejects invalid inputs', () => {
  const sample = 'z1.abcDEF_123-456';
  assert.equal(extractSignalToken(`https://simonlo926.github.io/si-tools/tools/qingchuan/#o=${sample}`, 'o'), sample);
  assert.equal(extractSignalToken(`https://simonlo926.github.io/si-tools/tools/qingchuan/#o=${sample}`, 'a'), null);
  assert.equal(extractSignalToken(`a:${sample}`, 'a'), sample);
  assert.equal(extractSignalToken(`a: ${sample}`, 'a'), sample);
  assert.equal(extractSignalToken(`a:${sample}`, 'o'), null);
  assert.equal(extractSignalToken(`  ${sample}  `, 'o'), sample);
  assert.equal(extractSignalToken('not-a-valid-token', 'o'), null);
  assert.equal(extractSignalToken('', 'o'), null);
});
