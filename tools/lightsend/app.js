import {
  encodeSignal,
  decodeSignal,
  extractSignalToken,
  computeSafetyCode,
} from './p2p-codec.mjs?v=20261222b';
import {
  generateRoomCode,
  normalizeRoomCode,
  formatRoomCode,
  generateQrSecret,
  generateId,
  parseQuickLink,
  deriveQrChannel,
  deriveCodeChannel,
  deriveCodeChannels,
  MultiBrokerHub,
} from './signal-hub.mjs?v=20261222b';

const ICE_SERVERS = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.chat.bilibili.com:3478' },
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.hitv.com:3478' },
];
const MAX_HARD_FILE_BYTES = 200 * 1024 * 1024;
const CHUNK_SIZE = 64 * 1024;
const HIGH_WATER_MARK = 1024 * 1024;
const LOW_WATER_MARK = 256 * 1024;
const SAFE_PREVIEW_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const SVG_NS = 'http://www.w3.org/2000/svg';
const HOST_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const JOIN_HELLO_INTERVAL_MS = 1500;
const JOIN_MAX_HELLOS = 12;
const ICE_CAND_FLUSH_MS = 150;
const ICE_WATCHDOG_MS = 15000;

const $ = (id) => document.getElementById(id);
const isWeChat = /MicroMessenger/i.test(navigator.userAgent || '');

const state = {
  mode: 'quick', // 'quick' | 'offline'
  quickTab: 'host', // 'host' | 'join'
  preFiles: [],
  pc: null,
  dc: null,
  role: '', // 'sender' | 'receiver'
  connected: false,
  signalHub: null,
  sessionSeq: 0,
  idleTimer: null,
  helloTimer: null,
  retryTimer: null,
  candFlushTimer: null,
  iceWatchdogTimer: null,
  sendQueue: Promise.resolve(),
  rxFile: null,
  rxChunks: [],
  rxBytes: 0,
  objectUrls: [],
  scanner: {
    stream: null,
    rafId: 0,
    expectedKind: '', // 'r' | 'o' | 'a'
    active: false,
  },
  toastTimer: null,
};

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2400);
}

function setPairError(msg) {
  const el = $('pair-error');
  el.textContent = msg;
  el.hidden = !msg;
}

function setStatusPill(dotId, textId, msg, tone = 'ok') {
  const dot = $(dotId);
  const text = $(textId);
  if (dot) {
    dot.classList.toggle('is-wait', tone === 'wait');
    dot.classList.toggle('is-error', tone === 'error');
  }
  if (text) text.textContent = msg;
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 10 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

async function copyText(text, label) {
  if (!text) return;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(label || '已複製');
      return;
    } catch {
      // Fallback below.
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.className = 'visually-hidden';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    showToast(label || '已複製');
  } catch {
    showToast('請長按上方內容手動複製');
  } finally {
    document.body.removeChild(ta);
  }
}

function renderQRSvg(container, text) {
  container.textContent = '';
  if (typeof window.qrcode !== 'function') {
    throw new Error('QR 產生器未載入');
  }
  const qr = window.qrcode(0, 'L');
  qr.addData(text, 'Byte');
  qr.make();

  const count = qr.getModuleCount();
  const quiet = 3;
  const total = count + quiet * 2;

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');

  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(total));
  bg.setAttribute('height', String(total));
  bg.setAttribute('fill', '#FFFFFF');
  svg.appendChild(bg);

  const parts = [];
  for (let r = 0; r < count; r += 1) {
    let c = 0;
    while (c < count) {
      if (!qr.isDark(r, c)) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < count && qr.isDark(r, c)) c += 1;
      const w = c - start;
      parts.push(`M${start + quiet} ${r + quiet}h${w}v1h-${w}z`);
    }
  }
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('fill', '#0A0A0B');
  path.setAttribute('d', parts.join(''));
  svg.appendChild(path);

  container.appendChild(svg);
}

/* ================= TIMERS & SIGNALING CLEANUP ================= */

function clearSignalTimers() {
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
  if (state.helloTimer) {
    clearInterval(state.helloTimer);
    state.helloTimer = null;
  }
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  if (state.candFlushTimer) {
    clearTimeout(state.candFlushTimer);
    state.candFlushTimer = null;
  }
  if (state.iceWatchdogTimer) {
    clearTimeout(state.iceWatchdogTimer);
    state.iceWatchdogTimer = null;
  }
}

function closeSignalHub() {
  clearSignalTimers();
  if (state.signalHub) {
    try { state.signalHub.close(); } catch {}
    state.signalHub = null;
  }
}

function closePeer() {
  stopScanner();
  if (state.dc) {
    try { state.dc.close(); } catch {}
    state.dc = null;
  }
  if (state.pc) {
    try { state.pc.close(); } catch {}
    state.pc = null;
  }
  state.connected = false;
  state.rxFile = null;
  state.rxChunks = [];
  state.rxBytes = 0;
}

function resetPairingSession() {
  state.sessionSeq += 1;
  closeSignalHub();
  closePeer();
  $('btn-join-room').disabled = false;
  $('join-status-pill').hidden = true;
}

/* ================= MODE & TAB SWITCHING ================= */

function setMode(mode) {
  state.mode = mode === 'offline' ? 'offline' : 'quick';
  const isQuick = state.mode === 'quick';
  $('mode-quick').hidden = !isQuick;
  $('mode-offline').hidden = isQuick;
  setPairError('');
  stopScanner();
  resetPairingSession();

  if (isQuick) {
    if (state.quickTab === 'host') {
      startQuickHost();
    }
  } else {
    $('offer-stage').hidden = true;
    $('answer-stage').hidden = true;
  }
}

function setQuickTab(which, opts = {}) {
  state.quickTab = which === 'join' ? 'join' : 'host';
  const isHost = state.quickTab === 'host';
  $('tab-quick-host').classList.toggle('is-active', isHost);
  $('tab-quick-host').setAttribute('aria-selected', String(isHost));
  $('pane-quick-host').hidden = !isHost;

  $('tab-quick-join').classList.toggle('is-active', !isHost);
  $('tab-quick-join').setAttribute('aria-selected', String(!isHost));
  $('pane-quick-join').hidden = isHost;

  setPairError('');
  stopScanner();
  resetPairingSession();

  if (isHost && opts.autoStart !== false && state.mode === 'quick' && !state.connected) {
    startQuickHost();
  }
}

function setOfflineTab(which) {
  const isSend = which === 'send';
  $('tab-send').classList.toggle('is-active', isSend);
  $('tab-send').setAttribute('aria-selected', String(isSend));
  $('pane-send').hidden = !isSend;

  $('tab-recv').classList.toggle('is-active', !isSend);
  $('tab-recv').setAttribute('aria-selected', String(!isSend));
  $('pane-recv').hidden = isSend;
  setPairError('');
  stopScanner();
}

/* ================= PRE-STAGE FILES ================= */

function renderPreFiles() {
  const list = $('file-list');
  list.textContent = '';
  if (state.preFiles.length === 0) {
    list.hidden = true;
    return;
  }
  state.preFiles.forEach((f, idx) => {
    const li = document.createElement('li');
    li.className = 'file-item';

    const main = document.createElement('div');
    main.className = 'file-item-main';
    const name = document.createElement('div');
    name.className = 'file-item-name';
    name.textContent = f.name;
    const size = document.createElement('div');
    size.className = 'file-item-size mono';
    size.textContent = formatBytes(f.size);
    main.append(name, size);

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'icon-btn';
    rm.setAttribute('aria-label', `移除 ${f.name}`);
    rm.textContent = '×';
    rm.addEventListener('click', () => {
      state.preFiles.splice(idx, 1);
      renderPreFiles();
    });

    li.append(main, rm);
    list.appendChild(li);
  });
  list.hidden = false;
}

function addPreFiles(fileList) {
  if (!fileList || fileList.length === 0) return;
  setPairError('');
  for (const f of fileList) {
    if (f.size > MAX_HARD_FILE_BYTES) {
      setPairError(`單檔「${f.name}」超過 200 MB 上限，已略過。`);
      continue;
    }
    state.preFiles.push(f);
  }
  renderPreFiles();
  if (state.preFiles.length > 0) {
    $('prestage-details').open = true;
  }
}

/* ================= WEBRTC PEER & ICE ================= */

function createPeerConnection() {
  closePeer();
  const pc = new RTCPeerConnection({
    iceServers: ICE_SERVERS,
    iceCandidatePoolSize: 2,
  });
  state.pc = pc;
  pc.addEventListener('connectionstatechange', () => {
    if (pc !== state.pc) return;
    if (pc.connectionState === 'connected') {
      updateConnectionBadge(pc);
      updateSafetyBadge(pc);
    } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      if (state.connected) {
        showToast('直連已斷開');
        returnToPairing();
      } else if (pc.connectionState === 'failed' && state.mode !== 'quick') {
        setPairError('離線直連建立失敗，請確認雙方處於同一區域網絡並重新配對。');
      }
    }
  });
  return pc;
}

function waitForICE(pc, opts = {}) {
  const fast = Boolean(opts.fast);
  const settleAfterCandMs = fast ? 700 : 2500;
  const maxWaitMs = fast ? 2500 : 4000;

  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') {
      resolve();
      return;
    }
    let finished = false;
    let hostTimer = null;
    const absTimer = setTimeout(finish, maxWaitMs);

    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(absTimer);
      clearTimeout(hostTimer);
      pc.removeEventListener('icecandidate', onCand);
      pc.removeEventListener('icegatheringstatechange', onState);
      resolve();
    }

    function onCand(ev) {
      if (!ev.candidate) {
        finish();
        return;
      }
      const candStr = ev.candidate.candidate || '';
      const goodCand = candStr.includes(' typ host') || (fast && candStr.includes(' typ srflx'));
      if (!hostTimer && goodCand) {
        hostTimer = setTimeout(finish, settleAfterCandMs);
      }
    }

    function onState() {
      if (pc.iceGatheringState === 'complete') finish();
    }

    pc.addEventListener('icecandidate', onCand);
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

async function updateConnectionBadge(pc) {
  try {
    const stats = await pc.getStats();
    let localId = '';
    stats.forEach((report) => {
      if (report.type === 'candidate-pair' && (report.selected || (report.nominated && report.state === 'succeeded'))) {
        localId = report.localCandidateId || '';
      }
    });
    if (!localId) return;
    const localCand = stats.get(localId);
    if (!localCand) return;
    const badge = $('conn-badge');
    if (localCand.candidateType === 'host') {
      badge.textContent = '同區網直連';
    } else if (localCand.candidateType === 'relay') {
      badge.textContent = '中繼直連';
    } else {
      badge.textContent = '點對點直連';
    }
  } catch {
    // Keep default label if stats are restricted.
  }
}

async function updateSafetyBadge(pc) {
  const badge = $('safety-badge');
  try {
    const localSdp = pc.localDescription ? pc.localDescription.sdp : '';
    const remoteSdp = pc.remoteDescription ? pc.remoteDescription.sdp : '';
    const sas = await computeSafetyCode(localSdp, remoteSdp);
    if (sas) {
      badge.textContent = `安全碼 ${sas}`;
      badge.hidden = false;
    }
  } catch {
    badge.hidden = true;
  }
}

function attachDataChannel(dc) {
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = LOW_WATER_MARK;
  state.dc = dc;

  dc.addEventListener('open', () => {
    if (dc !== state.dc) return;
    state.connected = true;
    closeSignalHub();
    stopScanner();
    $('btn-join-room').disabled = false;
    $('join-status-pill').hidden = true;
    $('view-pair').hidden = true;
    $('view-connected').hidden = false;
    setPairError('');
    if (state.pc) {
      updateConnectionBadge(state.pc);
      updateSafetyBadge(state.pc);
    }
    showToast('已建立端對端加密直連');

    if (state.role === 'sender') {
      const stagedText = $('pre-text-input').value;
      if (stagedText.trim()) {
        $('pre-text-input').value = '';
        enqueueSendText(stagedText);
      }
      if (state.preFiles.length > 0) {
        const filesToSend = state.preFiles.splice(0);
        renderPreFiles();
        for (const f of filesToSend) {
          enqueueSendFile(f);
        }
      }
    }
  });

  dc.addEventListener('message', (ev) => handleIncomingMessage(ev.data));
  dc.addEventListener('close', () => {
    if (dc !== state.dc) return;
    if (state.connected) {
      showToast('對方已斷開連線');
      returnToPairing();
    }
  });
}

function returnToPairing(opts = {}) {
  resetPairingSession();
  $('view-connected').hidden = true;
  $('view-pair').hidden = false;
  $('offer-stage').hidden = true;
  $('answer-stage').hidden = true;
  $('live-progress').hidden = true;
  $('answer-input').value = '';
  $('invite-input').value = '';
  $('conn-badge').textContent = '點對點直連';
  $('safety-badge').hidden = true;
  $('safety-badge').textContent = '安全碼 ----';
  for (const u of state.objectUrls) URL.revokeObjectURL(u);
  state.objectUrls = [];
  $('transfer-feed').textContent = '';
  $('feed-empty').hidden = false;
  setPairError('');

  if (opts.autoStart !== false && state.mode === 'quick' && state.quickTab === 'host') {
    startQuickHost();
  }
}

/* ================= QUICK CONNECT (6-CHAR ALPHANUMERIC & 1-SCAN QR + TRICKLE ICE) ================= */

function buildQuickUrl(code, secret) {
  const base = window.location.origin + window.location.pathname;
  return `${base}#r=${code}.${secret}`;
}

function recordCandStats(candStr, side, stats, seenSet) {
  if (!candStr) return;
  if (seenSet) {
    if (seenSet.has(candStr)) return;
    seenSet.add(candStr);
  }
  const isHost = candStr.includes(' typ host');
  const isSrflx = candStr.includes(' typ srflx');
  if (side === 'local') {
    if (isHost) stats.localHost += 1;
    else if (isSrflx) stats.localSrflx += 1;
  } else {
    if (isHost) stats.remoteHost += 1;
    else if (isSrflx) stats.remoteSrflx += 1;
  }
}

function serializeCandidate(cand) {
  if (typeof cand.toJSON === 'function') return cand.toJSON();
  return {
    candidate: cand.candidate,
    sdpMid: cand.sdpMid,
    sdpMLineIndex: cand.sdpMLineIndex,
  };
}

function createIceDiagnostics(stats) {
  return `已與對方交換連線資訊（本機位址 ${stats.localHost}／公網位址 ${stats.localSrflx}，對方 ${stats.remoteHost}／${stats.remoteSrflx}），但 WebRTC 穿透逾時。常見原因：手機用 4G/5G 對稱 NAT 跨網，或公司／公共 Wi-Fi 開啟了 AP 裝置隔離。建議：① 兩台連到同一個家庭 Wi-Fi（或開手機熱點畀電腦連）；② 或改用下方「自架伺服器／本機單檔版」。`;
}

function createTrickleSession(peerId) {
  return {
    peerId,
    lockedPeerId: '',
    replyChannel: null,
    offerPayload: null,
    answerPayload: null,
    offerHandled: false,
    answerHandled: false,
    sdpSent: false,
    remoteDescSet: false,
    localCandBatch: [],
    allLocalCands: [],
    pendingRemoteCands: [],
    seenRemoteCandSet: new Set(),
    stats: { localHost: 0, localSrflx: 0, remoteHost: 0, remoteSrflx: 0 },
    failedReported: false,
  };
}

function flushLocalCandidates(session, hub, getChannel, getTo, seq) {
  if (state.candFlushTimer) {
    clearTimeout(state.candFlushTimer);
    state.candFlushTimer = null;
  }
  if (seq !== state.sessionSeq || state.connected || !session.sdpSent) return;
  const ch = getChannel();
  const to = getTo();
  if (!ch || !to || session.localCandBatch.length === 0) return;
  const cands = session.localCandBatch.splice(0);
  hub.publish(ch, { t: 'ice', from: session.peerId, to, cands });
}

function scheduleCandFlush(session, hub, getChannel, getTo, seq) {
  if (state.candFlushTimer) return;
  state.candFlushTimer = setTimeout(() => {
    flushLocalCandidates(session, hub, getChannel, getTo, seq);
  }, ICE_CAND_FLUSH_MS);
}

function republishAllLocalCandidates(session, hub, ch, to) {
  if (!ch || !to || session.allLocalCands.length === 0) return;
  hub.publish(ch, { t: 'ice', from: session.peerId, to, cands: session.allLocalCands });
}

function reportQuickIceFailure(session, seq, isHost) {
  if (seq !== state.sessionSeq || state.connected || session.failedReported) return;
  session.failedReported = true;
  if (state.iceWatchdogTimer) {
    clearTimeout(state.iceWatchdogTimer);
    state.iceWatchdogTimer = null;
  }
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  $('btn-join-room').disabled = false;
  $('join-status-pill').hidden = true;
  if (isHost) {
    setStatusPill('host-status-dot', 'host-status-text', '穿透逾時，請點「換一組」重試', 'error');
  }
  setPairError(createIceDiagnostics(session.stats));
}

function armIceWatchdog(session, seq, isHost) {
  if (state.iceWatchdogTimer) {
    clearTimeout(state.iceWatchdogTimer);
  }
  state.iceWatchdogTimer = setTimeout(() => {
    reportQuickIceFailure(session, seq, isHost);
  }, ICE_WATCHDOG_MS);
}

function attachQuickIceHandlers(pc, session, hub, getChannel, getTo, seq, isHost) {
  const dotId = isHost ? 'host-status-dot' : 'join-status-dot';
  const textId = isHost ? 'host-status-text' : 'join-status-text';

  pc.addEventListener('icecandidate', (ev) => {
    if (seq !== state.sessionSeq || pc !== state.pc || state.connected) return;
    if (!ev.candidate || !ev.candidate.candidate) {
      if (session.sdpSent) flushLocalCandidates(session, hub, getChannel, getTo, seq);
      return;
    }
    const serialized = serializeCandidate(ev.candidate);
    recordCandStats(serialized.candidate, 'local', session.stats);
    session.allLocalCands.push(serialized);
    session.localCandBatch.push(serialized);
    if (session.sdpSent) {
      scheduleCandFlush(session, hub, getChannel, getTo, seq);
    }
  });

  pc.addEventListener('iceconnectionstatechange', () => {
    if (seq !== state.sessionSeq || pc !== state.pc || state.connected) return;
    if (pc.iceConnectionState === 'checking') {
      setStatusPill(dotId, textId, '已找到對方，正在測試穿透路徑…', 'wait');
    } else if (pc.iceConnectionState === 'failed') {
      reportQuickIceFailure(session, seq, isHost);
    }
  });

  pc.addEventListener('connectionstatechange', () => {
    if (seq !== state.sessionSeq || pc !== state.pc || state.connected) return;
    if (pc.connectionState === 'failed') {
      reportQuickIceFailure(session, seq, isHost);
    }
  });
}

function handleIncomingIce(pc, session, cands) {
  if (!Array.isArray(cands)) return;
  for (const cand of cands) {
    if (!cand || typeof cand.candidate !== 'string' || !cand.candidate) continue;
    recordCandStats(cand.candidate, 'remote', session.stats, session.seenRemoteCandSet);
    if (session.remoteDescSet && pc) {
      pc.addIceCandidate(cand).catch(() => {});
    } else {
      session.pendingRemoteCands.push(cand);
    }
  }
}

function flushPendingRemoteCandidates(pc, session) {
  const queued = session.pendingRemoteCands.splice(0);
  for (const cand of queued) {
    pc.addIceCandidate(cand).catch(() => {});
  }
}

async function startQuickHost() {
  resetPairingSession();
  const seq = state.sessionSeq;
  setPairError('');
  state.role = 'sender';

  if (typeof RTCPeerConnection !== 'function') {
    setPairError('此瀏覽器不支援 WebRTC，請改用新版 Chrome / Safari / Firefox。');
    setStatusPill('host-status-dot', 'host-status-text', '瀏覽器不支援 WebRTC', 'error');
    return;
  }

  const code = generateRoomCode();
  const secret = generateQrSecret();
  const hostId = generateId(8);
  const formatted = formatRoomCode(code);
  const roomUrl = buildQuickUrl(code, secret);

  const codeBtn = $('room-code-display');
  codeBtn.textContent = formatted;
  codeBtn.dataset.code = formatted;
  codeBtn.dataset.roomUrl = roomUrl;
  $('btn-copy-room-code').dataset.code = formatted;
  $('btn-copy-room-link').dataset.roomUrl = roomUrl;
  $('btn-share-room').hidden = !navigator.share;

  try {
    renderQRSvg($('quick-qr'), roomUrl);
  } catch (err) {
    setPairError(err.message || 'QR 產生失敗');
  }

  setStatusPill('host-status-dot', 'host-status-text', '正在連接配對節點…', 'wait');

  const session = createTrickleSession(hostId);

  state.idleTimer = setTimeout(() => {
    if (seq !== state.sessionSeq || state.connected || session.lockedPeerId) return;
    closeSignalHub();
    setStatusPill('host-status-dot', 'host-status-text', '配對碼已逾時，請點「換一組」重新開始', 'error');
  }, HOST_IDLE_TIMEOUT_MS);

  let qrChannel;
  let codeChannels;
  try {
    [qrChannel, codeChannels] = await Promise.all([
      deriveQrChannel(code, secret),
      deriveCodeChannels(code),
    ]);
  } catch (err) {
    if (seq !== state.sessionSeq) return;
    setPairError(err.message || '初始化加密金鑰失敗');
    return;
  }
  if (seq !== state.sessionSeq) return;

  const hub = new MultiBrokerHub({
    channels: [qrChannel, ...codeChannels],
    onStatus: ({ readyCount, failedCount, totalCount, closed }) => {
      if (closed || seq !== state.sessionSeq || state.connected) return;
      if (session.lockedPeerId) return;
      if (readyCount > 0) {
        setStatusPill('host-status-dot', 'host-status-text', `等待對方加入（${readyCount}/${totalCount} 節點就緒）`, 'ok');
        setPairError('');
      } else if (failedCount >= totalCount) {
        setStatusPill('host-status-dot', 'host-status-text', '正在重試配對節點…', 'wait');
        setPairError('暫時無法連接公共配對節點，正在自動重試；亦可切換下方「純離線手動配對」。');
      }
    },
    onEnvelope: async (msg, channel) => {
      if (seq !== state.sessionSeq || state.connected) return;

      if (msg.t === 'hello' && typeof msg.from === 'string' && msg.from) {
        if (session.lockedPeerId) {
          if (msg.from === session.lockedPeerId && session.offerPayload && session.replyChannel) {
            hub.publish(session.replyChannel, session.offerPayload);
            republishAllLocalCandidates(session, hub, session.replyChannel, session.lockedPeerId);
          }
          return;
        }
        session.lockedPeerId = msg.from;
        session.replyChannel = channel;
        clearTimeout(state.idleTimer);
        state.idleTimer = null;
        setStatusPill('host-status-dot', 'host-status-text', '對方已加入，正在建立加密直連…', 'wait');

        try {
          const pc = createPeerConnection();
          attachQuickIceHandlers(
            pc,
            session,
            hub,
            () => session.replyChannel,
            () => session.lockedPeerId,
            seq,
            true,
          );
          const dc = pc.createDataChannel('lightsend', { ordered: true });
          attachDataChannel(dc);

          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          if (seq !== state.sessionSeq || pc !== state.pc || !pc.localDescription) return;

          const offerTok = await encodeSignal('offer', pc.localDescription.sdp, { skipPrune: true });
          if (seq !== state.sessionSeq) return;
          session.offerPayload = {
            t: 'offer',
            from: session.peerId,
            to: session.lockedPeerId,
            s: offerTok,
          };
          await hub.publish(channel, session.offerPayload);
          session.sdpSent = true;
          flushLocalCandidates(session, hub, () => session.replyChannel, () => session.lockedPeerId, seq);
          armIceWatchdog(session, seq, true);

          state.retryTimer = setTimeout(() => {
            if (seq !== state.sessionSeq || state.connected || session.answerHandled) return;
            hub.publish(channel, session.offerPayload);
            republishAllLocalCandidates(session, hub, channel, session.lockedPeerId);
          }, 2500);
        } catch (err) {
          if (seq !== state.sessionSeq) return;
          setPairError(err.message || '建立直連邀請失敗，請點「換一組」重試。');
          setStatusPill('host-status-dot', 'host-status-text', '握手失敗，請重試', 'error');
        }
        return;
      }

      if (
        msg.t === 'ice' &&
        session.lockedPeerId &&
        msg.from === session.lockedPeerId &&
        msg.to === session.peerId
      ) {
        handleIncomingIce(state.pc, session, msg.cands);
        return;
      }

      if (
        msg.t === 'answer' &&
        session.lockedPeerId &&
        msg.from === session.lockedPeerId &&
        msg.to === session.peerId &&
        typeof msg.s === 'string' &&
        !session.answerHandled
      ) {
        session.answerHandled = true;
        if (state.retryTimer) {
          clearTimeout(state.retryTimer);
          state.retryTimer = null;
        }
        try {
          if (!state.pc) return;
          const desc = await decodeSignal(msg.s);
          if (seq !== state.sessionSeq || desc.type !== 'answer' || !state.pc) return;
          await state.pc.setRemoteDescription(new RTCSessionDescription(desc));
          session.remoteDescSet = true;
          flushPendingRemoteCandidates(state.pc, session);
          setStatusPill('host-status-dot', 'host-status-text', '已找到對方，正在測試穿透路徑…', 'wait');
        } catch (err) {
          if (seq !== state.sessionSeq) return;
          session.answerHandled = false;
          setPairError(err.message || '套用對方配對資訊失敗，請點「換一組」重試。');
        }
      }
    },
  });
  state.signalHub = hub;
}

async function startQuickJoin({ code, secret }) {
  const normCode = normalizeRoomCode(code);
  if (!normCode) {
    setPairError('請輸入有效的 6 位英數配對碼（不含 0/O/1/I/L）。');
    return;
  }

  resetPairingSession();
  const seq = state.sessionSeq;
  setPairError('');
  state.role = 'receiver';

  if (typeof RTCPeerConnection !== 'function') {
    setPairError('此瀏覽器不支援 WebRTC，請改用新版 Chrome / Safari / Firefox。');
    return;
  }

  $('btn-join-room').disabled = true;
  $('join-status-pill').hidden = false;
  setStatusPill('join-status-dot', 'join-status-text', `正在連線至 ${formatRoomCode(normCode)}…`, 'wait');

  let channel;
  try {
    channel = secret ? await deriveQrChannel(normCode, secret) : await deriveCodeChannel(normCode);
  } catch (err) {
    if (seq !== state.sessionSeq) return;
    $('btn-join-room').disabled = false;
    $('join-status-pill').hidden = true;
    setPairError(err.message || '配對碼無效');
    return;
  }
  if (seq !== state.sessionSeq) return;

  const joinerId = generateId(8);
  const session = createTrickleSession(joinerId);
  let hostPeerId = '';

  const hub = new MultiBrokerHub({
    channels: [channel],
    onStatus: ({ readyCount, failedCount, totalCount, closed }) => {
      if (closed || seq !== state.sessionSeq || state.connected) return;
      if (readyCount === 0 && failedCount >= totalCount) {
        setStatusPill('join-status-dot', 'join-status-text', '正在重試配對節點…', 'wait');
      }
    },
    onEnvelope: async (msg, ch) => {
      if (seq !== state.sessionSeq || state.connected) return;

      if (msg.t === 'ice' && msg.to === session.peerId && (!hostPeerId || msg.from === hostPeerId)) {
        handleIncomingIce(state.pc, session, msg.cands);
        return;
      }

      if (msg.t !== 'offer' || msg.to !== session.peerId || typeof msg.s !== 'string') return;

      if (state.helloTimer) {
        clearInterval(state.helloTimer);
        state.helloTimer = null;
      }

      if (session.offerHandled) {
        if (session.answerPayload) {
          hub.publish(ch, session.answerPayload);
          republishAllLocalCandidates(session, hub, ch, hostPeerId);
        }
        return;
      }
      session.offerHandled = true;
      hostPeerId = msg.from || '';
      session.replyChannel = ch;
      setStatusPill('join-status-dot', 'join-status-text', '已找到對方，正在建立加密直連…', 'wait');

      try {
        const offerDesc = await decodeSignal(msg.s);
        if (seq !== state.sessionSeq || offerDesc.type !== 'offer') return;

        const pc = createPeerConnection();
        attachQuickIceHandlers(
          pc,
          session,
          hub,
          () => session.replyChannel,
          () => hostPeerId,
          seq,
          false,
        );
        pc.addEventListener('datachannel', (ev) => {
          if (pc !== state.pc) return;
          attachDataChannel(ev.channel);
        });

        await pc.setRemoteDescription(new RTCSessionDescription(offerDesc));
        session.remoteDescSet = true;
        flushPendingRemoteCandidates(pc, session);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (seq !== state.sessionSeq || pc !== state.pc || !pc.localDescription) return;

        const ansTok = await encodeSignal('answer', pc.localDescription.sdp, { skipPrune: true });
        if (seq !== state.sessionSeq) return;
        session.answerPayload = {
          t: 'answer',
          from: session.peerId,
          to: hostPeerId,
          s: ansTok,
        };
        await hub.publish(ch, session.answerPayload);
        session.sdpSent = true;
        flushLocalCandidates(session, hub, () => session.replyChannel, () => hostPeerId, seq);
        armIceWatchdog(session, seq, false);
        setStatusPill('join-status-dot', 'join-status-text', '已找到對方，正在測試穿透路徑…', 'wait');

        state.retryTimer = setTimeout(() => {
          if (seq !== state.sessionSeq || state.connected) return;
          hub.publish(ch, session.answerPayload);
          republishAllLocalCandidates(session, hub, ch, hostPeerId);
        }, 2500);
      } catch (err) {
        if (seq !== state.sessionSeq) return;
        session.offerHandled = false;
        $('btn-join-room').disabled = false;
        setStatusPill('join-status-dot', 'join-status-text', '握手失敗，請重試', 'error');
        setPairError(err.message || '建立加密直連失敗，請重試。');
      }
    },
  });
  state.signalHub = hub;

  try {
    await hub.waitReady(7000);
  } catch {
    if (seq !== state.sessionSeq) return;
    closeSignalHub();
    $('btn-join-room').disabled = false;
    $('join-status-pill').hidden = true;
    setPairError('無法連接免費公共配對節點，請檢查網絡或切換下方「純離線手動配對」。');
    return;
  }
  if (seq !== state.sessionSeq || state.connected) return;

  setStatusPill('join-status-dot', 'join-status-text', `已連上節點，正在呼叫 ${formatRoomCode(normCode)}…`, 'wait');

  let attempts = 0;
  const sendHello = () => {
    if (seq !== state.sessionSeq || state.connected || session.offerHandled) {
      if (state.helloTimer) {
        clearInterval(state.helloTimer);
        state.helloTimer = null;
      }
      return;
    }
    attempts += 1;
    hub.publish(channel, { t: 'hello', from: session.peerId });
    if (attempts >= JOIN_MAX_HELLOS) {
      clearInterval(state.helloTimer);
      state.helloTimer = null;
      setTimeout(() => {
        if (seq !== state.sessionSeq || state.connected || session.offerHandled) return;
        closeSignalHub();
        $('btn-join-room').disabled = false;
        $('join-status-pill').hidden = true;
        setPairError('找不到配對碼或已逾時，請確認雙方配對碼一致且發起端保持畫面開啟。');
      }, 2000);
    }
  };
  sendHello();
  state.helloTimer = setInterval(sendHello, JOIN_HELLO_INTERVAL_MS);
}

/* ================= OFFLINE OFFER / ANSWER FLOW (COMPACT c2.) ================= */

function buildInviteUrl(token) {
  const base = window.location.origin + window.location.pathname;
  return `${base}#o=${token}`;
}

async function handleCreateOffer() {
  const btn = $('btn-create-offer');
  btn.disabled = true;
  setPairError('');
  state.role = 'sender';

  try {
    if (typeof RTCPeerConnection !== 'function') {
      throw new Error('此瀏覽器不支援 WebRTC，請改用新版 Chrome / Safari / Firefox。');
    }
    const pc = createPeerConnection();
    const dc = pc.createDataChannel('lightsend', { ordered: true });
    attachDataChannel(dc);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForICE(pc);

    if (pc !== state.pc || !pc.localDescription) return;
    const token = await encodeSignal('offer', pc.localDescription.sdp, { compact: true });
    const inviteUrl = buildInviteUrl(token);

    renderQRSvg($('offer-qr'), inviteUrl);
    $('invite-url-display').value = inviteUrl;
    $('btn-copy-invite').dataset.inviteUrl = inviteUrl;
    $('btn-share-invite').hidden = !navigator.share;
    $('answer-input').value = '';
    $('offer-stage').hidden = false;
  } catch (err) {
    setPairError(err.message || '產生邀請碼失敗，請重試。');
    closePeer();
  } finally {
    btn.disabled = false;
  }
}

async function handleAcceptAnswer(rawInput) {
  setPairError('');
  if (!state.pc || state.role !== 'sender') {
    setPairError('請先產生邀請 QR Code。');
    return;
  }
  const token = extractSignalToken(rawInput, 'a');
  if (!token) {
    setPairError('無法辨識確認碼，請確認已完整複製對方嘅 a:c2... 或 a:z1... 確認碼。');
    return;
  }
  const btn = $('btn-accept-answer');
  btn.disabled = true;
  try {
    const desc = await decodeSignal(token);
    if (desc.type !== 'answer') {
      throw new Error('這不是接收端嘅確認碼，請掃描對方嘅確認 QR Code。');
    }
    await state.pc.setRemoteDescription(new RTCSessionDescription(desc));
    stopScanner();
    showToast('已套用確認碼，正在建立加密通道…');
  } catch (err) {
    setPairError(err.message || '確認碼套用失敗，請重新配對。');
  } finally {
    btn.disabled = false;
  }
}

async function createAnswerFromRaw(rawInput) {
  setPairError('');
  const token = extractSignalToken(rawInput, 'o');
  if (!token) {
    setPairError('無法辨識邀請連結或邀請碼，請確認已完整貼上 #o=c2... 或 #o=z1... 連結。');
    return;
  }

  const btn = $('btn-create-answer');
  btn.disabled = true;
  state.role = 'receiver';

  try {
    if (typeof RTCPeerConnection !== 'function') {
      throw new Error('此瀏覽器不支援 WebRTC，請改用新版 Chrome / Safari / Firefox。');
    }
    const offerDesc = await decodeSignal(token);
    if (offerDesc.type !== 'offer') {
      throw new Error('這不是傳送端嘅邀請碼，請確認掃描正確。');
    }

    const pc = createPeerConnection();
    pc.addEventListener('datachannel', (ev) => {
      if (pc !== state.pc) return;
      attachDataChannel(ev.channel);
    });

    await pc.setRemoteDescription(new RTCSessionDescription(offerDesc));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForICE(pc);

    if (pc !== state.pc || !pc.localDescription) return;
    const ansToken = await encodeSignal('answer', pc.localDescription.sdp, { compact: true });
    const ansCode = `a:${ansToken}`;

    renderQRSvg($('answer-qr'), ansCode);
    $('answer-code-display').value = ansCode;
    $('btn-copy-answer').dataset.answerCode = ansCode;
    $('answer-wait-text').textContent = '等待傳送端掃描或貼上確認碼…';
    $('answer-stage').hidden = false;
    stopScanner();
  } catch (err) {
    setPairError(err.message || '產生確認碼失敗，請重試。');
    closePeer();
  } finally {
    btn.disabled = false;
  }
}

/* ================= CAMERA QR SCANNER ================= */

function stopScanner() {
  state.scanner.active = false;
  if (state.scanner.rafId) {
    cancelAnimationFrame(state.scanner.rafId);
    state.scanner.rafId = 0;
  }
  if (state.scanner.stream) {
    for (const track of state.scanner.stream.getTracks()) {
      track.stop();
    }
    state.scanner.stream = null;
  }
  const video = $('scanner-video');
  video.srcObject = null;
  $('scanner-box').hidden = true;
}

async function startScanner(expectedKind) {
  stopScanner();
  setPairError('');

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    setPairError('目前瀏覽器或環境唔支援開啟鏡頭（需要 HTTPS 或 localhost），請直接輸入 6 位配對碼或貼上文字碼。');
    return;
  }
  if (typeof window.jsQR !== 'function') {
    setPairError('QR 解碼模組未載入，請直接輸入 6 位配對碼或貼上文字碼。');
    return;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
  } catch {
    setPairError('無法開啟相機（可能未授權或裝置冇鏡頭），請直接輸入 6 位配對碼或貼上文字碼。');
    return;
  }

  state.scanner.stream = stream;
  state.scanner.expectedKind = expectedKind;
  state.scanner.active = true;

  if (expectedKind === 'r') {
    $('scanner-title').textContent = '對準對方嘅「一掃即連 QR Code」';
  } else if (expectedKind === 'a') {
    $('scanner-title').textContent = '對準對方嘅「確認 QR Code」';
  } else {
    $('scanner-title').textContent = '對準傳送端嘅「離線邀請 QR Code」';
  }
  $('scanner-box').hidden = false;

  const video = $('scanner-video');
  video.srcObject = stream;
  await video.play().catch(() => {});

  const canvas = $('scanner-canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const scanFrame = () => {
    if (!state.scanner.active) return;
    if (video.readyState >= video.HAVE_ENOUGH_DATA && video.videoWidth > 0) {
      const w = Math.min(video.videoWidth, 640);
      const h = Math.round((video.videoHeight / video.videoWidth) * w);
      canvas.width = w;
      canvas.height = h;
      ctx.drawImage(video, 0, 0, w, h);
      const img = ctx.getImageData(0, 0, w, h);
      const code = window.jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
      if (code && code.data) {
        if (expectedKind === 'r') {
          const parsed = parseQuickLink(code.data);
          if (parsed && (code.data.includes('#r=') || code.data.trim().length <= 8)) {
            stopScanner();
            $('join-code-input').value = formatRoomCode(parsed.code);
            startQuickJoin(parsed);
            return;
          }
        } else {
          const token = extractSignalToken(code.data, expectedKind);
          if (token) {
            stopScanner();
            if (expectedKind === 'a') {
              $('answer-input').value = `a:${token}`;
              handleAcceptAnswer(`a:${token}`);
            } else {
              $('invite-input').value = code.data;
              createAnswerFromRaw(code.data);
            }
            return;
          }
        }
      }
    }
    state.scanner.rafId = requestAnimationFrame(scanFrame);
  };
  state.scanner.rafId = requestAnimationFrame(scanFrame);
}

/* ================= FULL-DUPLEX TRANSFER ================= */

function setLiveProgress(visible, label, pct) {
  const strip = $('live-progress');
  strip.hidden = !visible;
  if (!visible) return;
  $('live-progress-label').textContent = label;
  $('live-progress-pct').textContent = `${pct}%`;
  $('live-progress-bar').style.width = `${pct}%`;
}

function waitForDrain(dc) {
  if (dc.bufferedAmount <= HIGH_WATER_MARK) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      dc.removeEventListener('bufferedamountlow', finish);
      dc.removeEventListener('close', finish);
      resolve();
    };
    const timer = setTimeout(finish, 3000);
    dc.addEventListener('bufferedamountlow', finish);
    dc.addEventListener('close', finish);
  });
}

function enqueueSendText(text) {
  if (!text) return;
  state.sendQueue = state.sendQueue
    .then(async () => {
      const dc = state.dc;
      if (!dc || dc.readyState !== 'open') return;
      const id = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      dc.send(JSON.stringify({ type: 'text', id, text }));
      appendFeedText('sent', text);
    })
    .catch(() => {
      showToast('文字傳送失敗');
    });
}

function enqueueSendFile(file) {
  if (!file) return;
  if (file.size > MAX_HARD_FILE_BYTES) {
    showToast(`「${file.name}」超過 200 MB 上限`);
    return;
  }
  state.sendQueue = state.sendQueue
    .then(async () => {
      const dc = state.dc;
      if (!dc || dc.readyState !== 'open') return;
      const id = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const mime = file.type || 'application/octet-stream';
      dc.send(JSON.stringify({ type: 'file-start', id, name: file.name, size: file.size, mime }));

      let offset = 0;
      setLiveProgress(true, `傳送中：${file.name}`, 0);
      while (offset < file.size) {
        if (dc.readyState !== 'open') throw new Error('channel closed');
        await waitForDrain(dc);
        const end = Math.min(offset + CHUNK_SIZE, file.size);
        const buf = await file.slice(offset, end).arrayBuffer();
        dc.send(buf);
        offset = end;
        const pct = file.size > 0 ? Math.min(100, Math.round((offset / file.size) * 100)) : 100;
        setLiveProgress(true, `傳送中：${file.name}`, pct);
      }

      dc.send(JSON.stringify({ type: 'file-end', id }));
      setLiveProgress(false, '', 0);
      appendFeedFile('sent', file.name, file.size, null, '');
    })
    .catch(() => {
      setLiveProgress(false, '', 0);
      showToast(`「${file.name}」傳送中斷`);
    });
}

function handleIncomingMessage(data) {
  if (typeof data === 'string') {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg.type === 'text' && typeof msg.text === 'string') {
      appendFeedText('recv', msg.text);
      return;
    }
    if (msg.type === 'file-start') {
      state.rxFile = {
        name: String(msg.name || 'file'),
        size: Number(msg.size) || 0,
        mime: String(msg.mime || 'application/octet-stream'),
      };
      state.rxChunks = [];
      state.rxBytes = 0;
      setLiveProgress(true, `接收中：${state.rxFile.name}`, 0);
      return;
    }
    if (msg.type === 'file-end' && state.rxFile) {
      const { name, size, mime } = state.rxFile;
      const blob = new Blob(state.rxChunks, { type: mime });
      const url = URL.createObjectURL(blob);
      state.objectUrls.push(url);
      state.rxFile = null;
      state.rxChunks = [];
      state.rxBytes = 0;
      setLiveProgress(false, '', 0);
      appendFeedFile('recv', name, size || blob.size, url, mime);
      return;
    }
    return;
  }

  if (data instanceof ArrayBuffer && state.rxFile) {
    state.rxChunks.push(data);
    state.rxBytes += data.byteLength;
    const total = state.rxFile.size;
    const pct = total > 0 ? Math.min(100, Math.round((state.rxBytes / total) * 100)) : 100;
    setLiveProgress(true, `接收中：${state.rxFile.name}`, pct);
  }
}

function createFeedCard(dir) {
  $('feed-empty').hidden = true;
  const item = document.createElement('div');
  item.className = `feed-item ${dir === 'sent' ? 'is-sent' : 'is-recv'}`;

  const head = document.createElement('div');
  head.className = 'feed-item-head';
  const dirEl = document.createElement('span');
  dirEl.className = 'feed-dir';
  dirEl.textContent = dir === 'sent' ? '已傳送' : '已接收';
  const timeEl = document.createElement('span');
  timeEl.className = 'mono';
  timeEl.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  head.append(dirEl, timeEl);
  item.appendChild(head);

  const feed = $('transfer-feed');
  feed.prepend(item);
  return item;
}

function appendFeedText(dir, text) {
  const item = createFeedCard(dir);
  const pre = document.createElement('pre');
  pre.className = 'feed-text';
  pre.textContent = text;
  item.appendChild(pre);

  const actions = document.createElement('div');
  actions.className = 'feed-actions';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn btn-secondary btn-sm';
  copyBtn.textContent = '複製文字';
  copyBtn.addEventListener('click', () => copyText(text, '已複製文字'));
  actions.appendChild(copyBtn);
  item.appendChild(actions);
}

function appendFeedFile(dir, name, size, url, mime) {
  const item = createFeedCard(dir);
  const nameEl = document.createElement('p');
  nameEl.className = 'feed-file-name';
  nameEl.textContent = name;
  const metaEl = document.createElement('p');
  metaEl.className = 'feed-file-meta mono';
  metaEl.textContent = formatBytes(size);
  item.append(nameEl, metaEl);

  if (url) {
    const baseMime = mime.toLowerCase().split(';')[0].trim();
    if (SAFE_PREVIEW_MIMES.has(baseMime)) {
      const img = document.createElement('img');
      img.className = 'feed-preview';
      img.alt = name;
      img.src = url;
      item.appendChild(img);
    }
    const actions = document.createElement('div');
    actions.className = 'feed-actions';
    const dl = document.createElement('a');
    dl.className = 'btn btn-primary btn-sm';
    dl.href = url;
    dl.setAttribute('download', name);
    dl.textContent = '儲存檔案';
    actions.appendChild(dl);
    item.appendChild(actions);
  }
}

/* ================= EVENTS & BOOT ================= */

function bindDropzone(zoneId, inputId, handler) {
  const zone = $(zoneId);
  const input = $(inputId);
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', () => {
    handler(input.files);
    input.value = '';
  });
  ['dragenter', 'dragover'].forEach((ev) => {
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.add('is-drag');
    });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.remove('is-drag');
    });
  });
  zone.addEventListener('drop', (e) => {
    if (e.dataTransfer && e.dataTransfer.files) handler(e.dataTransfer.files);
  });
}

function submitJoinInput() {
  const raw = $('join-code-input').value;
  const parsed = parseQuickLink(raw);
  if (!parsed) {
    setPairError('請輸入有效的 6 位英數配對碼（不含 0/O/1/I/L）或完整 #r= 連結。');
    $('join-code-input').focus();
    return;
  }
  $('join-code-input').value = formatRoomCode(parsed.code);
  startQuickJoin(parsed);
}

function bindEvents() {
  // Quick mode tabs
  $('tab-quick-host').addEventListener('click', () => setQuickTab('host'));
  $('tab-quick-join').addEventListener('click', () => setQuickTab('join'));
  $('btn-switch-offline').addEventListener('click', () => setMode('offline'));
  $('btn-back-quick').addEventListener('click', () => setMode('quick'));

  // Quick Host actions
  const copyRoomCode = () => copyText($('btn-copy-room-code').dataset.code || '', '已複製 6 位配對碼');
  $('room-code-display').addEventListener('click', copyRoomCode);
  $('btn-copy-room-code').addEventListener('click', copyRoomCode);
  $('btn-copy-room-link').addEventListener('click', () => {
    copyText($('btn-copy-room-link').dataset.roomUrl || '', '已複製一掃即連網址');
  });
  $('btn-share-room').addEventListener('click', async () => {
    const url = $('btn-copy-room-link').dataset.roomUrl;
    const code = $('btn-copy-room-code').dataset.code;
    if (!url || !navigator.share) return;
    try {
      await navigator.share({ title: '輕傳 LightSend 直連邀請', text: `配對碼：${code}（點開即可端對端加密直傳）`, url });
    } catch {}
  });
  $('btn-refresh-room').addEventListener('click', startQuickHost);

  // Quick Join actions
  const joinInput = $('join-code-input');
  joinInput.addEventListener('input', () => {
    const v = joinInput.value;
    if (v.includes('#') || v.includes('://')) return;
    const stripped = v.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    const formatted = stripped.length > 3 ? `${stripped.slice(0, 3)}-${stripped.slice(3)}` : stripped;
    if (joinInput.value !== formatted) {
      joinInput.value = formatted;
    }
  });
  joinInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitJoinInput();
    }
  });
  $('btn-join-room').addEventListener('click', submitJoinInput);
  $('btn-scan-quick-qr').addEventListener('click', () => startScanner('r'));
  $('btn-cancel-join').addEventListener('click', () => {
    resetPairingSession();
    setPairError('');
  });

  // Offline mode tabs & actions
  $('tab-send').addEventListener('click', () => setOfflineTab('send'));
  $('tab-recv').addEventListener('click', () => setOfflineTab('recv'));

  bindDropzone('dropzone', 'file-input', addPreFiles);
  bindDropzone('live-dropzone', 'live-file-input', (files) => {
    for (const f of files) enqueueSendFile(f);
  });

  document.addEventListener('paste', (e) => {
    const activeTag = (document.activeElement && document.activeElement.tagName) || '';
    if (activeTag === 'TEXTAREA' || activeTag === 'INPUT') return;
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    const pasted = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) pasted.push(f);
      }
    }
    if (pasted.length === 0) return;
    e.preventDefault();
    if (state.connected) {
      for (const f of pasted) enqueueSendFile(f);
      showToast(`已開始傳送 ${pasted.length} 個貼上檔案`);
    } else {
      addPreFiles(pasted);
      showToast(`已加入 ${pasted.length} 個貼上檔案`);
    }
  });

  $('btn-create-offer').addEventListener('click', handleCreateOffer);
  $('btn-reset-offer').addEventListener('click', () => {
    closePeer();
    $('offer-stage').hidden = true;
    setPairError('');
  });
  $('btn-copy-invite').addEventListener('click', () => {
    copyText($('btn-copy-invite').dataset.inviteUrl || $('invite-url-display').value, '已複製邀請連結');
  });
  $('btn-share-invite').addEventListener('click', async () => {
    const url = $('btn-copy-invite').dataset.inviteUrl;
    if (!url || !navigator.share) return;
    try {
      await navigator.share({ title: '輕傳 LightSend 離線直連邀請', text: '點開連結產生精簡確認碼即可區網直傳', url });
    } catch {}
  });
  $('btn-scan-answer').addEventListener('click', () => startScanner('a'));
  $('btn-accept-answer').addEventListener('click', () => handleAcceptAnswer($('answer-input').value));

  $('btn-scan-invite').addEventListener('click', () => startScanner('o'));
  $('btn-create-answer').addEventListener('click', () => createAnswerFromRaw($('invite-input').value));
  $('btn-reset-answer').addEventListener('click', () => {
    closePeer();
    $('answer-stage').hidden = true;
    $('invite-input').value = '';
    setPairError('');
  });
  $('btn-copy-answer').addEventListener('click', () => {
    copyText($('btn-copy-answer').dataset.answerCode || $('answer-code-display').value, '已複製確認碼');
  });

  $('btn-stop-scan').addEventListener('click', stopScanner);
  $('btn-disconnect').addEventListener('click', () => {
    returnToPairing();
    showToast('已斷開連線');
  });

  $('btn-live-send-text').addEventListener('click', () => {
    const val = $('live-text-input').value;
    if (!val.trim()) return;
    $('live-text-input').value = '';
    enqueueSendText(val);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !state.connected && state.signalHub) {
      state.signalHub.reconnectIfNeeded();
    }
  });

  window.addEventListener('hashchange', () => {
    handleLocationHash();
  });

  window.addEventListener('pagehide', () => {
    closeSignalHub();
    closePeer();
    for (const u of state.objectUrls) URL.revokeObjectURL(u);
  });
}

function handleLocationHash() {
  const hash = window.location.hash || '';
  const quickParsed = parseQuickLink(hash);
  if (quickParsed && hash.includes('#r=')) {
    history.replaceState(null, '', window.location.pathname + window.location.search);
    if (state.connected) returnToPairing({ autoStart: false });
    setQuickTab('join', { autoStart: false });
    if (state.mode !== 'quick') setMode('quick');
    $('join-code-input').value = formatRoomCode(quickParsed.code);
    startQuickJoin(quickParsed);
    return true;
  }

  const offlineToken = extractSignalToken(hash, 'o');
  if (offlineToken) {
    const inviteUrl = buildInviteUrl(offlineToken);
    history.replaceState(null, '', window.location.pathname + window.location.search);
    if (state.connected) returnToPairing({ autoStart: false });
    setMode('offline');
    setOfflineTab('recv');
    $('invite-input').value = inviteUrl;
    createAnswerFromRaw(inviteUrl);
    return true;
  }

  return false;
}

function init() {
  if (isWeChat) {
    $('wechat-banner').hidden = false;
  }
  bindEvents();

  if (!handleLocationHash()) {
    startQuickHost();
  }
}

init();
