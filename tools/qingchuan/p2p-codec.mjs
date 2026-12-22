const MAX_CANDIDATES = 6;

function parseCandidate(line) {
  // Format: a=candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> ...
  const m = line.match(/^a=candidate:\S+\s+\d+\s+(\S+)\s+(\d+)\s+(\S+)\s+\d+\s+typ\s+(\S+)/i);
  if (!m) return null;
  const proto = m[1].toLowerCase();
  const priority = Number(m[2]) || 0;
  const addr = m[3].toLowerCase();
  const typ = m[4].toLowerCase();
  const isIPv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(addr);
  const isMDNS = addr.endsWith('.local');
  const isIPv6 = addr.includes(':');
  return { line, proto, priority, addr, typ, isIPv4, isMDNS, isIPv6 };
}

function candidateRank(c) {
  if (c.typ === 'host' && c.isIPv4) return 0;
  if (c.typ === 'host' && c.isMDNS) return 1;
  if (c.typ === 'srflx' && c.isIPv4) return 2;
  if (c.typ === 'srflx') return 3;
  if (c.typ === 'host' && c.isIPv6) return 4;
  return 5;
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
  const pool = udp.length > 0 ? udp : candidates.filter((c) => c.proto === 'tcp');
  pool.sort((a, b) => {
    const ra = candidateRank(a);
    const rb = candidateRank(b);
    if (ra !== rb) return ra - rb;
    return b.priority - a.priority;
  });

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

/**
 * Compresses an offer or answer SDP into a compact QR-friendly token (`z1.<b64url>` or `p1.<b64url>`).
 */
export async function encodeSignal(type, sdp, opts = {}) {
  if (type !== 'offer' && type !== 'answer') {
    throw new Error('無效的信令類型');
  }
  const pruned = pruneSDP(sdp);
  const payload = JSON.stringify({ t: type === 'offer' ? 'o' : 'a', s: pruned });
  const rawBytes = new TextEncoder().encode(payload);

  const canCompress = !opts.disableCompression && typeof CompressionStream === 'function';
  if (canCompress) {
    const compressed = await compressDeflateRaw(rawBytes);
    return `z1.${bytesToBase64Url(compressed)}`;
  }
  return `p1.${bytesToBase64Url(rawBytes)}`;
}

/**
 * Decodes and validates a compact token back into `{ type: 'offer'|'answer', sdp }`.
 */
export async function decodeSignal(token) {
  const trimmed = String(token || '').trim();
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
 * Extracts a bare `z1...` or `p1...` signal token from a URL (`#o=...` / `#a=...`),
 * prefixed code (`o:...` / `a:...`), or raw token string.
 */
export function extractSignalToken(raw, expectedKind) {
  const s = String(raw || '').trim();
  if (!s) return null;

  const hashMatch = s.match(/#([oa])=([A-Za-z0-9_.-]+)/);
  if (hashMatch) {
    if (expectedKind && hashMatch[1] !== expectedKind) return null;
    const tok = hashMatch[2];
    return /^(z1|p1)\.[A-Za-z0-9_-]+$/.test(tok) ? tok : null;
  }

  const prefixMatch = s.match(/^([oa]):\s*([A-Za-z0-9_.-]+)$/);
  if (prefixMatch) {
    if (expectedKind && prefixMatch[1] !== expectedKind) return null;
    const tok = prefixMatch[2];
    return /^(z1|p1)\.[A-Za-z0-9_-]+$/.test(tok) ? tok : null;
  }

  const compact = s.replace(/\s+/g, '');
  if (/^(z1|p1)\.[A-Za-z0-9_-]+$/.test(compact)) {
    return compact;
  }
  return null;
}
