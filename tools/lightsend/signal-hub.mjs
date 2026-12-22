export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const ROOM_CODE_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/;
const ENVELOPE_VERSION = 0x02;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const PBKDF2_ITERATIONS = 60000;
const MID_DEDUPE_CAP = 500;
const ENC = new TextEncoder();
const DEC = new TextDecoder();

export const DEFAULT_MQTT_BROKERS = [
  'wss://broker-cn.emqx.io:8084/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const a of arrays) {
    out.set(a, pos);
    pos += a.length;
  }
  return out;
}

/**
 * Generates an unambiguous 6-character alphanumeric room code using rejection sampling.
 */
export function generateRoomCode() {
  const len = CODE_ALPHABET.length; // 31
  const limit = Math.floor(256 / len) * len; // 248
  const chars = [];
  const buf = new Uint8Array(16);
  while (chars.length < 6) {
    globalThis.crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && chars.length < 6; i++) {
      const b = buf[i];
      if (b < limit) chars.push(CODE_ALPHABET[b % len]);
    }
  }
  return chars.join('');
}

/**
 * Normalizes and validates a user-entered 6-character room code. Returns uppercase 6 chars or null.
 */
export function normalizeRoomCode(raw) {
  const cleaned = String(raw || '')
    .toUpperCase()
    .replace(/[\s\-_]+/g, '');
  return ROOM_CODE_RE.test(cleaned) ? cleaned : null;
}

/**
 * Formats a normalized 6-char room code as `XXX-XXX`.
 */
export function formatRoomCode(code) {
  const norm = normalizeRoomCode(code);
  if (!norm) return '';
  return `${norm.slice(0, 3)}-${norm.slice(3)}`;
}

/**
 * Generates a 128-bit random URL-safe secret (22 base64url chars) for one-scan QR pairing.
 */
export function generateQrSecret() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

/**
 * Generates a compact random message or peer identifier.
 */
export function generateId(byteLen = 8) {
  const bytes = new Uint8Array(byteLen);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

/**
 * Parses a quick-connect URL hash (`#r=<code>.<secret>` or `#r=<code>`) or bare 6-char code.
 */
export function parseQuickLink(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;

  const hashMatch = s.match(/#r=([A-Za-z0-9\-_]+)(?:\.([A-Za-z0-9_-]{16,}))?/);
  if (hashMatch) {
    const code = normalizeRoomCode(hashMatch[1]);
    if (!code) return null;
    return { code, secret: hashMatch[2] || '' };
  }

  const code = normalizeRoomCode(s);
  if (!code) return null;
  return { code, secret: '' };
}

function formatUtcDay(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

/**
 * Returns the active UTC day bucket(s) for PBKDF2 salt scoping.
 * Within ±30 minutes of 00:00 UTC, includes the adjacent day to survive midnight rollovers.
 */
export function getDayBuckets(now = new Date(), includeAdjacentNearMidnight = true) {
  const today = formatUtcDay(now);
  if (!includeAdjacentNearMidnight) return [today];
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  const buckets = [today];
  if (mins < 30) {
    buckets.push(formatUtcDay(new Date(now.getTime() - 86400000)));
  } else if (mins >= 1410) {
    buckets.push(formatUtcDay(new Date(now.getTime() + 86400000)));
  }
  return buckets;
}

async function importAesKey(raw32) {
  return globalThis.crypto.subtle.importKey(
    'raw',
    raw32,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Derives an opaque MQTT topic and AES-256-GCM key for one-scan QR links carrying a 128-bit secret.
 */
export async function deriveQrChannel(code, secret) {
  const norm = normalizeRoomCode(code);
  if (!norm || !secret) throw new Error('無效的配對參數');
  const topicDigest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    ENC.encode(`qc2:qr-topic:${norm}:${secret}`),
  );
  const keyDigest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    ENC.encode(`qc2:qr-key:${norm}:${secret}`),
  );
  const topic = `qc2/q/${bytesToBase64Url(new Uint8Array(topicDigest)).slice(0, 24)}`;
  const key = await importAesKey(new Uint8Array(keyDigest));
  return { kind: 'qr', topic, key };
}

/**
 * Derives an opaque MQTT topic and AES-256-GCM key from a 6-char room code using PBKDF2-SHA256.
 */
export async function deriveCodeChannel(code, dayBucket) {
  const norm = normalizeRoomCode(code);
  if (!norm) throw new Error('無效的 6 位配對碼');
  const bucket = dayBucket || formatUtcDay(new Date());
  const baseKey = await globalThis.crypto.subtle.importKey(
    'raw',
    ENC.encode(norm),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: ENC.encode(`qc2:code:${bucket}`),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    512,
  );
  const raw = new Uint8Array(bits);
  const topic = `qc2/c/${bytesToBase64Url(raw.subarray(0, 18))}`;
  const key = await importAesKey(raw.subarray(32, 64));
  return { kind: 'code', bucket, topic, key };
}

/**
 * Derives one or two code channels covering midnight UTC transitions when needed.
 */
export async function deriveCodeChannels(code, now = new Date()) {
  const buckets = getDayBuckets(now, true);
  return Promise.all(buckets.map((b) => deriveCodeChannel(code, b)));
}

/**
 * Encrypts a JSON signaling object into `[0x02, iv(12), ciphertext+tag]` bound to `aadTopic`.
 */
export async function sealEnvelope(key, obj, aadTopic) {
  const iv = new Uint8Array(IV_BYTES);
  globalThis.crypto.getRandomValues(iv);
  const plaintext = ENC.encode(JSON.stringify(obj));
  const ct = await globalThis.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: ENC.encode(String(aadTopic || '')),
    },
    key,
    plaintext,
  );
  const out = new Uint8Array(1 + IV_BYTES + ct.byteLength);
  out[0] = ENVELOPE_VERSION;
  out.set(iv, 1);
  out.set(new Uint8Array(ct), 1 + IV_BYTES);
  return out;
}

/**
 * Decrypts and parses a sealed signaling envelope. Returns null on any integrity or format failure.
 */
export async function openEnvelope(key, bytes, aadTopic) {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.length < 1 + IV_BYTES + GCM_TAG_BYTES) return null;
  if (bytes[0] !== ENVELOPE_VERSION) return null;
  const iv = bytes.subarray(1, 1 + IV_BYTES);
  const ct = bytes.subarray(1 + IV_BYTES);
  try {
    const pt = await globalThis.crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: ENC.encode(String(aadTopic || '')),
      },
      key,
      ct,
    );
    const parsed = JSON.parse(DEC.decode(pt));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/* ================= MQTT 3.1.1 OVER WEBSOCKET CODEC ================= */

export function encodeVarInt(num) {
  if (!Number.isInteger(num) || num < 0 || num > 268435455) {
    throw new Error('無效的 MQTT 封包長度');
  }
  const out = [];
  let x = num;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    out.push(digit);
  } while (x > 0);
  return new Uint8Array(out);
}

export function decodeVarInt(bytes, offset = 0) {
  let multiplier = 1;
  let value = 0;
  let pos = offset;
  for (let i = 0; i < 4; i++) {
    if (pos >= bytes.length) return null;
    const digit = bytes[pos++];
    value += (digit & 0x7f) * multiplier;
    if ((digit & 0x80) === 0) {
      return { value, bytesRead: pos - offset };
    }
    multiplier *= 128;
  }
  throw new Error('無效的 MQTT 可變長度欄位');
}

function encodeMqttString(str) {
  const utf8 = ENC.encode(String(str));
  if (utf8.length > 65535) throw new Error('MQTT 字串過長');
  const out = new Uint8Array(2 + utf8.length);
  out[0] = (utf8.length >> 8) & 0xff;
  out[1] = utf8.length & 0xff;
  out.set(utf8, 2);
  return out;
}

export function buildConnectPacket(clientId, keepAliveSec = 30) {
  const vh = new Uint8Array([
    0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, // "MQTT"
    0x04, // Protocol Level 4 (MQTT 3.1.1)
    0x02, // Clean Session = 1
    (keepAliveSec >> 8) & 0xff,
    keepAliveSec & 0xff,
  ]);
  const pl = encodeMqttString(clientId);
  const rem = encodeVarInt(vh.length + pl.length);
  return concatBytes(Uint8Array.of(0x10), rem, vh, pl);
}

export function buildSubscribePacket(packetId, topics) {
  const vh = Uint8Array.of((packetId >> 8) & 0xff, packetId & 0xff);
  const items = [];
  for (const t of topics) {
    items.push(encodeMqttString(t), Uint8Array.of(0x00)); // QoS 0
  }
  const body = concatBytes(vh, ...items);
  const rem = encodeVarInt(body.length);
  return concatBytes(Uint8Array.of(0x82), rem, body);
}

/**
 * Builds an MQTT 3.1.1 PUBLISH packet with QoS 0 and retain=false (0x30).
 */
export function buildPublishPacket(topic, payloadBytes) {
  const topicField = encodeMqttString(topic);
  const payload = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(payloadBytes);
  const rem = encodeVarInt(topicField.length + payload.length);
  return concatBytes(Uint8Array.of(0x30), rem, topicField, payload);
}

/**
 * Parses as many complete MQTT 3.1.1 packets as available in `buffer`.
 * Returns `{ packets, remaining }`.
 */
export function parseMqttStream(buffer) {
  const packets = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const header = buffer[offset];
    const type = header >> 4;
    const flags = header & 0x0f;

    const lenInfo = decodeVarInt(buffer, offset + 1);
    if (!lenInfo) break;

    const packetStart = offset + 1 + lenInfo.bytesRead;
    const packetEnd = packetStart + lenInfo.value;
    if (packetEnd > buffer.length) break;

    const body = buffer.subarray(packetStart, packetEnd);
    if (type === 2) {
      packets.push({
        type: 2,
        sessionPresent: body.length >= 1 ? (body[0] & 0x01) !== 0 : false,
        returnCode: body.length >= 2 ? body[1] : 0xff,
      });
    } else if (type === 3) {
      const qos = (flags >> 1) & 0x03;
      const retain = (flags & 0x01) !== 0;
      if (body.length >= 2) {
        const topicLen = (body[0] << 8) | body[1];
        let pos = 2 + topicLen;
        if (pos <= body.length) {
          const topic = DEC.decode(body.subarray(2, pos));
          if (qos > 0) {
            pos += 2; // Skip Packet Identifier for QoS 1/2
          }
          if (pos <= body.length) {
            packets.push({
              type: 3,
              qos,
              retain,
              topic,
              payload: body.slice(pos),
            });
          }
        }
      }
    } else if (type === 9) {
      const packetId = body.length >= 2 ? (body[0] << 8) | body[1] : 0;
      const returnCodes = body.length > 2 ? Array.from(body.subarray(2)) : [];
      packets.push({ type: 9, packetId, returnCodes });
    } else if (type === 13) {
      packets.push({ type: 13 });
    } else {
      packets.push({ type, flags, body: body.slice() });
    }

    offset = packetEnd;
  }

  return {
    packets,
    remaining: offset === 0 ? buffer : buffer.slice(offset),
  };
}

/* ================= WEBSOCKET CLIENT & MULTI-BROKER HUB ================= */

const CONNECT_WATCHDOG_MS = 6000;
const RECONNECT_BACKOFF_MS = [2000, 4000, 8000, 8000, 8000, 8000];

export class MqttWsClient {
  constructor(url, { topics, onReady, onMessage, onError, onInitialFail, onClose }) {
    this.url = url;
    this.topics = [...new Set(topics || [])];
    this.onReady = onReady || (() => {});
    this.onMessage = onMessage || (() => {});
    this.onError = onError || (() => {});
    this.onInitialFail = onInitialFail || (() => {});
    this.onClose = onClose || (() => {});
    this.ws = null;
    this.rxBuf = new Uint8Array(0);
    this.pingTimer = null;
    this.connectTimer = null;
    this.reconnectTimer = null;
    this.retryCount = 0;
    this.ready = false;
    this.closed = false;
    this.attemptFailed = false;
    this.initialReported = false;
    this.connect();
  }

  connect() {
    if (this.closed) return;
    this.teardownSocket(false);
    this.rxBuf = new Uint8Array(0);
    this.ready = false;
    this.attemptFailed = false;

    let ws;
    try {
      ws = new WebSocket(this.url, 'mqtt');
    } catch (err) {
      this.handleAttemptFailure(err);
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';

    this.connectTimer = setTimeout(() => {
      if (this.closed || ws !== this.ws || this.ready) return;
      this.handleAttemptFailure(new Error('配對節點連線逾時'));
    }, CONNECT_WATCHDOG_MS);

    ws.addEventListener('open', () => {
      if (this.closed || ws !== this.ws) return;
      const cid = `ls_${generateId(9).replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`;
      try {
        ws.send(buildConnectPacket(cid, 30));
      } catch (err) {
        this.handleAttemptFailure(err);
      }
    });

    ws.addEventListener('message', (ev) => {
      if (this.closed || ws !== this.ws) return;
      const chunk = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : null;
      if (!chunk || chunk.length === 0) return;

      this.rxBuf = this.rxBuf.length > 0 ? concatBytes(this.rxBuf, chunk) : chunk;
      let parsed;
      try {
        parsed = parseMqttStream(this.rxBuf);
      } catch (err) {
        this.handleAttemptFailure(err);
        return;
      }
      this.rxBuf = parsed.remaining;

      for (const pkt of parsed.packets) {
        if (pkt.type === 2) {
          if (pkt.returnCode !== 0) {
            this.handleAttemptFailure(new Error(`MQTT CONNACK 拒絕 (${pkt.returnCode})`));
            return;
          }
          try {
            ws.send(buildSubscribePacket(1, this.topics));
          } catch (err) {
            this.handleAttemptFailure(err);
            return;
          }
        } else if (pkt.type === 9) {
          const accepted = pkt.returnCodes.length === 0 || pkt.returnCodes.some((rc) => rc !== 0x80);
          if (!accepted) {
            this.handleAttemptFailure(new Error('MQTT 訂閱失敗'));
            return;
          }
          if (!this.ready) {
            this.stopConnectTimer();
            this.ready = true;
            this.retryCount = 0;
            this.initialReported = true;
            this.startPing();
            this.onReady();
          }
        } else if (pkt.type === 3) {
          this.onMessage(pkt.topic, pkt.payload);
        }
      }
    });

    ws.addEventListener('error', () => {
      if (this.closed || ws !== this.ws) return;
      this.handleAttemptFailure(new Error('WebSocket 連線失敗'));
    });

    ws.addEventListener('close', () => {
      if (this.closed || ws !== this.ws) return;
      this.handleAttemptFailure(new Error('連線已關閉'));
    });
  }

  reconnectNow() {
    if (this.closed || this.ready) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.retryCount = 0;
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) return;
    this.connect();
  }

  startPing() {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        this.ws.send(Uint8Array.of(0xc0, 0x00)); // PINGREQ
      } catch {}
    }, 20000);
  }

  stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  stopConnectTimer() {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  teardownSocket(sendDisconnect) {
    this.stopPing();
    this.stopConnectTimer();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        if (sendDisconnect && ws.readyState === WebSocket.OPEN) {
          ws.send(Uint8Array.of(0xe0, 0x00)); // DISCONNECT
        }
        ws.close();
      } catch {}
    }
  }

  handleAttemptFailure(err) {
    if (this.closed || this.attemptFailed) return;
    this.attemptFailed = true;
    const wasReady = this.ready;
    this.ready = false;
    this.teardownSocket(false);

    if (!this.initialReported) {
      this.initialReported = true;
      this.onInitialFail(err);
    }
    this.onError(err, { wasReady });

    if (!this.closed && this.retryCount < RECONNECT_BACKOFF_MS.length) {
      const delay = RECONNECT_BACKOFF_MS[this.retryCount];
      this.retryCount += 1;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.closed && !this.ready) this.connect();
      }, delay);
    }
  }

  publish(topic, payloadBytes) {
    if (this.closed || !this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.ws.send(buildPublishPacket(topic, payloadBytes));
      return true;
    } catch {
      return false;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.teardownSocket(true);
    this.onClose();
  }
}

export class MultiBrokerHub {
  constructor({ brokers = DEFAULT_MQTT_BROKERS, channels, onStatus, onEnvelope }) {
    this.brokers = [...brokers];
    this.channelMap = new Map();
    for (const ch of channels || []) {
      this.channelMap.set(ch.topic, ch);
    }
    this.onStatus = onStatus || (() => {});
    this.onEnvelope = onEnvelope || (() => {});
    this.states = new Map();
    this.initialFailed = new Set();
    this.clients = [];
    this.seenMids = new Set();
    this.seenOrder = [];
    this.closed = false;
    this.readyWaiters = [];

    const topics = [...this.channelMap.keys()];
    for (const url of this.brokers) {
      this.states.set(url, 'connecting');
      const client = new MqttWsClient(url, {
        topics,
        onReady: () => this.handleReady(url),
        onMessage: (topic, payload) => this.handleMessage(topic, payload),
        onInitialFail: () => this.handleInitialFail(url),
        onError: () => this.handleError(url),
        onClose: () => this.handleClose(url),
      });
      this.clients.push(client);
    }
    this.emitStatus();
  }

  counts() {
    let readyCount = 0;
    let failedCount = 0;
    for (const st of this.states.values()) {
      if (st === 'ready') readyCount += 1;
      else if (st === 'failed') failedCount += 1;
    }
    return {
      readyCount,
      failedCount,
      totalCount: this.brokers.length,
      closed: this.closed,
    };
  }

  emitStatus() {
    this.onStatus(this.counts());
  }

  handleReady(url) {
    if (this.closed) return;
    this.states.set(url, 'ready');
    this.initialFailed.delete(url);
    this.emitStatus();
    if (this.readyWaiters.length > 0) {
      const waiters = this.readyWaiters.splice(0);
      for (const w of waiters) w.resolve(this.counts());
    }
  }

  handleInitialFail(url) {
    if (this.closed) return;
    this.initialFailed.add(url);
    const c = this.counts();
    if (c.readyCount === 0 && this.initialFailed.size >= c.totalCount && this.readyWaiters.length > 0) {
      const waiters = this.readyWaiters.splice(0);
      for (const w of waiters) w.reject(new Error('所有配對節點均無法連線'));
    }
  }

  handleError(url) {
    if (this.closed) return;
    this.states.set(url, 'failed');
    this.emitStatus();
  }

  handleClose(url) {
    if (this.states.get(url) === 'ready') {
      this.states.set(url, this.closed ? 'closed' : 'failed');
      this.emitStatus();
    }
  }

  reconnectIfNeeded() {
    if (this.closed) return;
    for (const client of this.clients) {
      client.reconnectNow();
    }
  }

  async handleMessage(topic, payload) {
    if (this.closed) return;
    const channel = this.channelMap.get(topic);
    if (!channel) return;
    const env = await openEnvelope(channel.key, payload, topic);
    if (!env || this.closed) return;

    if (typeof env.mid === 'string' && env.mid) {
      if (this.seenMids.has(env.mid)) return;
      this.seenMids.add(env.mid);
      this.seenOrder.push(env.mid);
      if (this.seenOrder.length > MID_DEDUPE_CAP) {
        const drop = this.seenOrder.shift();
        this.seenMids.delete(drop);
      }
    }
    this.onEnvelope(env, channel);
  }

  waitReady(timeoutMs = 7000) {
    if (this.closed) return Promise.reject(new Error('連線已取消'));
    const c = this.counts();
    if (c.readyCount >= 1) return Promise.resolve(c);
    if (this.initialFailed.size >= c.totalCount) return Promise.reject(new Error('所有配對節點均無法連線'));

    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(waiter);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        reject(new Error('配對節點連線逾時'));
      }, timeoutMs);
      this.readyWaiters.push(waiter);
    });
  }

  async publish(channel, obj) {
    if (this.closed || !channel) return 0;
    const envelope = obj.mid ? obj : { ...obj, mid: generateId(8) };
    const sealed = await sealEnvelope(channel.key, envelope, channel.topic);
    if (this.closed) return 0;
    let sent = 0;
    for (const client of this.clients) {
      if (client.publish(channel.topic, sealed)) sent += 1;
    }
    return sent;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const waiters = this.readyWaiters.splice(0);
    for (const w of waiters) w.reject(new Error('已關閉配對連線'));
    for (const url of this.brokers) {
      this.states.set(url, 'closed');
    }
    for (const client of this.clients) {
      client.close();
    }
    this.clients = [];
    this.emitStatus();
  }
}
