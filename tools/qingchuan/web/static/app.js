(() => {
  'use strict';

  const P2P_CHUNK_SIZE = 64 * 1024;
  const P2P_HIGH_WATER = 1024 * 1024;
  const P2P_LOW_WATER = 256 * 1024;
  const P2P_CONNECT_TIMEOUT_MS = 8000;

  const state = {
    info: {
      maxFileBytes: 100 * 1024 * 1024,
      maxTextBytes: 1024 * 1024,
      chunkSize: 2 * 1024 * 1024,
      defaultTtlMinutes: 10,
      maxFilesPerTransfer: 50,
      stunServers: [],
      lanUrls: [],
    },
    kind: 'file',      // 'file' | 'text'
    mode: 'relay',     // 'relay' | 'p2p'
    files: [],
    uploadAbort: null,
    activeUploadId: null,
    ticket: null,      // relay ticket or p2p room info
    countdownTimer: null,
    pendingLookupCode: '',
    pendingLookupChannel: '',
    p2pSender: null,
    p2pReceiver: null,
    p2pObjectUrls: [],
    toastTimer: null,
  };

  const $ = (id) => document.getElementById(id);
  const isWeChat = /MicroMessenger/i.test(navigator.userAgent || '');

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 2400);
  }

  function formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let v = bytes;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v >= 10 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
  }

  function extractCode(raw) {
    const s = (raw || '').trim();
    if (!s) return '';
    const matchPath = s.match(/\/s\/(\d{6})(?:\b|\/|\?|#)/);
    if (matchPath) return matchPath[1];
    const matchQuery = s.match(/[?&]code=(\d{6})(?:\b|&|#)/);
    if (matchQuery) return matchQuery[1];
    const digits = s.replace(/\D/g, '');
    return digits.length === 6 ? digits : '';
  }

  async function apiJSON(url, opts = {}) {
    const res = await fetch(url, opts);
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `請求失敗 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function copyText(text, label) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        showToast(label || '已複製到剪貼簿');
        return;
      } catch (_) {}
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(label || '已複製到剪貼簿');
    } catch (_) {
      showToast('請長按內容手動複製');
    } finally {
      document.body.removeChild(ta);
    }
  }

  function setActiveTab(tab) {
    const sendActive = tab === 'send';
    $('tab-send').classList.toggle('is-active', sendActive);
    $('tab-send').setAttribute('aria-selected', String(sendActive));
    $('panel-send').hidden = !sendActive;

    $('tab-receive').classList.toggle('is-active', !sendActive);
    $('tab-receive').setAttribute('aria-selected', String(!sendActive));
    $('panel-receive').hidden = sendActive;
  }

  function setKind(kind) {
    state.kind = kind;
    $('kind-file').classList.toggle('is-active', kind === 'file');
    $('kind-text').classList.toggle('is-active', kind === 'text');
    $('file-area').hidden = kind !== 'file';
    $('text-area').hidden = kind !== 'text';
    setSendError('');
  }

  function setMode(mode) {
    state.mode = mode;
    const isP2P = mode === 'p2p';
    $('mode-relay').classList.toggle('is-active', !isP2P);
    $('mode-p2p').classList.toggle('is-active', isP2P);
    $('btn-send').classList.toggle('is-p2p', isP2P);
    $('btn-send').textContent = isP2P ? '建立直連房間' : '產生取件碼';
    $('burn-row').hidden = isP2P;
    $('mode-hint').textContent = isP2P
      ? '同 Wi-Fi 點對點直傳、不佔伺服器空間；傳送期間請保持此頁開啟。'
      : '分片上傳後產生取件碼，傳完可放心鎖屏或切換 App，支援斷點續傳。';
    setSendError('');
  }

  function setSendError(msg) {
    const el = $('send-error');
    el.textContent = msg;
    el.hidden = !msg;
  }

  function setReceiveError(msg) {
    const el = $('receive-error');
    el.textContent = msg;
    el.hidden = !msg;
  }

  function renderFileList() {
    const list = $('file-list');
    const summary = $('file-summary');
    list.textContent = '';

    if (state.files.length === 0) {
      list.hidden = true;
      summary.hidden = true;
      return;
    }

    let total = 0;
    state.files.forEach((f, idx) => {
      total += f.size;
      const li = document.createElement('li');
      li.className = 'file-item';

      const main = document.createElement('div');
      main.className = 'file-item-main';
      const nameEl = document.createElement('div');
      nameEl.className = 'file-item-name';
      nameEl.textContent = f.name;
      const sizeEl = document.createElement('div');
      sizeEl.className = 'file-item-size mono';
      sizeEl.textContent = formatBytes(f.size);
      main.appendChild(nameEl);
      main.appendChild(sizeEl);

      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'file-remove';
      rm.setAttribute('aria-label', `移除 ${f.name}`);
      rm.textContent = '×';
      rm.addEventListener('click', () => {
        state.files.splice(idx, 1);
        renderFileList();
      });

      li.appendChild(main);
      li.appendChild(rm);
      list.appendChild(li);
    });

    list.hidden = false;
    summary.hidden = false;
    const hint = state.files.length > 1 ? '（將自動打包 ZIP）' : '';
    $('file-summary-text').textContent = `已選 ${state.files.length} 個檔案 · 共 ${formatBytes(total)}${hint}`;
  }

  function addFiles(fileList) {
    if (!fileList || fileList.length === 0) return;
    setSendError('');
    for (const f of fileList) {
      if (state.files.length >= state.info.maxFilesPerTransfer) {
        setSendError(`單次最多只能傳送 ${state.info.maxFilesPerTransfer} 個檔案`);
        break;
      }
      state.files.push(f);
    }
    const total = state.files.reduce((sum, f) => sum + f.size, 0);
    if (total > state.info.maxFileBytes) {
      setSendError(`總大小超過上限（${formatBytes(state.info.maxFileBytes)}），請移除部分檔案`);
    }
    renderFileList();
  }

  function updateTextCount() {
    const val = $('text-input').value;
    const bytes = new TextEncoder().encode(val).length;
    $('text-count').textContent = `${val.length} 字元（${formatBytes(bytes)}）`;
  }

  function stopCountdown() {
    if (state.countdownTimer) {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
    }
  }

  function startCountdown(expiresAtISO) {
    stopCountdown();
    const targetMs = new Date(expiresAtISO).getTime();
    const el = $('ticket-countdown');
    const tick = () => {
      const rem = Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
      const m = Math.floor(rem / 60);
      const s = rem % 60;
      el.textContent = rem > 0
        ? `剩餘 ${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : '已過期';
      if (rem === 0) stopCountdown();
    };
    tick();
    state.countdownTimer = setInterval(tick, 1000);
  }

  function currentShareUrl() {
    if (!state.ticket) return '';
    const lanSel = $('lan-select');
    if (!$('lan-selector').hidden && lanSel.value !== '') {
      const base = state.info.lanUrls[Number(lanSel.value)];
      if (base) return `${base}/s/${state.ticket.code}`;
    }
    return state.ticket.shareUrl;
  }

  function updateTicketQR() {
    if (!state.ticket) return;
    const lanSel = $('lan-select');
    const suffix = (!$('lan-selector').hidden && lanSel.value !== '') ? `?lan=${encodeURIComponent(lanSel.value)}` : '';
    $('ticket-qr').src = `/api/qr/${state.ticket.code}${suffix}`;
  }

  function showShareTicket(ticket, channel) {
    state.ticket = { ...ticket, channel };
    $('send-compose').hidden = true;
    $('upload-progress').hidden = true;
    $('share-ticket').hidden = false;

    const isP2P = channel === 'p2p';
    const tag = $('ticket-channel-tag');
    tag.textContent = isP2P ? '區網直連' : '跨網快傳';
    tag.classList.toggle('is-p2p', isP2P);

    $('ticket-code').textContent = ticket.code;

    const infoParts = [];
    if (ticket.kind === 'text' || (isP2P && state.kind === 'text')) {
      infoParts.push('文字內容');
    } else if (ticket.fileName) {
      infoParts.push(ticket.fileName);
      if (typeof ticket.size === 'number') infoParts.push(formatBytes(ticket.size));
    } else if (isP2P && state.files.length > 0) {
      const total = state.files.reduce((s, f) => s + f.size, 0);
      infoParts.push(`${state.files.length} 個檔案 · ${formatBytes(total)}`);
    }
    if (ticket.hasPin) infoParts.push('已設密碼');
    if (ticket.burnAfterRead) infoParts.push('閱後即焚');
    $('ticket-file-info').textContent = infoParts.join(' · ');

    // LAN URL selector when running locally (loopback)
    const lanWrap = $('lan-selector');
    const lanSel = $('lan-select');
    if (state.info.lanUrls && state.info.lanUrls.length > 0) {
      lanSel.textContent = '';
      state.info.lanUrls.forEach((u, i) => {
        const opt = document.createElement('option');
        opt.value = String(i);
        opt.textContent = u;
        lanSel.appendChild(opt);
      });
      lanWrap.hidden = false;
    } else {
      lanWrap.hidden = true;
    }
    updateTicketQR();
    startCountdown(ticket.expiresAt);

    $('btn-native-share').hidden = !navigator.share;
    $('p2p-sender-status').hidden = !isP2P;
    if (isP2P) {
      $('p2p-sender-text').textContent = '等待接收端掃碼或輸入取件碼…（請勿關閉此頁）';
      $('p2p-send-track').hidden = true;
      $('btn-p2p-fallback').hidden = true;
    }
  }

  function resetSendView() {
    stopCountdown();
    cleanupP2PSender();
    state.ticket = null;
    $('share-ticket').hidden = true;
    $('upload-progress').hidden = true;
    $('send-compose').hidden = false;
    $('btn-send').disabled = false;
    setSendError('');
  }

  async function sendRelayText() {
    const text = $('text-input').value;
    if (!text.trim()) {
      setSendError('請先輸入要傳送的文字內容');
      return;
    }
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > state.info.maxTextBytes) {
      setSendError(`文字超過上限（${formatBytes(state.info.maxTextBytes)}）`);
      return;
    }
    const pin = $('pin-input').value.trim();
    const ttlMinutes = Number($('ttl-select').value);
    const burnAfterRead = $('burn-toggle').checked;

    $('btn-send').disabled = true;
    setSendError('');
    try {
      const ticket = await apiJSON('/api/uploads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'text', text, pin, ttlMinutes, burnAfterRead }),
      });
      showShareTicket(ticket, 'relay');
    } catch (err) {
      setSendError(err.message);
    } finally {
      $('btn-send').disabled = false;
    }
  }

  async function sendRelayFiles(overrideOptions) {
    if (state.files.length === 0) {
      setSendError('請先選擇要傳送的檔案');
      return null;
    }
    const totalSize = state.files.reduce((sum, f) => sum + f.size, 0);
    if (totalSize > state.info.maxFileBytes) {
      setSendError(`檔案總大小超過上限（${formatBytes(state.info.maxFileBytes)}）`);
      return null;
    }

    const pin = overrideOptions ? overrideOptions.pin : $('pin-input').value.trim();
    const ttlMinutes = overrideOptions ? overrideOptions.ttlMinutes : Number($('ttl-select').value);
    const burnAfterRead = overrideOptions ? overrideOptions.burnAfterRead : $('burn-toggle').checked;

    const controller = new AbortController();
    state.uploadAbort = controller;
    state.activeUploadId = null;

    $('send-compose').hidden = true;
    $('share-ticket').hidden = true;
    $('upload-progress').hidden = false;
    $('progress-title').textContent = '正在上傳…';
    $('progress-percent').textContent = '0%';
    $('progress-bar').style.width = '0%';
    $('progress-track').setAttribute('aria-valuenow', '0');
    $('progress-meta').textContent = '建立上傳通道…';
    setSendError('');

    const startedAt = Date.now();
    try {
      const init = await apiJSON('/api/uploads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'file',
          files: state.files.map((f) => ({ name: f.name, size: f.size })),
          pin,
          ttlMinutes,
          burnAfterRead,
        }),
        signal: controller.signal,
      });

      const uploadId = init.uploadId;
      const chunkSize = init.chunkSize || state.info.chunkSize;
      state.activeUploadId = uploadId;

      let uploaded = 0;
      for (let fi = 0; fi < state.files.length; fi++) {
        const file = state.files[fi];
        if (file.size === 0) continue;
        const totalChunks = Math.ceil(file.size / chunkSize);
        for (let ci = 0; ci < totalChunks; ci++) {
          const start = ci * chunkSize;
          const end = Math.min(start + chunkSize, file.size);
          const blob = file.slice(start, end);

          let attempt = 0;
          while (true) {
            try {
              const res = await fetch(
                `/api/uploads/${encodeURIComponent(uploadId)}/chunks?fileIndex=${fi}&chunkIndex=${ci}`,
                {
                  method: 'PUT',
                  body: blob,
                  signal: controller.signal,
                }
              );
              if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData.error || `分片上傳失敗 (${res.status})`);
              }
              break;
            } catch (err) {
              if (controller.signal.aborted) throw err;
              attempt++;
              if (attempt >= 3) throw err;
              await new Promise((r) => setTimeout(r, 400 * attempt));
            }
          }

          uploaded += end - start;
          const pct = totalSize > 0 ? Math.min(100, Math.round((uploaded / totalSize) * 100)) : 100;
          const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
          const speed = uploaded / elapsedSec;
          $('progress-percent').textContent = `${pct}%`;
          $('progress-bar').style.width = `${pct}%`;
          $('progress-track').setAttribute('aria-valuenow', String(pct));
          $('progress-meta').textContent = `${formatBytes(uploaded)} / ${formatBytes(totalSize)} · ${formatBytes(speed)}/s`;
        }
      }

      $('progress-title').textContent = state.files.length > 1 ? '正在打包 ZIP…' : '正在產生取件碼…';
      const ticket = await apiJSON(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, {
        method: 'POST',
        signal: controller.signal,
      });
      state.activeUploadId = null;
      state.uploadAbort = null;
      showShareTicket(ticket, 'relay');
      return ticket;
    } catch (err) {
      if (state.activeUploadId) {
        fetch(`/api/uploads/${encodeURIComponent(state.activeUploadId)}`, { method: 'DELETE' }).catch(() => {});
        state.activeUploadId = null;
      }
      state.uploadAbort = null;
      $('upload-progress').hidden = true;
      $('send-compose').hidden = false;
      if (!controller.signal.aborted) {
        setSendError(err.message || '上傳失敗，請重試');
      } else {
        showToast('已取消上傳');
      }
      return null;
    }
  }

  /* ================= P2P WEBRTC ================= */

  function cleanupP2PSender() {
    const s = state.p2pSender;
    if (!s) return;
    clearTimeout(s.fallbackTimer);
    if (s.es) s.es.close();
    if (s.dc) s.dc.close();
    if (s.pc) s.pc.close();
    if (s.closeRemote && s.code && s.token) {
      fetch(`/api/p2p/rooms/${s.code}`, {
        method: 'DELETE',
        headers: { 'X-Sender-Token': s.token },
      }).catch(() => {});
    }
    state.p2pSender = null;
  }

  function cleanupP2PReceiver() {
    const r = state.p2pReceiver;
    if (r) {
      clearTimeout(r.fallbackTimer);
      if (r.es) r.es.close();
      if (r.dc) r.dc.close();
      if (r.pc) r.pc.close();
      state.p2pReceiver = null;
    }
  }

  function clearP2PObjectUrls() {
    for (const u of state.p2pObjectUrls) {
      URL.revokeObjectURL(u);
    }
    state.p2pObjectUrls = [];
  }

  function makeRTCConfig(stunServers) {
    const urls = (stunServers && stunServers.length > 0) ? stunServers : state.info.stunServers;
    return {
      iceServers: urls && urls.length > 0 ? [{ urls }] : [],
    };
  }

  async function sendSignal(code, role, token, type, payload) {
    await fetch(`/api/p2p/rooms/${code}/signal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, token, type, payload }),
    }).catch(() => {});
  }

  async function waitForBufferDrain(dc) {
    if (dc.bufferedAmount <= P2P_HIGH_WATER) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        dc.removeEventListener('bufferedamountlow', finish);
        dc.removeEventListener('close', finish);
        resolve();
      };
      dc.addEventListener('bufferedamountlow', finish);
      dc.addEventListener('close', finish);
      setTimeout(finish, 3000);
    });
  }

  async function startP2PSender() {
    if (state.kind === 'file' && state.files.length === 0) {
      setSendError('請先選擇要傳送的檔案');
      return;
    }
    if (state.kind === 'text' && !$('text-input').value.trim()) {
      setSendError('請先輸入要傳送的文字內容');
      return;
    }
    const pin = $('pin-input').value.trim();
    const ttlMinutes = Number($('ttl-select').value);

    $('btn-send').disabled = true;
    setSendError('');
    try {
      const room = await apiJSON('/api/p2p/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin, ttlMinutes }),
      });
      showShareTicket({ ...room, kind: state.kind }, 'p2p');

      const s = {
        code: room.code,
        token: room.senderToken,
        pin,
        ttlMinutes,
        stunServers: room.stunServers,
        es: null,
        pc: null,
        dc: null,
        pendingIce: [],
        fallbackTimer: null,
        closeRemote: true,
        connected: false,
      };
      state.p2pSender = s;

      const es = new EventSource(
        `/api/p2p/rooms/${room.code}/events?role=sender&token=${encodeURIComponent(room.senderToken)}`
      );
      s.es = es;

      es.addEventListener('peer-joined', () => startSenderPeerConnection(s));
      es.addEventListener('answer', async (ev) => {
        if (!s.pc) return;
        try {
          const data = JSON.parse(ev.data);
          await s.pc.setRemoteDescription(new RTCSessionDescription(data));
          for (const c of s.pendingIce.splice(0)) {
            await s.pc.addIceCandidate(c).catch(() => {});
          }
        } catch (_) {}
      });
      es.addEventListener('ice', async (ev) => {
        if (!s.pc) return;
        try {
          const cand = JSON.parse(ev.data);
          if (s.pc.remoteDescription) {
            await s.pc.addIceCandidate(cand).catch(() => {});
          } else {
            s.pendingIce.push(cand);
          }
        } catch (_) {}
      });
      es.addEventListener('fallback', () => {
        $('btn-p2p-fallback').hidden = false;
        $('p2p-sender-text').textContent = '對方網路較難直連，建議點擊下方改用跨網快傳。';
      });
      es.addEventListener('room-closed', () => {
        s.closeRemote = false;
        cleanupP2PSender();
      });
    } catch (err) {
      setSendError(err.message);
    } finally {
      $('btn-send').disabled = false;
    }
  }

  async function startSenderPeerConnection(s) {
    if (s.pc) {
      s.pc.close();
      s.pc = null;
      s.dc = null;
      s.pendingIce = [];
    }
    clearTimeout(s.fallbackTimer);
    $('p2p-sender-text').textContent = '偵測到接收端，正在建立直連通道…';
    s.fallbackTimer = setTimeout(() => {
      if (!s.connected && state.p2pSender === s) {
        $('btn-p2p-fallback').hidden = false;
        $('p2p-sender-text').textContent = '直連耗時較長，可一鍵切換為跨網快傳。';
      }
    }, P2P_CONNECT_TIMEOUT_MS);

    const pc = new RTCPeerConnection(makeRTCConfig(s.stunServers));
    s.pc = pc;

    pc.addEventListener('icecandidate', (ev) => {
      if (ev.candidate) {
        sendSignal(s.code, 'sender', s.token, 'ice', ev.candidate);
      }
    });
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed' && state.p2pSender === s) {
        $('btn-p2p-fallback').hidden = false;
        $('p2p-sender-text').textContent = 'P2P 連線失敗，請點擊下方切換為跨網快傳。';
      }
    });

    const dc = pc.createDataChannel('qingchuan', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = P2P_LOW_WATER;
    s.dc = dc;

    dc.addEventListener('open', async () => {
      s.connected = true;
      clearTimeout(s.fallbackTimer);
      $('btn-p2p-fallback').hidden = true;
      try {
        await streamOverDataChannel(dc);
      } catch (err) {
        $('p2p-sender-text').textContent = '直連傳輸中斷，可改用跨網快傳重試。';
        $('btn-p2p-fallback').hidden = false;
      }
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await sendSignal(s.code, 'sender', s.token, 'offer', pc.localDescription);
  }

  async function streamOverDataChannel(dc) {
    if (state.kind === 'text') {
      $('p2p-sender-text').textContent = '正在直連傳送文字…';
      dc.send(JSON.stringify({ type: 'text', text: $('text-input').value }));
      $('p2p-sender-text').textContent = '文字已透過直連傳送完成。';
      return;
    }

    const total = state.files.reduce((sum, f) => sum + f.size, 0);
    let sent = 0;
    $('p2p-send-track').hidden = false;
    $('p2p-send-bar').style.width = '0%';
    $('p2p-sender-text').textContent = '已連線，正在高速直傳…';

    dc.send(JSON.stringify({
      type: 'files',
      count: state.files.length,
      files: state.files.map((f) => ({ name: f.name, size: f.size, mime: f.type || 'application/octet-stream' })),
    }));

    for (let i = 0; i < state.files.length; i++) {
      const file = state.files[i];
      dc.send(JSON.stringify({
        type: 'file-start',
        index: i,
        name: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
      }));

      let offset = 0;
      while (offset < file.size) {
        if (dc.readyState !== 'open') throw new Error('channel closed');
        await waitForBufferDrain(dc);
        const end = Math.min(offset + P2P_CHUNK_SIZE, file.size);
        const buf = await file.slice(offset, end).arrayBuffer();
        dc.send(buf);
        offset = end;
        sent += buf.byteLength;
        const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 100;
        $('p2p-send-bar').style.width = `${pct}%`;
        $('p2p-sender-text').textContent = `直連傳送中 ${pct}%（${formatBytes(sent)} / ${formatBytes(total)}）`;
      }
      dc.send(JSON.stringify({ type: 'file-end', index: i }));
    }

    dc.send(JSON.stringify({ type: 'done' }));
    $('p2p-send-bar').style.width = '100%';
    $('p2p-sender-text').textContent = '直連傳送完成，接收端已收到檔案。';
  }

  async function fallbackSenderToRelay() {
    const s = state.p2pSender;
    if (!s) return;
    const saved = { code: s.code, token: s.token, pin: s.pin, ttlMinutes: s.ttlMinutes };
    $('btn-p2p-fallback').disabled = true;

    let ticket = null;
    if (state.kind === 'text') {
      try {
        ticket = await apiJSON('/api/uploads', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'text',
            text: $('text-input').value,
            pin: saved.pin,
            ttlMinutes: saved.ttlMinutes,
            burnAfterRead: false,
          }),
        });
      } catch (err) {
        showToast(err.message);
        $('btn-p2p-fallback').disabled = false;
        return;
      }
    } else {
      ticket = await sendRelayFiles({ pin: saved.pin, ttlMinutes: saved.ttlMinutes, burnAfterRead: false });
    }

    if (ticket) {
      await sendSignal(saved.code, 'sender', saved.token, 'fallback', { code: ticket.code });
      cleanupP2PSender();
      if (state.kind === 'text') showShareTicket(ticket, 'relay');
      showToast('已自動切換為跨網快傳');
    }
    $('btn-p2p-fallback').disabled = false;
  }

  /* ================= RECEIVE ================= */

  function resetReceivePanels() {
    setReceiveError('');
    $('pin-prompt').hidden = true;
    $('relay-card').hidden = true;
    $('relay-file-view').hidden = true;
    $('relay-text-view').hidden = true;
    $('preview-wrap').hidden = true;
    $('p2p-receive-card').hidden = true;
    $('p2p-recv-track').hidden = true;
    $('p2p-recv-files').hidden = true;
    $('p2p-recv-files').textContent = '';
    $('p2p-recv-text-wrap').hidden = true;
    $('btn-p2p-recv-fallback').hidden = true;
    cleanupP2PReceiver();
    clearP2PObjectUrls();
  }

  async function lookupCode(raw) {
    const code = extractCode(raw);
    if (!code) {
      setReceiveError('請輸入正確的 6 位數字取件碼或分享連結');
      return;
    }
    $('code-input').value = code;
    resetReceivePanels();
    $('btn-lookup').disabled = true;

    try {
      const meta = await apiJSON(`/api/transfers/${code}`);
      state.pendingLookupCode = code;
      state.pendingLookupChannel = meta.channel;

      if (meta.requiresPin) {
        $('pin-verify-input').value = '';
        $('pin-prompt').hidden = false;
        $('pin-verify-input').focus();
        return;
      }

      if (meta.channel === 'p2p') {
        await joinP2PRoom(code, '');
      } else {
        await claimRelay(code, '');
      }
    } catch (err) {
      setReceiveError(err.message);
    } finally {
      $('btn-lookup').disabled = false;
    }
  }

  async function claimRelay(code, pin) {
    const data = await apiJSON(`/api/transfers/${code}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });

    $('pin-prompt').hidden = true;
    $('relay-card').hidden = false;
    $('recv-burn-flag').hidden = !data.burnAfterRead;

    if (data.kind === 'text') {
      $('relay-text-view').hidden = false;
      $('recv-text-content').textContent = data.text;
      return;
    }

    $('relay-file-view').hidden = false;
    $('recv-file-name').textContent = data.fileName;
    const countLabel = data.fileCount > 1 ? ` · 共 ${data.fileCount} 個檔案（ZIP）` : '';
    $('recv-file-meta').textContent = `${formatBytes(data.size)}${countLabel}`;

    const dlBtn = $('btn-download');
    dlBtn.href = data.downloadUrl;
    dlBtn.setAttribute('download', data.fileName);
    $('recv-burn-note').hidden = !data.burnAfterRead;

    if (data.canPreviewImage && data.previewUrl) {
      $('preview-image').src = data.previewUrl;
      $('preview-wrap').hidden = false;
    }
  }

  async function joinP2PRoom(code, pin) {
    const joined = await apiJSON(`/api/p2p/rooms/${code}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });

    $('pin-prompt').hidden = true;
    $('p2p-receive-card').hidden = false;
    $('p2p-recv-state').textContent = '連線中';
    $('p2p-recv-status').textContent = '正在與傳送端建立點對點通道…';

    const r = {
      code,
      token: joined.receiverToken,
      stunServers: joined.stunServers,
      es: null,
      pc: null,
      dc: null,
      pendingIce: [],
      connected: false,
      fallbackTimer: null,
      totalExpected: 0,
      receivedTotal: 0,
      curFile: null,
      curChunks: [],
    };
    state.p2pReceiver = r;

    r.fallbackTimer = setTimeout(() => {
      if (!r.connected && state.p2pReceiver === r) {
        $('btn-p2p-recv-fallback').hidden = false;
        $('p2p-recv-status').textContent = '直連耗時較長，可通知對方切換為跨網快傳。';
      }
    }, P2P_CONNECT_TIMEOUT_MS);

    const es = new EventSource(
      `/api/p2p/rooms/${code}/events?role=receiver&token=${encodeURIComponent(joined.receiverToken)}`
    );
    r.es = es;

    es.addEventListener('offer', async (ev) => {
      try {
        const offer = JSON.parse(ev.data);
        await handleIncomingOffer(r, offer);
      } catch (_) {
        $('p2p-recv-status').textContent = '直連協商失敗，請重試或通知對方改用跨網快傳。';
        $('btn-p2p-recv-fallback').hidden = false;
      }
    });
    es.addEventListener('ice', async (ev) => {
      if (!r.pc) return;
      try {
        const cand = JSON.parse(ev.data);
        if (r.pc.remoteDescription) {
          await r.pc.addIceCandidate(cand).catch(() => {});
        } else {
          r.pendingIce.push(cand);
        }
      } catch (_) {}
    });
    es.addEventListener('fallback', async (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        if (data.code) {
          showToast('傳送端已切換為跨網快傳，正在自動接收…');
          await lookupCode(data.code);
          return;
        }
      } catch (_) {}
      $('p2p-recv-status').textContent = '傳送端已切換通道，請使用新取件碼接收。';
    });
    es.addEventListener('room-closed', () => {
      if (!r.connected) {
        $('p2p-recv-state').textContent = '已關閉';
        $('p2p-recv-status').textContent = '傳送端已關閉此直連房間。';
      }
      cleanupP2PReceiver();
    });
  }

  async function handleIncomingOffer(r, offer) {
    if (r.pc) {
      r.pc.close();
      r.pc = null;
      r.pendingIce = [];
    }
    const pc = new RTCPeerConnection(makeRTCConfig(r.stunServers));
    r.pc = pc;

    pc.addEventListener('icecandidate', (ev) => {
      if (ev.candidate) {
        sendSignal(r.code, 'receiver', r.token, 'ice', ev.candidate);
      }
    });
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed' && state.p2pReceiver === r) {
        $('p2p-recv-state').textContent = '連線失敗';
        $('btn-p2p-recv-fallback').hidden = false;
      }
    });
    pc.addEventListener('datachannel', (ev) => {
      const dc = ev.channel;
      dc.binaryType = 'arraybuffer';
      r.dc = dc;
      dc.addEventListener('open', () => {
        r.connected = true;
        clearTimeout(r.fallbackTimer);
        $('btn-p2p-recv-fallback').hidden = true;
        $('p2p-recv-state').textContent = '已直連';
        $('p2p-recv-status').textContent = '等待傳送端開始傳送…';
      });
      dc.addEventListener('message', (msgEv) => handleP2PMessage(r, msgEv.data));
    });

    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    for (const c of r.pendingIce.splice(0)) {
      await pc.addIceCandidate(c).catch(() => {});
    }
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await sendSignal(r.code, 'receiver', r.token, 'answer', pc.localDescription);
  }

  function handleP2PMessage(r, data) {
    if (typeof data === 'string') {
      const msg = JSON.parse(data);
      if (msg.type === 'text') {
        $('p2p-recv-state').textContent = '接收完成';
        $('p2p-recv-status').textContent = '已透過直連收到文字內容。';
        $('p2p-recv-text').textContent = msg.text || '';
        $('p2p-recv-text-wrap').hidden = false;
        return;
      }
      if (msg.type === 'files') {
        r.totalExpected = (msg.files || []).reduce((s, f) => s + (f.size || 0), 0);
        r.receivedTotal = 0;
        $('p2p-recv-track').hidden = false;
        $('p2p-recv-bar').style.width = '0%';
        $('p2p-recv-status').textContent = `正在接收 ${msg.count} 個檔案（${formatBytes(r.totalExpected)}）…`;
        return;
      }
      if (msg.type === 'file-start') {
        r.curFile = msg;
        r.curChunks = [];
        return;
      }
      if (msg.type === 'file-end' && r.curFile) {
        const blob = new Blob(r.curChunks, { type: r.curFile.mime || 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        state.p2pObjectUrls.push(url);
        appendP2PReceivedFile(r.curFile.name, r.curFile.size, url);
        r.curFile = null;
        r.curChunks = [];
        return;
      }
      if (msg.type === 'done') {
        $('p2p-recv-state').textContent = '接收完成';
        $('p2p-recv-bar').style.width = '100%';
        $('p2p-recv-status').textContent = '所有檔案已直連接收完成，請點擊下方連結儲存。';
        return;
      }
      return;
    }

    if (data instanceof ArrayBuffer && r.curFile) {
      r.curChunks.push(data);
      r.receivedTotal += data.byteLength;
      const pct = r.totalExpected > 0 ? Math.min(100, Math.round((r.receivedTotal / r.totalExpected) * 100)) : 100;
      $('p2p-recv-bar').style.width = `${pct}%`;
      $('p2p-recv-status').textContent = `直連接收中 ${pct}%（${formatBytes(r.receivedTotal)} / ${formatBytes(r.totalExpected)}）`;
    }
  }

  function appendP2PReceivedFile(name, size, url) {
    const list = $('p2p-recv-files');
    list.hidden = false;
    const li = document.createElement('li');
    li.className = 'file-item';

    const main = document.createElement('div');
    main.className = 'file-item-main';
    const nameEl = document.createElement('div');
    nameEl.className = 'file-item-name';
    nameEl.textContent = name;
    const sizeEl = document.createElement('div');
    sizeEl.className = 'file-item-size mono';
    sizeEl.textContent = formatBytes(size);
    main.appendChild(nameEl);
    main.appendChild(sizeEl);

    const a = document.createElement('a');
    a.className = 'p2p-dl-link';
    a.href = url;
    a.setAttribute('download', name);
    a.textContent = '儲存檔案';

    li.appendChild(main);
    li.appendChild(a);
    list.appendChild(li);
  }

  /* ================= BOOT ================= */

  function bindEvents() {
    $('tab-send').addEventListener('click', () => setActiveTab('send'));
    $('tab-receive').addEventListener('click', () => setActiveTab('receive'));

    $('kind-file').addEventListener('click', () => setKind('file'));
    $('kind-text').addEventListener('click', () => setKind('text'));
    $('mode-relay').addEventListener('click', () => setMode('relay'));
    $('mode-p2p').addEventListener('click', () => setMode('p2p'));

    const dz = $('dropzone');
    const fileInput = $('file-input');
    dz.addEventListener('click', () => fileInput.click());
    dz.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput.click();
      }
    });
    fileInput.addEventListener('change', () => {
      addFiles(fileInput.files);
      fileInput.value = '';
    });

    ['dragenter', 'dragover'].forEach((ev) => {
      dz.addEventListener(ev, (e) => {
        e.preventDefault();
        dz.classList.add('is-drag');
      });
    });
    ['dragleave', 'drop'].forEach((ev) => {
      dz.addEventListener(ev, (e) => {
        e.preventDefault();
        dz.classList.remove('is-drag');
      });
    });
    dz.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.files) {
        addFiles(e.dataTransfer.files);
      }
    });

    document.addEventListener('paste', (e) => {
      if ($('panel-send').hidden || $('send-compose').hidden) return;
      if (document.activeElement === $('text-input') || document.activeElement === $('pin-input')) return;
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      const pastedFiles = [];
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) pastedFiles.push(f);
        }
      }
      if (pastedFiles.length > 0) {
        e.preventDefault();
        setKind('file');
        addFiles(pastedFiles);
        showToast(`已從剪貼簿加入 ${pastedFiles.length} 個檔案`);
      }
    });

    $('btn-clear-files').addEventListener('click', () => {
      state.files = [];
      renderFileList();
      setSendError('');
    });
    $('text-input').addEventListener('input', updateTextCount);
    $('btn-clear-text').addEventListener('click', () => {
      $('text-input').value = '';
      updateTextCount();
    });

    $('adv-toggle').addEventListener('click', () => {
      const btn = $('adv-toggle');
      const expanded = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', String(!expanded));
      $('adv-panel').hidden = expanded;
    });

    $('btn-send').addEventListener('click', () => {
      if (state.mode === 'p2p') {
        startP2PSender();
      } else if (state.kind === 'text') {
        sendRelayText();
      } else {
        sendRelayFiles(null);
      }
    });

    $('btn-cancel-upload').addEventListener('click', () => {
      if (state.uploadAbort) state.uploadAbort.abort();
    });

    $('lan-select').addEventListener('change', updateTicketQR);
    $('btn-copy-code').addEventListener('click', () => {
      if (state.ticket) copyText(state.ticket.code, '已複製取件碼');
    });
    $('btn-copy-link').addEventListener('click', () => {
      if (state.ticket) copyText(currentShareUrl(), '已複製分享連結');
    });
    $('btn-native-share').addEventListener('click', async () => {
      if (!state.ticket || !navigator.share) return;
      try {
        await navigator.share({
          title: '輕傳分享',
          text: `取件碼：${state.ticket.code}`,
          url: currentShareUrl(),
        });
      } catch (_) {}
    });

    $('btn-destroy').addEventListener('click', async () => {
      if (!state.ticket) return;
      if (state.ticket.channel === 'p2p') {
        cleanupP2PSender();
        resetSendView();
        showToast('已關閉直連房間');
        return;
      }
      try {
        await fetch(`/api/transfers/${state.ticket.code}`, {
          method: 'DELETE',
          headers: { 'X-Delete-Token': state.ticket.deleteToken },
        });
        showToast('已立即銷毀');
      } catch (_) {}
      resetSendView();
    });

    $('btn-new-send').addEventListener('click', resetSendView);
    $('btn-p2p-fallback').addEventListener('click', fallbackSenderToRelay);

    $('lookup-form').addEventListener('submit', (e) => {
      e.preventDefault();
      lookupCode($('code-input').value);
    });
    $('code-input').addEventListener('paste', (e) => {
      setTimeout(() => {
        const extracted = extractCode($('code-input').value);
        if (extracted) $('code-input').value = extracted;
      }, 0);
    });

    $('pin-prompt').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = $('pin-verify-input').value.trim();
      if (!pin) {
        setReceiveError('請輸入取件密碼');
        return;
      }
      setReceiveError('');
      $('btn-verify-pin').disabled = true;
      try {
        if (state.pendingLookupChannel === 'p2p') {
          await joinP2PRoom(state.pendingLookupCode, pin);
        } else {
          await claimRelay(state.pendingLookupCode, pin);
        }
      } catch (err) {
        setReceiveError(err.message);
        if (err.status === 423 || err.status === 404) {
          $('pin-prompt').hidden = true;
        }
      } finally {
        $('btn-verify-pin').disabled = false;
      }
    });

    $('btn-copy-text').addEventListener('click', () => {
      copyText($('recv-text-content').textContent, '已複製全部文字');
    });
    $('btn-p2p-copy-text').addEventListener('click', () => {
      copyText($('p2p-recv-text').textContent, '已複製全部文字');
    });
    $('btn-p2p-recv-fallback').addEventListener('click', () => {
      const r = state.p2pReceiver;
      if (!r) return;
      sendSignal(r.code, 'receiver', r.token, 'fallback', {});
      showToast('已通知傳送端改用跨網快傳');
    });
  }

  async function init() {
    if (isWeChat) {
      $('wechat-banner').hidden = false;
    }
    bindEvents();

    try {
      const info = await apiJSON('/api/info');
      state.info = { ...state.info, ...info };
      $('file-limit-hint').textContent = `上限 ${formatBytes(info.maxFileBytes)} · 多檔自動打包 ZIP · 支援貼上截圖`;
      if (info.defaultTtlMinutes) {
        const sel = $('ttl-select');
        const target = String(info.defaultTtlMinutes);
        if ([...sel.options].some((o) => o.value === target)) {
          sel.value = target;
        }
      }
    } catch (_) {}

    const initialCode = extractCode(window.location.href);
    if (initialCode) {
      setActiveTab('receive');
      $('code-input').value = initialCode;
      lookupCode(initialCode);
    }
  }

  init();
})();
