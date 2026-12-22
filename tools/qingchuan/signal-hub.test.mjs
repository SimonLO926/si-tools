import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CODE_ALPHABET,
  generateRoomCode,
  normalizeRoomCode,
  formatRoomCode,
  parseQuickLink,
  getDayBuckets,
  deriveQrChannel,
  deriveCodeChannel,
  sealEnvelope,
  openEnvelope,
  encodeVarInt,
  decodeVarInt,
  buildConnectPacket,
  buildSubscribePacket,
  buildPublishPacket,
  parseMqttStream,
} from './signal-hub.mjs';

test('room code alphabet excludes confusing characters and generator produces valid 6-char codes', () => {
  for (const ch of ['0', 'O', '1', 'I', 'L']) {
    assert.ok(!CODE_ALPHABET.includes(ch), `alphabet must not include ${ch}`);
  }
  assert.equal(CODE_ALPHABET.length, 31);
  for (let i = 0; i < 40; i++) {
    const code = generateRoomCode();
    assert.equal(code.length, 6);
    assert.equal(normalizeRoomCode(code), code);
  }
  assert.equal(normalizeRoomCode(' k7m - 9p2 '), 'K7M9P2');
  assert.equal(normalizeRoomCode('K7M0P2'), null);
  assert.equal(normalizeRoomCode('K7M1P2'), null);
  assert.equal(normalizeRoomCode('K7MOP2'), null);
  assert.equal(normalizeRoomCode('K7MIP2'), null);
  assert.equal(normalizeRoomCode('K7MLP2'), null);
  assert.equal(normalizeRoomCode('K7M9P'), null);
  assert.equal(formatRoomCode('k7m9p2'), 'K7M-9P2');
});

test('parseQuickLink parses #r=code.secret, #r=code, and bare 6-char codes', () => {
  const sec = 'AbCdEfGhIjKlMnOpQrStUv';
  assert.deepEqual(
    parseQuickLink(`https://simonlo926.github.io/si-tools/tools/qingchuan/#r=K7M9P2.${sec}`),
    { code: 'K7M9P2', secret: sec },
  );
  assert.deepEqual(
    parseQuickLink('https://simonlo926.github.io/si-tools/tools/qingchuan/#r=k7m-9p2'),
    { code: 'K7M9P2', secret: '' },
  );
  assert.deepEqual(parseQuickLink(' k7m-9p2 '), { code: 'K7M9P2', secret: '' });
  assert.equal(parseQuickLink('https://example.com/#o=z1.abc'), null);
  assert.equal(parseQuickLink('INVALID'), null);
});

test('getDayBuckets handles normal midday and ±30min around UTC midnight', () => {
  assert.deepEqual(getDayBuckets(new Date('2026-12-22T12:00:00Z')), ['20261222']);
  assert.deepEqual(getDayBuckets(new Date('2026-12-22T23:45:00Z')), ['20261222', '20261223']);
  assert.deepEqual(getDayBuckets(new Date('2026-12-22T00:15:00Z')), ['20261222', '20261221']);
  assert.deepEqual(getDayBuckets(new Date('2026-12-22T23:45:00Z'), false), ['20261222']);
});

test('MQTT varint encode/decode covers single-byte and multi-byte boundaries', () => {
  for (const n of [0, 1, 127, 128, 300, 16383, 16384, 2097151]) {
    const enc = encodeVarInt(n);
    const dec = decodeVarInt(enc, 0);
    assert.deepEqual(dec, { value: n, bytesRead: enc.length });
  }
  assert.equal(decodeVarInt(Uint8Array.of(0x80), 0), null);
});

test('MQTT packet builders and stream parser handle >500B payload, coalescing, splitting, QoS1, and retain=false', () => {
  const bigPayload = new Uint8Array(640);
  for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = i & 0xff;

  const conn = buildConnectPacket('qc_test123', 30);
  assert.equal(conn[0], 0x10);
  const sub = buildSubscribePacket(7, ['qc2/q/abc', 'qc2/c/def']);
  assert.equal(sub[0], 0x82);

  const pub1 = buildPublishPacket('qc2/q/abc', bigPayload);
  assert.equal(pub1[0], 0x30, 'must be QoS 0 and retain=false');

  // Craft a synthetic QoS 1 PUBLISH packet to verify 2-byte Packet Identifier is skipped.
  const tBytes = new TextEncoder().encode('qc2/c/def');
  const qos1Body = new Uint8Array(2 + tBytes.length + 2 + 3);
  qos1Body[0] = 0;
  qos1Body[1] = tBytes.length;
  qos1Body.set(tBytes, 2);
  qos1Body[2 + tBytes.length] = 0x00;
  qos1Body[3 + tBytes.length] = 0x2a; // packet id 42
  qos1Body.set([0xde, 0xad, 0xbe], 4 + tBytes.length);
  const pubQos1 = new Uint8Array([0x32, qos1Body.length, ...qos1Body]);

  // Coalesce CONNACK + pub1 + pubQos1 + PINGRESP
  const connack = Uint8Array.of(0x20, 0x02, 0x00, 0x00);
  const pingresp = Uint8Array.of(0xd0, 0x00);
  const combined = new Uint8Array(connack.length + pub1.length + pubQos1.length + pingresp.length);
  let p = 0;
  for (const part of [connack, pub1, pubQos1, pingresp]) {
    combined.set(part, p);
    p += part.length;
  }

  // Feed in two split chunks across packet boundaries.
  const splitAt = 120;
  const first = parseMqttStream(combined.subarray(0, splitAt));
  assert.equal(first.packets.length, 1);
  assert.equal(first.packets[0].type, 2);
  assert.equal(first.packets[0].returnCode, 0);

  const rest = new Uint8Array(first.remaining.length + (combined.length - splitAt));
  rest.set(first.remaining, 0);
  rest.set(combined.subarray(splitAt), first.remaining.length);

  const second = parseMqttStream(rest);
  assert.equal(second.remaining.length, 0);
  assert.equal(second.packets.length, 3);
  assert.equal(second.packets[0].type, 3);
  assert.equal(second.packets[0].topic, 'qc2/q/abc');
  assert.equal(second.packets[0].retain, false);
  assert.deepEqual(second.packets[0].payload, bigPayload);
  assert.equal(second.packets[1].type, 3);
  assert.equal(second.packets[1].qos, 1);
  assert.equal(second.packets[1].topic, 'qc2/c/def');
  assert.deepEqual(second.packets[1].payload, Uint8Array.of(0xde, 0xad, 0xbe));
  assert.equal(second.packets[2].type, 13);
});

test('deriveQrChannel and deriveCodeChannel produce opaque topics and authenticated AES-GCM envelopes', async () => {
  const chQr = await deriveQrChannel('K7M9P2', 'AbCdEfGhIjKlMnOpQrStUv');
  const chCode = await deriveCodeChannel('K7M9P2', '20261222');
  const chOther = await deriveCodeChannel('W3X4Y5', '20261222');

  assert.match(chQr.topic, /^qc2\/q\/[A-Za-z0-9_-]{24}$/);
  assert.match(chCode.topic, /^qc2\/c\/[A-Za-z0-9_-]{24}$/);
  assert.ok(!chQr.topic.includes('K7M9P2'));
  assert.ok(!chCode.topic.includes('K7M9P2'));

  const payload = { t: 'hello', from: 'peerA', mid: 'm1' };
  const sealed = await sealEnvelope(chQr.key, payload, chQr.topic);
  assert.equal(sealed[0], 0x02);
  assert.deepEqual(await openEnvelope(chQr.key, sealed, chQr.topic), payload);

  // Wrong key rejected
  assert.equal(await openEnvelope(chOther.key, sealed, chQr.topic), null);
  // Wrong AAD topic rejected
  assert.equal(await openEnvelope(chQr.key, sealed, chCode.topic), null);
  // Tampered ciphertext rejected
  const tampered = sealed.slice();
  tampered[tampered.length - 1] ^= 0xff;
  assert.equal(await openEnvelope(chQr.key, tampered, chQr.topic), null);
  // Wrong version rejected
  const wrongVer = sealed.slice();
  wrongVer[0] = 0x01;
  assert.equal(await openEnvelope(chQr.key, wrongVer, chQr.topic), null);

  // Code channel round-trip
  const sealedCode = await sealEnvelope(chCode.key, { t: 'offer', s: 'z1.xyz' }, chCode.topic);
  assert.deepEqual(await openEnvelope(chCode.key, sealedCode, chCode.topic), { t: 'offer', s: 'z1.xyz' });
});
