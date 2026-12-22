import { encodeSignal, decodeSignal, extractSignalToken } from './p2p-codec.mjs';

const STUN_SERVERS = [
  'stun:stun.qq.com:3478',
  'stun:stun.miwifi.com:3478',
  'stun:stun.chat.bilibili.com:3478',
];
const MAX_HARD_FILE_BYTES = 200 * 1024 * 1024;
const CHUNK_SIZE = 64 * 1024;
const HIGH_WATER_MARK = 1024 * 1024;
const LOW_WATER_MARK = 256 * 1024;
const SAFE_PREVIEW_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const SVG_NS = 'http://www.w3.org/2000/svg';

const $ = (id) => document.getElementById(id);
const isWeChat = /MicroMessenger/i.test(navigator.userAgent || '');

const state = {
  preFiles: [],
  pc: null,
  dc: null,
  role: '', // 'sender' | 'receiver'
  connected: false,
  sendQueue: Promise.resolve(),
  rxFile: null,
  rxChunks: [],
  rxBytes: 0,
  objectUrls: [],
  scanner: {
    stream: null,
    rafId: 0,
    expectedKind: '',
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

function setTab(which) {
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
}

/* ================= WEBRTC PEER & ICE ================= */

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

function createPeerConnection() {
  closePeer();
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: STUN_SERVERS }],
  });
  state.pc = pc;
  pc.addEventListener('connectionstatechange', () => {
    if (pc !== state.pc) return;
    if (pc.connectionState === 'connected') {
      updateConnectionBadge(pc);
    } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      if (state.connected) {
        showToast('直連已斷開');
        returnToPairing();
      }
    }
  });
  return pc;
}

function waitForICE(pc) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') {
      resolve();
      return;
    }
    let finished = false;
    let hostTimer = null;
    const absTimer = setTimeout(finish, 4000);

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
      if (!hostTimer && ev.candidate.candidate && ev.candidate.candidate.includes(' typ host')) {
        // On offline LANs STUN may time out; settle promptly after local host candidates arrive.
        hostTimer = setTimeout(finish, 2500);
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

function attachDataChannel(dc) {
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = LOW_WATER_MARK;
  state.dc = dc;

  dc.addEventListener('open', () => {
    if (dc !== state.dc) return;
    state.connected = true;
    stopScanner();
    $('view-pair').hidden = true;
    $('view-connected').hidden = false;
    setPairError('');
    if (state.pc) updateConnectionBadge(state.pc);
    showToast('已建立端對端加密直連');

    // Auto-send anything staged before pairing.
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

function returnToPairing() {
  closePeer();
  $('view-connected').hidden = true;
  $('view-pair').hidden = false;
  $('offer-stage').hidden = true;
  $('answer-stage').hidden = true;
  $('live-progress').hidden = true;
  $('answer-input').value = '';
  $('invite-input').value = '';
  $('conn-badge').textContent = '點對點直連';
  for (const u of state.objectUrls) URL.revokeObjectURL(u);
  state.objectUrls = [];
  $('transfer-feed').textContent = '';
  $('feed-empty').hidden = false;
}

/* ================= OFFER / ANSWER FLOW ================= */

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
    const dc = pc.createDataChannel('qingchuan', { ordered: true });
    attachDataChannel(dc);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForICE(pc);

    if (pc !== state.pc || !pc.localDescription) return;
    const token = await encodeSignal('offer', pc.localDescription.sdp);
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
    setPairError('無法辨識確認碼，請確認已完整複製對方嘅 a:z1... 確認碼或對準確認 QR。');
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
    setPairError('無法辨識邀請連結或邀請碼，請確認已完整貼上 #o=z1... 連結或掃描邀請 QR。');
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
    const ansToken = await encodeSignal('answer', pc.localDescription.sdp);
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
    setPairError('目前瀏覽器或環境唔支援開啟鏡頭（需要 HTTPS 或 localhost），請直接複製貼上文字碼配對。');
    return;
  }
  if (typeof window.jsQR !== 'function') {
    setPairError('QR 解碼模組未載入，請直接複製貼上文字碼配對。');
    return;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
  } catch {
    setPairError('無法開啟相機（可能未授權或裝置冇鏡頭），請直接貼上文字碼配對。');
    return;
  }

  state.scanner.stream = stream;
  state.scanner.expectedKind = expectedKind;
  state.scanner.active = true;

  $('scanner-title').textContent = expectedKind === 'a' ? '對準對方嘅「確認 QR Code」' : '對準傳送端嘅「邀請 QR Code」';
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

function bindEvents() {
  $('tab-send').addEventListener('click', () => setTab('send'));
  $('tab-recv').addEventListener('click', () => setTab('recv'));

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
      await navigator.share({ title: '輕傳直連邀請', text: '點開連結產生確認碼即可區網直傳', url });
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

  window.addEventListener('pagehide', () => {
    closePeer();
    for (const u of state.objectUrls) URL.revokeObjectURL(u);
  });
}

function init() {
  if (isWeChat) {
    $('wechat-banner').hidden = false;
  }
  bindEvents();

  const hashToken = extractSignalToken(window.location.hash, 'o');
  if (hashToken) {
    const inviteUrl = buildInviteUrl(hashToken);
    history.replaceState(null, '', window.location.pathname + window.location.search);
    setTab('recv');
    $('invite-input').value = inviteUrl;
    createAnswerFromRaw(inviteUrl);
  }
}

init();
