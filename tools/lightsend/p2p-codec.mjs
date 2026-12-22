const MAX_CANDIDATES = 6;
const MAX_COMPACT_CANDIDATES = 3;
const DEFAULT_SCTP_PORT = 5000;
const DEFAULT_MAX_MESSAGE_SIZE = 262144;
const SETUP_TO_CODE = { actpass: 0, active: 1, passive: 2 };
const CODE_TO_SETUP = ['actpass', 'active', 'passive'];
const UUID_LOCAL_RE = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\.local$/i;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const TOKEN_RE = /^(c2|z1|p1)\.[A-Za-z0-9_-]+$/;

function parseCandidate(line) {
  // Format: a=candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> ...
  const m = line.match(/^a=candidate:\S+\s+\d+\s+(\S+)\s+(\d+)\s+(\S+)\s+(\d+)\s+typ\s+(\S+)/i);
  if (!m) return null;
  const proto = m[1].toLowerCase();
  const priority = Number(m[2]) || 0;
  const addr = m[3].toLowerCase();
  const port = Number(m[4]) || 0;
  const typ = m[5].toLowerCase();
  const isIPv4 = isValidIPv4(addr);
  const isMDNS = addr.endsWith('.local');
  const isIPv6 = addr.includes(':');
  return { line, proto, priority, addr, port, typ, isIPv4, isMDNS, isIPv6 };
}

function isValidIPv4(addr) {
  const m = String(addr || '').match(IPV4_RE);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) {
    const n = Number(m[i]);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

function candidateRank(c) {
  if (c.typ === 'host' && c.isIPv4) return 0;
  if (c.typ === 'host' && c.isMDNS) return 1;
  if (c.typ === 'srflx' && c.isIPv4) return 2;
  if (c.typ === 'srflx') return 3;
  if (c.typ === 'host' && c.isIPv6) return 4;
  return 5;
}

function sortCandidates(list) {
  return [...list].sort((a, b) => {
    const ra = candidateRank(a);
    const rb = candidateRank(b);
    if (ra !== rb) return ra - rb;
    return b.priority - a.priority;
  });
}

/**
 * Keeps all non-candidate SDP lines intact and retains up to 6 prioritized candidates.
 * Prefers UDP candidates (IPv4 host > .local mDNS > srflx > IPv6 host); falls back to TCP only if no UDP exist.
 */
export function pruneSDP(sdp) {
  const rawLines = String(sdp || '').split(/\r?\n/);
  const otherLines = [];
  const candidates = [];

  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('a=candidate:')) {
      const parsed = parseCandidate(line);
      if (parsed) candidates.push(parsed);
      continue;
    }
    if (line === 'a=end-of-candidates') continue;
    otherLines.push(line);
  }

  const udp = candidates.filter((c) => c.proto === 'udp');
  const pool = sortCandidates(udp.length > 0 ? udp : candidates.filter((c) => c.proto === 'tcp'));
  const kept = pool.slice(0, MAX_CANDIDATES).map((c) => c.line);
  return [...otherLines, ...kept].join('\r\n') + '\r\n';
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = btoa(binary);
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(str) {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) {
    throw new Error('無效的編碼字元');
  }
  let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4 !== 0) b64 += '=';
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function compressDeflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

async function decompressDeflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

function hexToBytes(hex) {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToUpperColonHex(bytes) {
  const parts = [];
  for (let i = 0; i < bytes.length; i++) {
    parts.push(bytes[i].toString(16).toUpperCase().padStart(2, '0'));
  }
  return parts.join(':');
}

function isAsciiString(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function encodeAscii(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
  return out;
}

function encodeCompactCandidate(c) {
  if (c.proto !== 'udp') return null;
  if (c.typ !== 'host' && c.typ !== 'srflx') return null;
  if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) return null;

  const portHi = (c.port >> 8) & 0xff;
  const portLo = c.port & 0xff;

  if (c.isIPv4) {
    const octets = c.addr.split('.').map(Number);
    const tag = c.typ === 'host' ? 1 : 2;
    return Uint8Array.of(tag, octets[0], octets[1], octets[2], octets[3], portHi, portLo);
  }

  if (c.typ === 'host') {
    const uuidMatch = c.addr.match(UUID_LOCAL_RE);
    if (uuidMatch) {
      const hex = uuidMatch.slice(1).join('');
      const uuidBytes = hexToBytes(hex);
      if (uuidBytes && uuidBytes.length === 16) {
        const out = new Uint8Array(19);
        out[0] = 3;
        out.set(uuidBytes, 1);
        out[17] = portHi;
        out[18] = portLo;
        return out;
      }
    }
  }

  if (!isAsciiString(c.addr) || c.addr.length === 0 || c.addr.length > 255) return null;
  const addrBytes = encodeAscii(c.addr);
  const tag = c.typ === 'host' ? 4 : 5;
  const out = new Uint8Array(2 + addrBytes.length + 2);
  out[0] = tag;
  out[1] = addrBytes.length;
  out.set(addrBytes, 2);
  out[2 + addrBytes.length] = portHi;
  out[3 + addrBytes.length] = portLo;
  return out;
}

/**
 * Extracts normalized 64-character uppercase hex SHA-256 DTLS fingerprint from SDP, or ''.
 */
export function extractFingerprint(sdp) {
  const m = String(sdp || '').match(/^a=fingerprint:sha-256\s+([0-9a-fA-F:]+)\s*$/mi);
  if (!m) return '';
  const hex = m[1].replace(/:/g, '').toUpperCase();
  return /^[0-9A-F]{64}$/.test(hex) ? hex : '';
}

/**
 * Computes a symmetric 4-digit Safety Authentication String (SAS) from both peers' DTLS fingerprints.
 */
export async function computeSafetyCode(sdpA, sdpB) {
  const fpA = extractFingerprint(sdpA);
  const fpB = extractFingerprint(sdpB);
  if (!fpA || !fpB) return '';
  const sorted = [fpA, fpB].sort();
  const data = new TextEncoder().encode(`qc-sas-v1:${sorted[0]}|${sorted[1]}`);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  const num = new DataView(digest).getUint32(0, false) % 10000;
  return String(num).padStart(4, '0');
}

function encodeCompactSignal(type, sdp) {
  const lines = String(sdp || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let ufrag = '';
  let pwd = '';
  let setup = '';
  let mid = '';
  let sctpPort = DEFAULT_SCTP_PORT;
  let maxMsg = DEFAULT_MAX_MESSAGE_SIZE;
  const candidates = [];

  for (const line of lines) {
    if (line.startsWith('a=ice-ufrag:')) {
      ufrag = line.slice('a=ice-ufrag:'.length);
    } else if (line.startsWith('a=ice-pwd:')) {
      pwd = line.slice('a=ice-pwd:'.length);
    } else if (line.startsWith('a=setup:')) {
      setup = line.slice('a=setup:'.length).toLowerCase();
    } else if (line.startsWith('a=mid:')) {
      mid = line.slice('a=mid:'.length);
    } else if (line.startsWith('a=sctp-port:')) {
      sctpPort = Number(line.slice('a=sctp-port:'.length));
    } else if (line.startsWith('a=max-message-size:')) {
      maxMsg = Number(line.slice('a=max-message-size:'.length));
    } else if (line.startsWith('a=candidate:')) {
      const parsed = parseCandidate(line);
      if (parsed && parsed.proto === 'udp') candidates.push(parsed);
    }
  }

  const fpHex = extractFingerprint(sdp);
  const fpBytes = fpHex ? hexToBytes(fpHex) : null;
  if (!fpBytes || fpBytes.length !== 32) return null;
  if (!ufrag || ufrag.length > 255 || !isAsciiString(ufrag)) return null;
  if (!pwd || pwd.length > 255 || !isAsciiString(pwd)) return null;
  if (!(setup in SETUP_TO_CODE)) return null;
  if (mid !== '0') return null;
  if (!Number.isInteger(sctpPort) || sctpPort < 1 || sctpPort > 65535) return null;
  if (!Number.isInteger(maxMsg) || maxMsg < 1 || maxMsg > 0xffffffff) return null;

  const encodedCands = [];
  for (const cand of sortCandidates(candidates)) {
    const enc = encodeCompactCandidate(cand);
    if (enc) encodedCands.push(enc);
    if (encodedCands.length >= MAX_COMPACT_CANDIDATES) break;
  }
  if (encodedCands.length === 0) return null;

  const hasCustomSctp = sctpPort !== DEFAULT_SCTP_PORT || maxMsg !== DEFAULT_MAX_MESSAGE_SIZE;
  const setupCode = SETUP_TO_CODE[setup];
  const header =
    (type === 'answer' ? 0x80 : 0x00) |
    (setupCode << 4) |
    (hasCustomSctp ? 0x08 : 0x00) |
    (encodedCands.length & 0x07);

  const ufragBytes = encodeAscii(ufrag);
  const pwdBytes = encodeAscii(pwd);
  const candTotal = encodedCands.reduce((acc, b) => acc + b.length, 0);
  const totalLen = 1 + (hasCustomSctp ? 6 : 0) + 1 + ufragBytes.length + 1 + pwdBytes.length + 32 + candTotal;

  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  let pos = 0;
  out[pos++] = header;
  if (hasCustomSctp) {
    view.setUint16(pos, sctpPort, false);
    pos += 2;
    view.setUint32(pos, maxMsg, false);
    pos += 4;
  }
  out[pos++] = ufragBytes.length;
  out.set(ufragBytes, pos);
  pos += ufragBytes.length;
  out[pos++] = pwdBytes.length;
  out.set(pwdBytes, pos);
  pos += pwdBytes.length;
  out.set(fpBytes, pos);
  pos += 32;
  for (const c of encodedCands) {
    out.set(c, pos);
    pos += c.length;
  }

  return `c2.${bytesToBase64Url(out)}`;
}

function decodeCompactSignal(b64Part) {
  const bytes = base64UrlToBytes(b64Part);
  if (bytes.length < 38) {
    throw new Error('精簡連線碼長度不足');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const header = bytes[pos++];
  const type = (header & 0x80) !== 0 ? 'answer' : 'offer';
  const setupCode = (header >> 4) & 0x03;
  const setup = CODE_TO_SETUP[setupCode];
  if (!setup) {
    throw new Error('精簡連線碼參數無效');
  }
  const hasCustomSctp = (header & 0x08) !== 0;
  const candCount = header & 0x07;
  if (candCount < 1 || candCount > MAX_COMPACT_CANDIDATES) {
    throw new Error('精簡連線碼候選位址數量無效');
  }

  let sctpPort = DEFAULT_SCTP_PORT;
  let maxMsg = DEFAULT_MAX_MESSAGE_SIZE;
  if (hasCustomSctp) {
    if (pos + 6 > bytes.length) throw new Error('精簡連線碼 SCTP 欄位損毀');
    sctpPort = view.getUint16(pos, false);
    pos += 2;
    maxMsg = view.getUint32(pos, false);
    pos += 4;
  }

  if (pos + 1 > bytes.length) throw new Error('精簡連線碼損毀');
  const ufragLen = bytes[pos++];
  if (ufragLen < 1 || pos + ufragLen > bytes.length) throw new Error('精簡連線碼 ufrag 損毀');
  const ufrag = new TextDecoder().decode(bytes.subarray(pos, pos + ufragLen));
  pos += ufragLen;

  if (pos + 1 > bytes.length) throw new Error('精簡連線碼損毀');
  const pwdLen = bytes[pos++];
  if (pwdLen < 1 || pos + pwdLen > bytes.length) throw new Error('精簡連線碼 pwd 損毀');
  const pwd = new TextDecoder().decode(bytes.subarray(pos, pos + pwdLen));
  pos += pwdLen;

  if (pos + 32 > bytes.length) throw new Error('精簡連線碼指紋損毀');
  const fp = bytesToUpperColonHex(bytes.subarray(pos, pos + 32));
  pos += 32;

  const candLines = [];
  for (let i = 0; i < candCount; i++) {
    if (pos + 1 > bytes.length) throw new Error('精簡連線碼候選位址截斷');
    const tag = bytes[pos++];
    let addr = '';
    let typ = 'host';
    let port = 0;

    if (tag === 1 || tag === 2) {
      if (pos + 6 > bytes.length) throw new Error('精簡連線碼 IPv4 截斷');
      addr = `${bytes[pos]}.${bytes[pos + 1]}.${bytes[pos + 2]}.${bytes[pos + 3]}`;
      pos += 4;
      port = view.getUint16(pos, false);
      pos += 2;
      typ = tag === 1 ? 'host' : 'srflx';
    } else if (tag === 3) {
      if (pos + 18 > bytes.length) throw new Error('精簡連線碼 mDNS 位址截斷');
      const hex = Array.from(bytes.subarray(pos, pos + 16))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      pos += 16;
      addr = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}.local`;
      port = view.getUint16(pos, false);
      pos += 2;
      typ = 'host';
    } else if (tag === 4 || tag === 5) {
      if (pos + 1 > bytes.length) throw new Error('精簡連線碼位址截斷');
      const len = bytes[pos++];
      if (len < 1 || pos + len + 2 > bytes.length) throw new Error('精簡連線碼位址損毀');
      addr = new TextDecoder().decode(bytes.subarray(pos, pos + len));
      pos += len;
      port = view.getUint16(pos, false);
      pos += 2;
      typ = tag === 4 ? 'host' : 'srflx';
    } else {
      throw new Error('未知的候選位址格式');
    }

    const priority = (typ === 'host' ? 2122260223 : 1686052607) - i;
    const rel = typ === 'srflx' ? ' raddr 0.0.0.0 rport 0' : '';
    candLines.push(`a=candidate:${i + 1} 1 udp ${priority} ${addr} ${port} typ ${typ}${rel} generation 0`);
  }

  if (pos !== bytes.length) {
    throw new Error('精簡連線碼包含多餘資料');
  }

  const sdpLines = [
    'v=0',
    'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=extmap-allow-mixed',
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${fp}`,
    `a=setup:${setup}`,
    'a=mid:0',
    `a=sctp-port:${sctpPort}`,
    `a=max-message-size:${maxMsg}`,
    ...candLines,
  ];
  return { type, sdp: sdpLines.join('\r\n') + '\r\n' };
}

/**
 * Compresses an offer or answer SDP into a compact QR-friendly token (`c2.`, `z1.`, or `p1.`).
 */
export async function encodeSignal(type, sdp, opts = {}) {
  if (type !== 'offer' && type !== 'answer') {
    throw new Error('無效的信令類型');
  }
  if (opts.compact) {
    const compact = encodeCompactSignal(type, sdp);
    if (compact) return compact;
  }

  const body = opts.skipPrune ? String(sdp || '') : pruneSDP(sdp);
  const payload = JSON.stringify({ t: type === 'offer' ? 'o' : 'a', s: body });
  const rawBytes = new TextEncoder().encode(payload);

  const canCompress = !opts.disableCompression && typeof CompressionStream === 'function';
  if (canCompress) {
    try {
      const compressed = await compressDeflateRaw(rawBytes);
      return `z1.${bytesToBase64Url(compressed)}`;
    } catch {
      // Older Safari/WeChat WebViews may expose CompressionStream without deflate-raw.
    }
  }
  return `p1.${bytesToBase64Url(rawBytes)}`;
}

/**
 * Decodes and validates a compact token (`c2.`, `z1.`, or `p1.`) back into `{ type: 'offer'|'answer', sdp }`.
 */
export async function decodeSignal(token) {
  const trimmed = String(token || '').trim();
  if (trimmed.startsWith('c2.')) {
    return decodeCompactSignal(trimmed.slice(3));
  }

  let bytes;
  if (trimmed.startsWith('z1.')) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('目前瀏覽器不支援解壓縮，請更新瀏覽器後重試');
    }
    const compressed = base64UrlToBytes(trimmed.slice(3));
    bytes = await decompressDeflateRaw(compressed);
  } else if (trimmed.startsWith('p1.')) {
    bytes = base64UrlToBytes(trimmed.slice(3));
  } else {
    throw new Error('無法辨識的連線碼格式');
  }

  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('連線碼內容損毀或格式錯誤');
  }
  if (!parsed || (parsed.t !== 'o' && parsed.t !== 'a') || typeof parsed.s !== 'string') {
    throw new Error('連線碼缺少必要欄位');
  }
  if (!parsed.s.includes('v=0') || !parsed.s.includes('m=application')) {
    throw new Error('無效的 WebRTC SDP 內容');
  }
  const sdp = parsed.s.replace(/\r?\n/g, '\r\n');
  return {
    type: parsed.t === 'o' ? 'offer' : 'answer',
    sdp: sdp.endsWith('\r\n') ? sdp : sdp + '\r\n',
  };
}

/**
 * Extracts a bare `c2...`, `z1...`, or `p1...` signal token from a URL (`#o=...` / `#a=...`),
 * prefixed code (`o:...` / `a:...`), or raw token string.
 */
export function extractSignalToken(raw, expectedKind) {
  const s = String(raw || '').trim();
  if (!s) return null;

  const hashMatch = s.match(/#([oa])=([A-Za-z0-9_.-]+)/);
  if (hashMatch) {
    if (expectedKind && hashMatch[1] !== expectedKind) return null;
    const tok = hashMatch[2];
    return TOKEN_RE.test(tok) ? tok : null;
  }

  const prefixMatch = s.match(/^([oa]):\s*([A-Za-z0-9_.-]+)$/);
  if (prefixMatch) {
    if (expectedKind && prefixMatch[1] !== expectedKind) return null;
    const tok = prefixMatch[2];
    return TOKEN_RE.test(tok) ? tok : null;
  }

  const compact = s.replace(/\s+/g, '');
  if (TOKEN_RE.test(compact)) {
    return compact;
  }
  return null;
}
