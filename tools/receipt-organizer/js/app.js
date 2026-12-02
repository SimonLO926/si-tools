'use strict';
const $ = x => document.getElementById(x);
const CURRENCY_STORAGE_KEY='si-tools.receipt-organizer.currencies';
const PREFS_STORAGE_KEY='si-tools.receipt-organizer.prefs';
const IDB_NAME='si-tools.receipt-organizer.v1';
const IDB_VERSION=1;
const BROADCAST_NAME='si-tools.receipt-organizer.v1';
const SCHEMA_VERSION=1;
const BUILTIN_CURRENCIES=['MOP','CNY','HKD'];
const BUILTIN_SET=new Set(BUILTIN_CURRENCIES);
const CUSTOM_CODE_RE=/^[A-Z][A-Z0-9]{1,4}$/;
const VALID_RETENTION=new Set(['7d','30d','manual','off']);
const DEFAULT_RETENTION='7d';
const DAY_MS=86400*1000;
const MB=1024*1024;
const IMPORT_WARN_BYTES=10*MB;
const IMPORT_MAX_BYTES=25*MB;
const DIRECT_STORE_MAX_BYTES=2*MB;
const WORK_MAX_EDGE=2560;
const WORK_JPEG_QUALITY=0.91;
const WORK_MAX_BYTES=3*MB;
const THUMB_MAX_EDGE=480;
const THUMB_JPEG_QUALITY=0.88;
const CACHE_WARN_BYTES=100*MB;
const CACHE_WARN_COUNT=80;
const CACHE_WARN_QUOTA_RATIO=0.70;
const CACHE_STOP_BYTES=150*MB;
const CACHE_STOP_COUNT=120;
const CACHE_STOP_QUOTA_RATIO=0.85;
const MAX_AMOUNT_CENTS=99999999n;
const DEDUCTION_RE=/優惠|优惠|折扣|立[減减]|滿[減减]|满[減减]|折讓|折让|減免|减免|扣[減减除]|抵[扣用減减]|代金[券卷]|現金[券卷]|现金[券卷]|紅包|红包|補貼|补贴|退款|退回|找[零續续贖赎]|未[稅税]|[稅税]前|不含[稅税]|免[稅税]|原[價价]|discount|coupon|voucher|promo|rebate|refund|\bchange\b|pre[-\s]?tax|before\s*tax|excl\.?\s*tax|ex\.?\s*tax/i;
const NEG_LEAD_RE=/(?:^|[\s:：,，(（])[-−–－]$|(?:^|[:：])\s*[-−–－]\s*$/;
const SUBTOTAL_RE=/小[計计]|sub\s*-?\s*total/i;
const ROLE_RANK={paid:3,total:2,subtotal:1,item:0};
const TAB_ID=(globalThis.crypto?.randomUUID)?crypto.randomUUID():('tab-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,10));

const receipts=[];
let customCurrencies=[], storageAvailable=true;
let retentionMode=DEFAULT_RETENTION;
let idb=null, idbAvailable=false, degradeReason='';
let cacheWriteBlocked=false, cacheWriteFailed=false, cacheNoticeText='';
let lastQuotaEst=null, lastDraftUpdatedAt=0, draftCreatedAt=0;
let pendingWrites=0, writeQueue=Promise.resolve();
let tabChannel=null, tabConflictIgnored=false;
let importing=false, exporting=false, cropItem=null, cropObjectUrl=null, points=[], dirty=false, scanning=false, ocrWorker=null;
let initPromise=null;
const pendingMetaIds=new Set();
let pendingDraftSave=false;

const now=new Date(), defaultMonth=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;
$('start').value=$('end').value=defaultMonth;

function newId(){
  return globalThis.crypto?.randomUUID?crypto.randomUUID():'r-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,10);
}
function status(s, error=false){$('status').textContent=s;$('status').className=error?'error':''}
function setCurrencyMsg(s, error=false){const m=$('currencyMsg');if(!m)return;m.textContent=s;m.className=error?'note error':'note'}
function allCurrencies(){return [...BUILTIN_CURRENCIES,...customCurrencies.map(c=>c.code)]}
function formatMB(bytes){
  if(!bytes||bytes<=0)return '0.0 MB';
  const v=bytes/MB;
  return v<0.05?'<0.1 MB':v.toFixed(1)+' MB';
}
function formatDate(ts){
  const d=new Date(ts);
  if(Number.isNaN(d.getTime()))return '';
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function isQuotaError(err){
  return !!(err&&(err.name==='QuotaExceededError'||err.name==='NS_ERROR_DOM_QUOTA_REACHED'||/quota/i.test(String(err.message||''))));
}
function isCachingActive(){return idbAvailable&&idb!==null&&retentionMode!=='off'}

function loadCustomCurrencies(){
  try{
    const raw=window.localStorage.getItem(CURRENCY_STORAGE_KEY);
    if(!raw)return [];
    const parsed=JSON.parse(raw);
    if(!Array.isArray(parsed))return [];
    const seen=new Set(), list=[];
    for(const item of parsed){
      if(!item||typeof item!=='object')continue;
      const code=String(item.code??'').trim().toUpperCase();
      const rate=typeof item.rate==='string'?item.rate.trim():String(item.rate??'').trim();
      if(!CUSTOM_CODE_RE.test(code)||BUILTIN_SET.has(code)||seen.has(code))continue;
      seen.add(code);
      list.push({code,rate});
    }
    return list;
  }catch{
    storageAvailable=false;
    return [];
  }
}
function saveCustomCurrencies(){
  try{
    window.localStorage.setItem(CURRENCY_STORAGE_KEY,JSON.stringify(customCurrencies.map(({code,rate})=>({code,rate}))));
  }catch{
    storageAvailable=false;
  }
}
function loadPrefs(){
  try{
    const raw=window.localStorage.getItem(PREFS_STORAGE_KEY);
    if(!raw)return {retention:DEFAULT_RETENTION};
    const parsed=JSON.parse(raw);
    const retention=VALID_RETENTION.has(parsed?.retention)?parsed.retention:DEFAULT_RETENTION;
    return {retention};
  }catch{
    storageAvailable=false;
    return {retention:DEFAULT_RETENTION};
  }
}
function savePrefs(){
  try{
    window.localStorage.setItem(PREFS_STORAGE_KEY,JSON.stringify({retention:retentionMode}));
  }catch{
    storageAvailable=false;
  }
}

function reqToPromise(req){
  return new Promise((resolve,reject)=>{
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error||new Error('IndexedDB request failed'));
  });
}
function txDone(tx){
  return new Promise((resolve,reject)=>{
    tx.oncomplete=()=>resolve();
    tx.onerror=()=>reject(tx.error||new Error('IndexedDB transaction failed'));
    tx.onabort=()=>reject(tx.error||new Error('IndexedDB transaction aborted'));
  });
}
async function openCacheDB(){
  if(window.location.protocol==='file:'){
    idbAvailable=false;degradeReason='file';return null;
  }
  try{
    if(!('indexedDB' in window)||!window.indexedDB){
      idbAvailable=false;degradeReason='unavailable';return null;
    }
    const db=await timeout(new Promise((resolve,reject)=>{
      const req=window.indexedDB.open(IDB_NAME,IDB_VERSION);
      req.onupgradeneeded=()=>{
        const d=req.result;
        if(!d.objectStoreNames.contains('draft'))d.createObjectStore('draft',{keyPath:'key'});
        if(!d.objectStoreNames.contains('receipts'))d.createObjectStore('receipts',{keyPath:'id'});
        if(!d.objectStoreNames.contains('blobs'))d.createObjectStore('blobs',{keyPath:'id'});
      };
      req.onsuccess=()=>resolve(req.result);
      req.onerror=()=>reject(req.error||new Error('IndexedDB open failed'));
      req.onblocked=()=>reject(new Error('IndexedDB blocked'));
    }),5000);
    const probe=db.transaction(['draft'],'readonly');
    await reqToPromise(probe.objectStore('draft').get('current'));
    db.onversionchange=()=>{
      db.close();idb=null;idbAvailable=false;degradeReason='unavailable';
      refreshCacheUI();
    };
    idb=db;idbAvailable=true;degradeReason='';
    return db;
  }catch(err){
    console.warn('IndexedDB unavailable, falling back to memory-only:',err);
    idb=null;idbAvailable=false;degradeReason='unavailable';
    return null;
  }
}

function initBroadcast(){
  if(window.location.protocol==='file:'||typeof BroadcastChannel!=='function')return;
  try{
    tabChannel=new BroadcastChannel(BROADCAST_NAME);
    tabChannel.onmessage=e=>{
      const msg=e.data;
      if(!msg||msg.tabId===TAB_ID)return;
      if(msg.type==='draft-updated'||msg.type==='draft-cleared'){
        tabConflictIgnored=false;
        const txt=$('tabConflictText');
        if(txt)txt.textContent=msg.type==='draft-cleared'
          ?'偵測到另一個分頁已清空本機草稿，為免互相覆蓋，建議重新載入以同步最新狀態。'
          :'偵測到另一個分頁剛更新了本機草稿，為免互相覆蓋，建議重新載入最新草稿。';
        const banner=$('tabConflictBanner');
        if(banner)banner.hidden=false;
      }
    };
  }catch{tabChannel=null}
}
function notifyTabs(type, updatedAt){
  if(!tabChannel)return;
  try{tabChannel.postMessage({type,tabId:TAB_ID,updatedAt})}catch{}
}

async function estimateStorage(){
  if(!navigator.storage?.estimate)return lastQuotaEst;
  try{
    const est=await navigator.storage.estimate();
    if(est&&typeof est.quota==='number'&&est.quota>0){
      lastQuotaEst={usage:Number(est.usage||0),quota:Number(est.quota)};
    }
  }catch{}
  return lastQuotaEst;
}
function getPersistedStats(){
  let count=0, bytes=0;
  for(const r of receipts){
    if(r.persisted){count++;bytes+=r.totalBytes||0}
  }
  return {count,bytes};
}
function getTotalMemoryAndCacheBytes(){
  let bytes=0;
  for(const r of receipts)bytes+=r.totalBytes||0;
  return bytes;
}
function isQuotaWarning(count, bytes){
  if(count>=CACHE_WARN_COUNT||bytes>=CACHE_WARN_BYTES)return true;
  if(lastQuotaEst&&lastQuotaEst.quota>0&&lastQuotaEst.usage>=lastQuotaEst.quota*CACHE_WARN_QUOTA_RATIO)return true;
  return false;
}
async function checkCanStoreReceipt(addBytes){
  await estimateStorage();
  const {count,bytes}=getPersistedStats();
  if(count+1>CACHE_STOP_COUNT)return {ok:false,reason:'已達本機暫存張數上限（120 張）'};
  if(bytes+addBytes>CACHE_STOP_BYTES)return {ok:false,reason:'已達本機暫存容量上限（150 MB）'};
  if(lastQuotaEst&&lastQuotaEst.quota>0){
    const remaining=Math.max(0,lastQuotaEst.quota-lastQuotaEst.usage);
    if(addBytes>remaining||(lastQuotaEst.usage+addBytes)>=lastQuotaEst.quota*CACHE_STOP_QUOTA_RATIO){
      return {ok:false,reason:'瀏覽器可用儲存配額已達約 85% 上限'};
    }
  }
  const warn=(count+1)>=CACHE_WARN_COUNT||(bytes+addBytes)>=CACHE_WARN_BYTES||(lastQuotaEst&&lastQuotaEst.quota>0&&(lastQuotaEst.usage+addBytes)>=lastQuotaEst.quota*CACHE_WARN_QUOTA_RATIO);
  return {ok:true,warn};
}

function enqueueWrite(task){
  pendingWrites++;
  const run=writeQueue.then(async()=>{
    try{return await task()}
    finally{pendingWrites=Math.max(0,pendingWrites-1)}
  });
  writeQueue=run.catch(()=>{});
  return run;
}

function buildDraftRecord(updatedAt){
  return {
    key:'current',
    schemaVersion:SCHEMA_VERSION,
    start:$('start').value,
    end:$('end').value,
    cny:$('cny').value,
    hkd:$('hkd').value,
    layout:$('layout').value,
    order:receipts.filter(r=>r.persisted).map(r=>r.id),
    updatedAt,
    createdAt:draftCreatedAt||updatedAt,
  };
}
function cloneOcrForStore(ocr){
  if(!ocr)return null;
  return {
    text:String(ocr.text||''),
    hints:Array.isArray(ocr.hints)?ocr.hints.map(h=>({
      amount:String(h.amount||''),currency:String(h.currency||''),
      score:Number(h.score||0),type:String(h.type||''),raw:String(h.raw||'')
    })):[],
    sumHints:Array.isArray(ocr.sumHints)?ocr.sumHints.map(s=>({
      amount:String(s.amount||''),currency:String(s.currency||''),
      formula:String(s.formula||''),count:Number(s.count||0),
      score:Number(s.score||0),rawLines:Array.isArray(s.rawLines)?s.rawLines.map(String):[]
    })):[],
    error:String(ocr.error||''),
  };
}
function buildReceiptRecord(r){
  return {
    id:r.id,
    name:r.name,
    sig:r.sig,
    amount:r.amount,
    currency:r.currency,
    poly:r.poly?r.poly.map(p=>[p[0],p[1]]):null,
    ocr:cloneOcrForStore(r.ocr),
    workSize:r.workSize,
    thumbSize:r.thumbSize,
    totalBytes:r.totalBytes,
    width:r.width,
    height:r.height,
    createdAt:r.createdAt,
    updatedAt:r.updatedAt,
  };
}
function checkExternalUpdate(existing){
  if(existing&&existing.updatedAt&&lastDraftUpdatedAt&&existing.updatedAt>lastDraftUpdatedAt&&!tabConflictIgnored){
    const banner=$('tabConflictBanner');
    if(banner)banner.hidden=false;
  }
}
function dismissExpiryBanner(){
  const b=$('expiryBanner');
  if(b)b.hidden=true;
}
function setCacheNotice(msg){
  cacheNoticeText=msg||'';
  const n=$('cacheNotice');
  if(!n)return;
  n.textContent=cacheNoticeText;
  n.hidden=!cacheNoticeText;
}

function refreshCacheUI(){
  const summary=$('cacheSummary'), clearBtn=$('clearAll'), sel=$('retentionMode');
  if(!summary)return;
  const totalCount=receipts.length;
  const {count:persistedCount,bytes:persistedBytes}=getPersistedStats();
  const memOnlyCount=totalCount-persistedCount;
  if(sel){
    sel.value=retentionMode;
    sel.disabled=!idbAvailable;
  }
  if(clearBtn)clearBtn.disabled=totalCount===0||importing||exporting||scanning;

  if(degradeReason==='file'){
    summary.textContent=`僅記憶體模式（file:// 不支援本機暫存與離線辨字）· ${totalCount} 張`;
    summary.className='cache-summary warn';
    setCacheNotice('直接以 file:// 雙擊開檔不支援本機暫存同離線辨字，請改用 HTTPS 網頁版或本機 127.0.0.1 HTTP；目前資料關閉或重整即清空。');
    return;
  }
  if(!idbAvailable){
    summary.textContent=`僅記憶體模式（本機暫存不可用）· ${totalCount} 張 · 關閉或重整會清空`;
    summary.className='cache-summary warn';
    setCacheNotice('目前瀏覽器模式（例如無痕或停用儲存）無法使用 IndexedDB，單據僅暫存於頁面記憶體。');
    return;
  }
  if(retentionMode==='off'){
    summary.textContent=`僅記憶體模式（已停用暫存）· ${totalCount} 張（約 ${formatMB(getTotalMemoryAndCacheBytes())}）· 關閉或重整會清空`;
    summary.className='cache-summary warn';
    setCacheNotice('');
    return;
  }
  if(cacheWriteFailed||cacheWriteBlocked||memOnlyCount>0){
    const suffix=memOnlyCount>0?`（另有 ${memOnlyCount} 張未寫入暫存，僅留記憶體）`:'';
    summary.textContent=`本機暫存受限 · ${persistedCount} 張已暫存（約 ${formatMB(persistedBytes)}）${suffix}`;
    summary.className='cache-summary error';
    if(!cacheNoticeText){
      setCacheNotice('本機暫存已達上限或寫入失敗，新改動未寫入磁碟；原有草稿未受損，離開頁面將會提醒。請先下載 PDF 或刪除舊單據。');
    }
    return;
  }
  const warn=isQuotaWarning(persistedCount,persistedBytes);
  if(warn){
    summary.textContent=`本機暫存接近上限 · ${persistedCount} 張（約 ${formatMB(persistedBytes)}）`;
    summary.className='cache-summary warn';
    setCacheNotice('本機暫存已接近容量或張數上限（預警線 100 MB／80 張／配額 70%），仍可繼續新增，建議整理完盡快下載 PDF 並清理。');
  }else{
    summary.textContent=persistedCount
      ?`本機暫存中 · ${persistedCount} 張（約 ${formatMB(persistedBytes)}）`
      :`本機暫存已就緒 · 0 張（0.0 MB）`;
    summary.className='cache-summary';
    setCacheNotice('');
  }
}

async function persistNewReceipt(r, workBlob, thumbBlob){
  dismissExpiryBanner();
  if(!isCachingActive()){
    r.persisted=false;r._workBlob=workBlob;r._thumbBlob=thumbBlob;
    dirty=true;refreshCacheUI();
    return {persisted:false};
  }
  const cap=await checkCanStoreReceipt(workBlob.size+thumbBlob.size);
  if(!cap.ok){
    r.persisted=false;r._workBlob=workBlob;r._thumbBlob=thumbBlob;
    cacheWriteBlocked=true;dirty=true;
    setCacheNotice(`${cap.reason}，停止寫入新暫存；新加入單據僅留於目前頁面記憶體，已有草稿未受損。請先下載 PDF 或刪除舊單據。`);
    refreshCacheUI();
    return {persisted:false,blocked:true,reason:cap.reason};
  }
  return enqueueWrite(async()=>{
    if(!isCachingActive()){
      r.persisted=false;r._workBlob=workBlob;r._thumbBlob=thumbBlob;dirty=true;refreshCacheUI();
      return {persisted:false};
    }
    const ts=Date.now();
    r.persisted=true;
    r.updatedAt=ts;
    try{
      const tx=idb.transaction(['draft','receipts','blobs'],'readwrite');
      const existing=await reqToPromise(tx.objectStore('draft').get('current'));
      checkExternalUpdate(existing);
      tx.objectStore('receipts').put(buildReceiptRecord(r));
      tx.objectStore('blobs').put({id:r.id,workBlob,thumbBlob});
      tx.objectStore('draft').put(buildDraftRecord(ts));
      await txDone(tx);
      r._workBlob=null;r._thumbBlob=null;
      lastDraftUpdatedAt=ts;draftCreatedAt||=ts;
      cacheWriteFailed=false;
      if(!receipts.some(x=>!x.persisted))dirty=false;
      notifyTabs('draft-updated',ts);
      await estimateStorage();
      refreshCacheUI();
      return {persisted:true,warn:cap.warn};
    }catch(err){
      console.error('Failed to persist receipt:',err);
      r.persisted=false;r._workBlob=workBlob;r._thumbBlob=thumbBlob;
      cacheWriteFailed=true;dirty=true;
      setCacheNotice(isQuotaError(err)
        ?'瀏覽器儲存空間不足（QuotaExceededError），新單據未能寫入暫存，僅留於目前頁面記憶體；原有草稿保持完好。請先下載 PDF 或刪除舊單據。'
        :'寫入本機暫存失敗，新單據僅留於目前頁面記憶體；原有草稿保持完好，離開頁面將會提醒。');
      refreshCacheUI();
      return {persisted:false,error:err};
    }
  });
}

function scheduleReceiptMetaSave(r){
  dismissExpiryBanner();
  r.updatedAt=Date.now();
  if(!isCachingActive()||!r.persisted){
    dirty=true;return;
  }
  if(pendingMetaIds.has(r.id))return;
  pendingMetaIds.add(r.id);
  enqueueWrite(async()=>{
    pendingMetaIds.delete(r.id);
    if(!isCachingActive()||!r.persisted||!receipts.includes(r))return;
    const ts=Date.now();
    r.updatedAt=ts;
    try{
      const tx=idb.transaction(['draft','receipts'],'readwrite');
      const existing=await reqToPromise(tx.objectStore('draft').get('current'));
      checkExternalUpdate(existing);
      tx.objectStore('receipts').put(buildReceiptRecord(r));
      tx.objectStore('draft').put(buildDraftRecord(ts));
      await txDone(tx);
      lastDraftUpdatedAt=ts;draftCreatedAt||=ts;
      cacheWriteFailed=false;
      if(!receipts.some(x=>!x.persisted))dirty=false;
      notifyTabs('draft-updated',ts);
    }catch(err){
      console.error('Failed to save receipt meta:',err);
      cacheWriteFailed=true;dirty=true;
      setCacheNotice(isQuotaError(err)
        ?'儲存空間不足，最新修改未能寫入暫存；請勿關閉頁面並盡快下載 PDF。'
        :'儲存最新修改到本機暫存失敗，離開頁面將會提醒。');
      refreshCacheUI();
    }
  });
}

function scheduleDraftSave(){
  dismissExpiryBanner();
  if(!isCachingActive()){
    dirty=true;return;
  }
  if(pendingDraftSave)return;
  pendingDraftSave=true;
  enqueueWrite(async()=>{
    pendingDraftSave=false;
    if(!isCachingActive())return;
    const ts=Date.now();
    try{
      const tx=idb.transaction(['draft'],'readwrite');
      const existing=await reqToPromise(tx.objectStore('draft').get('current'));
      checkExternalUpdate(existing);
      tx.objectStore('draft').put(buildDraftRecord(ts));
      await txDone(tx);
      lastDraftUpdatedAt=ts;draftCreatedAt||=ts;
      cacheWriteFailed=false;
      if(!receipts.some(x=>!x.persisted))dirty=false;
      notifyTabs('draft-updated',ts);
    }catch(err){
      console.error('Failed to save draft meta:',err);
      cacheWriteFailed=true;dirty=true;
      setCacheNotice('儲存草稿設定到本機暫存失敗，離開頁面將會提醒。');
      refreshCacheUI();
    }
  });
}

async function persistReceiptCrop(r, newThumbBlob){
  dismissExpiryBanner();
  const ts=Date.now();
  r.updatedAt=ts;
  if(!isCachingActive()||!r.persisted){
    r._thumbBlob=newThumbBlob;dirty=true;refreshCacheUI();
    return;
  }
  await enqueueWrite(async()=>{
    if(!isCachingActive()||!r.persisted||!receipts.includes(r))return;
    try{
      const tx=idb.transaction(['draft','receipts','blobs'],'readwrite');
      const existing=await reqToPromise(tx.objectStore('draft').get('current'));
      checkExternalUpdate(existing);
      const blobRec=await reqToPromise(tx.objectStore('blobs').get(r.id));
      if(!blobRec||!blobRec.workBlob)throw new Error('Missing cached workBlob');
      tx.objectStore('blobs').put({id:r.id,workBlob:blobRec.workBlob,thumbBlob:newThumbBlob});
      tx.objectStore('receipts').put(buildReceiptRecord(r));
      tx.objectStore('draft').put(buildDraftRecord(ts));
      await txDone(tx);
      lastDraftUpdatedAt=ts;draftCreatedAt||=ts;
      cacheWriteFailed=false;
      if(!receipts.some(x=>!x.persisted))dirty=false;
      notifyTabs('draft-updated',ts);
      await estimateStorage();
      refreshCacheUI();
    }catch(err){
      console.error('Failed to save crop:',err);
      r._thumbBlob=newThumbBlob;
      cacheWriteFailed=true;dirty=true;
      setCacheNotice(isQuotaError(err)
        ?'儲存空間不足，去背變更未能寫入暫存；原有草稿未受損。'
        :'去背變更寫入暫存失敗，離開頁面將會提醒。');
      refreshCacheUI();
    }
  });
}

async function deleteReceiptFromCache(id){
  if(!isCachingActive())return;
  await enqueueWrite(async()=>{
    if(!isCachingActive())return;
    const ts=Date.now();
    try{
      const tx=idb.transaction(['draft','receipts','blobs'],'readwrite');
      tx.objectStore('receipts').delete(id);
      tx.objectStore('blobs').delete(id);
      tx.objectStore('draft').put(buildDraftRecord(ts));
      await txDone(tx);
      lastDraftUpdatedAt=ts;
      cacheWriteFailed=false;
      await estimateStorage();
      const {count,bytes}=getPersistedStats();
      if(count<CACHE_STOP_COUNT&&bytes<CACHE_STOP_BYTES&&(!lastQuotaEst||lastQuotaEst.usage<lastQuotaEst.quota*CACHE_STOP_QUOTA_RATIO)){
        cacheWriteBlocked=false;
      }
      if(!receipts.some(x=>!x.persisted))dirty=false;
      notifyTabs('draft-updated',ts);
      refreshCacheUI();
    }catch(err){
      console.error('Failed to delete receipt from cache:',err);
      cacheWriteFailed=true;
      refreshCacheUI();
    }
  });
}

async function clearIDBStores(){
  if(!idbAvailable||!idb)return;
  await enqueueWrite(async()=>{
    if(!idbAvailable||!idb)return;
    const tx=idb.transaction(['draft','receipts','blobs'],'readwrite');
    tx.objectStore('draft').clear();
    tx.objectStore('receipts').clear();
    tx.objectStore('blobs').clear();
    await txDone(tx);
    lastDraftUpdatedAt=0;draftCreatedAt=0;
    await estimateStorage();
  });
}

async function getWorkBlob(r){
  if(r._workBlob)return r._workBlob;
  if(idbAvailable&&idb){
    try{
      const tx=idb.transaction(['blobs'],'readonly');
      const rec=await reqToPromise(tx.objectStore('blobs').get(r.id));
      if(rec?.workBlob)return rec.workBlob;
    }catch(err){console.error('Failed to read workBlob:',err)}
  }
  return null;
}
async function getThumbBlob(r){
  if(r._thumbBlob)return r._thumbBlob;
  if(idbAvailable&&idb){
    try{
      const tx=idb.transaction(['blobs'],'readonly');
      const rec=await reqToPromise(tx.objectStore('blobs').get(r.id));
      if(rec?.thumbBlob)return rec.thumbBlob;
    }catch(err){console.error('Failed to read thumbBlob:',err)}
  }
  return null;
}
async function withWorkImage(r, fn){
  const blob=await getWorkBlob(r);
  if(!blob)throw new Error('找不到暫存工作相片');
  const url=URL.createObjectURL(blob);
  try{
    const img=await decode(url);
    return await fn(img,url);
  }finally{
    URL.revokeObjectURL(url);
  }
}

async function clearAllReceipts(reasonMsg='已清除全部單據與相片（自訂貨幣已保留）。'){
  if(importing||exporting||scanning)return;
  for(const r of receipts){
    if(r.thumbUrl)URL.revokeObjectURL(r.thumbUrl);
  }
  receipts.length=0;
  dirty=false;
  cacheWriteBlocked=false;
  cacheWriteFailed=false;
  setCacheNotice('');
  dismissExpiryBanner();
  const pdfBanner=$('pdfClearBanner');if(pdfBanner)pdfBanner.hidden=true;
  const tabBanner=$('tabConflictBanner');if(tabBanner)tabBanner.hidden=true;
  try{
    await clearIDBStores();
    notifyTabs('draft-cleared',Date.now());
  }catch(err){
    console.error('Failed to clear IDB:',err);
  }
  drawCards();
  tellState();
  refreshCacheUI();
  status(reasonMsg);
}

async function hydrateDraftFromIDB(){
  if(!isCachingActive())return;
  try{
    const tx=idb.transaction(['draft','receipts','blobs'],'readonly');
    const [draftRec, recList, blobList]=await Promise.all([
      reqToPromise(tx.objectStore('draft').get('current')),
      reqToPromise(tx.objectStore('receipts').getAll()),
      reqToPromise(tx.objectStore('blobs').getAll()),
    ]);
    await txDone(tx);

    for(const r of receipts){if(r.thumbUrl)URL.revokeObjectURL(r.thumbUrl)}
    receipts.length=0;

    if(draftRec&&typeof draftRec==='object'){
      if(/^\d{4}-\d{2}$/.test(draftRec.start||''))$('start').value=draftRec.start;
      if(/^\d{4}-\d{2}$/.test(draftRec.end||''))$('end').value=draftRec.end;
      if(typeof draftRec.cny==='string'&&draftRec.cny.trim())$('cny').value=draftRec.cny;
      if(typeof draftRec.hkd==='string'&&draftRec.hkd.trim())$('hkd').value=draftRec.hkd;
      if(draftRec.layout==='6'||draftRec.layout==='12')$('layout').value=draftRec.layout;
      lastDraftUpdatedAt=Number(draftRec.updatedAt||0);
      draftCreatedAt=Number(draftRec.createdAt||draftRec.updatedAt||0);
    }else{
      lastDraftUpdatedAt=0;draftCreatedAt=0;
    }

    const recMap=new Map(recList.map(rec=>[rec.id,rec]));
    const blobMap=new Map(blobList.map(b=>[b.id,b]));
    const orderedIds=[];
    const seen=new Set();
    if(Array.isArray(draftRec?.order)){
      for(const id of draftRec.order){
        if(recMap.has(id)&&!seen.has(id)){seen.add(id);orderedIds.push(id)}
      }
    }
    for(const rec of recList){
      if(!seen.has(rec.id)){seen.add(rec.id);orderedIds.push(rec.id)}
    }

    for(const id of orderedIds){
      const rec=recMap.get(id), blobs=blobMap.get(id);
      if(!rec||!blobs||(!blobs.thumbBlob&&!blobs.workBlob))continue;
      let thumbBlob=blobs.thumbBlob;
      if(!thumbBlob&&blobs.workBlob){
        try{
          const tmpUrl=URL.createObjectURL(blobs.workBlob);
          try{
            const img=await decode(tmpUrl);
            const c=rasterImage(img,rec.poly||null,THUMB_MAX_EDGE);
            thumbBlob=await canvasToBlob(c,'image/jpeg',THUMB_JPEG_QUALITY);
            c.width=c.height=1;
          }finally{URL.revokeObjectURL(tmpUrl)}
        }catch{continue}
      }
      const thumbUrl=URL.createObjectURL(thumbBlob);
      const workSize=Number(rec.workSize||blobs.workBlob?.size||0);
      const thumbSize=Number(rec.thumbSize||thumbBlob.size||0);
      receipts.push({
        id:rec.id,
        name:String(rec.name||'未命名單據'),
        sig:String(rec.sig||''),
        amount:String(rec.amount||''),
        currency:String(rec.currency||''),
        poly:Array.isArray(rec.poly)&&rec.poly.length>=4?rec.poly.map(p=>[Number(p[0]),Number(p[1])]):null,
        ocr:rec.ocr?cloneOcrForStore(rec.ocr):null,
        workSize,
        thumbSize,
        totalBytes:Number(rec.totalBytes||(workSize+thumbSize)),
        width:Number(rec.width||0),
        height:Number(rec.height||0),
        createdAt:Number(rec.createdAt||0),
        updatedAt:Number(rec.updatedAt||0),
        persisted:true,
        thumbUrl,
        _workBlob:null,
        _thumbBlob:null,
      });
    }
    dirty=false;
    cacheWriteBlocked=false;
    cacheWriteFailed=false;
    tabConflictIgnored=false;
    const tabBanner=$('tabConflictBanner');if(tabBanner)tabBanner.hidden=true;
    checkOverdueDraft();
  }catch(err){
    console.error('Failed to hydrate draft:',err);
    setCacheNotice('讀取本機暫存草稿時發生錯誤，請檢查瀏覽器儲存狀態。');
  }
}

function checkOverdueDraft(){
  const banner=$('expiryBanner'), text=$('expiryText');
  if(!banner||!text)return;
  if(!isCachingActive()||!receipts.length||!lastDraftUpdatedAt||(retentionMode!=='7d'&&retentionMode!=='30d')){
    banner.hidden=true;return;
  }
  const days=retentionMode==='30d'?30:7;
  const ageMs=Date.now()-lastDraftUpdatedAt;
  if(ageMs>=days*DAY_MS){
    const elapsedDays=Math.floor(ageMs/DAY_MS);
    const dateStr=formatDate(lastDraftUpdatedAt);
    text.textContent=`此本機草稿已逾 ${days} 日未有操作（距最後更新 ${dateStr} 已 ${elapsedDays} 日，共 ${receipts.length} 張單據）。是否立即清空？`;
    banner.hidden=false;
  }else{
    banner.hidden=true;
  }
}

async function handleRetentionChange(nextMode){
  if(!VALID_RETENTION.has(nextMode))return;
  const prevMode=retentionMode;
  retentionMode=nextMode;
  savePrefs();
  if(!idbAvailable){refreshCacheUI();return}

  if(nextMode==='off'){
    for(const r of receipts){
      if(r.persisted){
        const [wb,tb]=await Promise.all([getWorkBlob(r),getThumbBlob(r)]);
        r._workBlob=wb;r._thumbBlob=tb;r.persisted=false;
      }
    }
    try{
      await clearIDBStores();
      notifyTabs('draft-cleared',Date.now());
    }catch(err){console.error('Failed to clear IDB on off:',err)}
    dismissExpiryBanner();
    cacheWriteBlocked=false;cacheWriteFailed=false;
    dirty=receipts.length>0;
    drawCards();refreshCacheUI();
    status('已停用本機暫存並清空磁碟草稿；目前單據僅留於頁面記憶體，離開即清。');
    return;
  }

  if(prevMode==='off'&&receipts.length){
    let saved=0, skipped=0;
    for(const r of receipts){
      if(!r.persisted&&r._workBlob&&r._thumbBlob){
        const res=await persistNewReceipt(r,r._workBlob,r._thumbBlob);
        if(res.persisted)saved++;else skipped++;
      }
    }
    scheduleDraftSave();
    drawCards();refreshCacheUI();
    status(skipped
      ?`已恢復本機暫存：${saved} 張已寫入，${skipped} 張因容量上限仍留於記憶體。`
      :`已開啟本機暫存，${saved} 張單據已寫入此瀏覽器。`,!!skipped);
    return;
  }

  if(nextMode==='manual')dismissExpiryBanner();
  else checkOverdueDraft();
  refreshCacheUI();
}

function getRate(code){
  if(code==='MOP')return 1000000n;
  if(code==='CNY')return integer($('cny').value,6);
  if(code==='HKD')return integer($('hkd').value,6);
  const item=customCurrencies.find(c=>c.code===code);
  return item?integer(item.rate,6):null;
}
function integer(s, places){
  const raw=String(s??'').trim();
  if(raw.includes(',')&&!/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw))return null;
  const clean=raw.replaceAll(',',''), re=new RegExp('^([0-9]{1,10})(?:\\.([0-9]{1,'+places+'}))?$');
  const m=clean.match(re); if(!m)return null;
  return BigInt(m[1]+(m[2]||'').padEnd(places,'0'));
}
function fmt(v){const s=v.toString().padStart(3,'0');return s.slice(0,-2).replace(/\B(?=(\d{3})+(?!\d))/g,',')+'.'+s.slice(-2)}
function getTotals(){
  const a={MOP:0n,HKD:0n,CNY:0n};
  for(const c of customCurrencies)a[c.code]=0n;
  let missing=0, rateError=false;
  for(const r of receipts){const cents=integer(r.amount,2);if(cents===null||!Object.hasOwn(a,r.currency))missing++;else a[r.currency]+=cents;}
  let foreign=0n;
  for(const code of Object.keys(a)){
    if(code==='MOP')continue;
    const rate=getRate(code);
    if(a[code]&&(rate===null||rate===0n))rateError=true;
    foreign+=a[code]*(rate??0n);
  }
  return {a,missing,rateError,total:a.MOP+(foreign+500000n)/1000000n};
}
function refresh(){
  const {a,missing,rateError,total}=getTotals(), invalidPeriod=!period();
  const entries=[...Object.entries(a),['總 MOP',total]];
  $('totals').replaceChildren(...entries.map(([k,v],i)=>{
    const isTotal=i===entries.length-1;
    const box=el('div','total');box.append(el('small','',k),el('strong','',isTotal&&(missing||rateError)?'—':fmt(v)));return box;
  }));
  const disabled=!receipts.length||!!missing||rateError||invalidPeriod||importing||exporting;
  $('save').disabled=$('see').disabled=disabled;
  $('scan').disabled=!receipts.length||importing||scanning||exporting;
  const clearBtn=$('clearAll');
  if(clearBtn)clearBtn.disabled=!receipts.length||importing||exporting||scanning;
}
function period(){
  const a=$('start').value,b=$('end').value;
  return /^\d{4}-\d{2}$/.test(a)&&/^\d{4}-\d{2}$/.test(b)&&a<=b ? [a,b]:null;
}
function tellState(){
  const {missing,rateError}=getTotals();
  if(!period())status('請設定有效月份，結束月份不可早於開始月份。',true);
  else if(rateError)status('請輸入有效匯率（最多 6 位小數）。',true);
  else if(missing)status(`仲有 ${missing} 張未填有效金額（最多 2 位小數）。`);
  else status(receipts.length?`${receipts.length} 張單據，可以匯出。`:'');
}
function el(tag,cl='',content=''){const e=document.createElement(tag);e.className=cl;e.textContent=content;return e}
function button(text,fn,cl=''){const e=el('button',cl,text);e.type='button';e.onclick=fn;return e}
function renderCustomRates(){
  const host=$('customRates');if(!host)return;
  host.replaceChildren(...customCurrencies.map(c=>{
    const wrap=el('div','custom-rate-field');
    const id='rate-'+c.code;
    const lbl=el('label','',`${c.code} 1 → MOP`);lbl.htmlFor=id;
    const row=el('div','custom-rate-row');
    const inp=el('input');inp.id=id;inp.inputMode='decimal';inp.value=c.rate;
    inp.dataset.currency=c.code;
    inp.oninput=()=>{c.rate=inp.value;saveCustomCurrencies();dirty=true;refresh();tellState()};
    const del=button('×',()=>removeCustomCurrency(c.code),'danger custom-rate-del');
    del.title=`刪除 ${c.code}`;del.setAttribute('aria-label',`刪除自訂貨幣 ${c.code}`);
    row.append(inp,del);wrap.append(lbl,row);return wrap;
  }));
}
function addCustomCurrency(rawCode, rawRate){
  const code=String(rawCode??'').trim().toUpperCase();
  const rateStr=String(rawRate??'').trim();
  if(!CUSTOM_CODE_RE.test(code)){
    setCurrencyMsg('代號須為 2–5 位大寫英數（以英文字母開頭，例如 USD、JPY）。',true);return false;
  }
  if(BUILTIN_SET.has(code)){
    setCurrencyMsg(`${code} 為內置幣種，無需重複新增。`,true);return false;
  }
  if(customCurrencies.some(c=>c.code===code)){
    setCurrencyMsg(`自訂貨幣 ${code} 已存在。`,true);return false;
  }
  const parsed=integer(rateStr,6);
  if(parsed===null||parsed===0n){
    setCurrencyMsg('請輸入有效匯率（大於 0，最多 6 位小數）。',true);return false;
  }
  customCurrencies.push({code,rate:rateStr});
  saveCustomCurrencies();
  renderCustomRates();
  drawCards();
  tellState();
  setCurrencyMsg(storageAvailable?`已新增 ${code}（已記喺本機）。`:`已新增 ${code}（本機儲存不可用，僅暫存於目前頁面）。`);
  return true;
}
function removeCustomCurrency(code){
  if(BUILTIN_SET.has(code))return;
  const inUse=receipts.filter(r=>r.currency===code).length;
  if(inUse){
    setCurrencyMsg(`仲有 ${inUse} 張單據使用 ${code}，請先更改該單據幣種再刪除。`,true);return;
  }
  customCurrencies=customCurrencies.filter(c=>c.code!==code);
  saveCustomCurrencies();
  renderCustomRates();
  drawCards();
  tellState();
  setCurrencyMsg(`已刪除自訂貨幣 ${code}。`);
}

function applySuggestion(r, amount, currency){
  r.amount=amount;
  if(!r.currency&&currency)r.currency=currency;
  scheduleReceiptMetaSave(r);
  drawCards();
  tellState();
}

function drawCards(){
  $('cards').replaceChildren(...receipts.map((r,index)=>{
    const card=el('article');
    const name=el('div','name',`${String(index+1).padStart(2,'0')} · ${r.name}`);name.title=r.name;
    if(isCachingActive()&&!r.persisted){
      name.append(el('span','card-badge','未暫存'));
    }
    const img=el('img','thumb');img.src=r.thumbUrl||'';img.alt=r.name;
    const fields=el('div','fields'), m=el('label','','金額'), n=el('label','','幣種'), amount=el('input'), cur=el('select');
    amount.inputMode='decimal';amount.placeholder='例如 118.30';amount.value=r.amount;
    for(const k of ['', ...allCurrencies()]){const o=el('option','',k||'待選');o.value=k;cur.append(o)}cur.value=r.currency;
    amount.oninput=()=>{r.amount=amount.value;scheduleReceiptMetaSave(r);refresh();tellState()};
    cur.onchange=()=>{r.currency=cur.value;scheduleReceiptMetaSave(r);refresh();tellState()};
    m.append(amount);n.append(cur);fields.append(m,n);
    const a=el('div','actions');
    const move=delta=>{
      const j=index+delta;
      [receipts[index],receipts[j]]=[receipts[j],receipts[index]];
      scheduleDraftSave();
      drawCards();
    };
    const up=button('↑',()=>move(-1)),down=button('↓',()=>move(1));up.title='向前移';down.title='向後移';up.disabled=index===0;down.disabled=index===receipts.length-1;
    const read=button('辨字',()=>scanBatch([r]));read.disabled=scanning||importing||exporting;
    a.append(button(r.poly?'調整去背':'去背',()=>openCrop(r)),read,up,down,button('移除',()=>{
      const idx=receipts.indexOf(r);
      if(idx<0)return;
      if(r.thumbUrl)URL.revokeObjectURL(r.thumbUrl);
      const wasPersisted=r.persisted;
      receipts.splice(idx,1);
      if(wasPersisted&&isCachingActive()){
        deleteReceiptFromCache(r.id);
      }else{
        dirty=receipts.length>0;
        refreshCacheUI();
      }
      if(!receipts.length){
        dismissExpiryBanner();
        const pdfBanner=$('pdfClearBanner');if(pdfBanner)pdfBanner.hidden=true;
      }
      drawCards();tellState();
    },'danger'));
    card.append(name,img,fields,a);
    if(r.ocr){
      const review=el('div','ocrbox');
      const singleHints=(r.ocr.hints||[]).slice(0,4);
      const sumHints=(r.ocr.sumHints||[]).slice(0,2);
      review.append(el('div','',r.ocr.error||'辨字建議（未計入總額）'));
      for(const hint of singleHints){
        const label=(hint.currency||'幣種待選')+' '+hint.amount+' · '+hint.type;
        const take=button('用 '+label,()=>applySuggestion(r,hint.amount,hint.currency));
        take.title=hint.raw||'';review.append(take);
      }
      if(sumHints.length){
        const sumWrap=el('div','ocr-sums');
        sumWrap.append(el('div','ocr-sum-label','相加建議（請核對算式）'));
        for(const s of sumHints){
          const curLabel=s.currency||'幣種待選';
          const expr=s.count>2?`${s.count} 項合計：${s.formula}`:s.formula;
          const label=`用 ${curLabel} ${s.amount}（${expr}）`;
          const take=button(label,()=>applySuggestion(r,s.amount,s.currency),'ocr-sum-btn');
          take.title=`算式：${s.formula}`+(s.rawLines?.length?'\n來源：\n'+s.rawLines.map(l=>'• '+l).join('\n'):'');
          sumWrap.append(take);
        }
        review.append(sumWrap);
      }
      if(r.ocr.text){
        const more=el('details');more.append(el('summary','','查看辨字原文'),el('pre','',r.ocr.text));review.append(more);
      }
      card.append(review);
    }
    return card;
  }));refresh();
}

function decode(url){return new Promise((resolve,reject)=>{const i=new Image();i.onload=()=>resolve(i);i.onerror=reject;i.src=url})}

function buildSumHints(rawFound){
  const byCur=new Map();
  for(const item of rawFound){
    let arr=byCur.get(item.currency);
    if(!arr){arr=[];byCur.set(item.currency,arr)}
    arr.push(item);
  }
  const allSums=[];
  const pairKey=(u1,u2)=>u1<u2?u1+':'+u2:u2+':'+u1;

  for(const [cur,items] of byCur.entries()){
    const byLineCents=new Map();
    for(const x of items){
      const k=x.sourceLine+':'+x.cents.toString();
      const prev=byLineCents.get(k);
      if(!prev){
        byLineCents.set(k,{...x});
      }else{
        const isDeduction=prev.isDeduction||x.isDeduction;
        const pick=(ROLE_RANK[x.role]>ROLE_RANK[prev.role])||(ROLE_RANK[x.role]===ROLE_RANK[prev.role]&&x.score>prev.score)?x:prev;
        byLineCents.set(k,{...pick,isDeduction});
      }
    }
    const clean=[...byLineCents.values()].filter(x=>!x.isDeduction);
    if(clean.length<2)continue;

    const singleCentsSet=new Set(clean.map(x=>x.cents));
    const unlabeledItemCount=clean.filter(x=>x.role==='item').length;

    const summaryByCents=new Map();
    const eligible=[];
    for(const x of clean){
      if(x.role==='item'){
        eligible.push(x);
      }else{
        const k=x.cents.toString();
        const prev=summaryByCents.get(k);
        if(!prev||ROLE_RANK[x.role]>ROLE_RANK[prev.role]||(ROLE_RANK[x.role]===ROLE_RANK[prev.role]&&x.score>prev.score)){
          summaryByCents.set(k,x);
        }
      }
    }
    for(const x of summaryByCents.values())eligible.push(x);

    eligible.sort((a,b)=>b.score-a.score||a.sourceLine-b.sourceLine);
    const pool=eligible.slice(0,5);
    if(pool.length<2)continue;

    const blockedPairs=new Set();
    const derivedTotalUids=new Set();
    const n=pool.length;
    const totalMasks=1<<n;
    for(let mask=1;mask<totalMasks;mask++){
      const members=[];
      let sum=0n;
      const linesUsed=new Set();
      let dupLine=false;
      for(let i=0;i<n;i++){
        if(!(mask&(1<<i)))continue;
        if(linesUsed.has(pool[i].sourceLine)){dupLine=true;break}
        linesUsed.add(pool[i].sourceLine);
        members.push(pool[i]);
        sum+=pool[i].cents;
      }
      if(dupLine||members.length<2)continue;
      if(!singleCentsSet.has(sum))continue;
      if(members.length===2&&members[0].cents===members[1].cents&&(members[0].role!=='item'||members[1].role!=='item'))continue;
      for(let ti=0;ti<n;ti++){
        if(mask&(1<<ti))continue;
        const t=pool[ti];
        if(t.cents===sum){
          derivedTotalUids.add(t.uid);
          for(const m of members)blockedPairs.add(pairKey(t.uid,m.uid));
        }
      }
    }

    const canPair=(a,b)=>{
      if(a.sourceLine===b.sourceLine)return false;
      if(blockedPairs.has(pairKey(a.uid,b.uid)))return false;
      if(a.cents===b.cents&&(a.role!=='item'||b.role!=='item'))return false;
      if(a.role==='item'&&b.role==='item')return unlabeledItemCount<=6;
      if(a.role==='paid'&&b.role==='paid')return true;
      if((a.role==='subtotal'&&b.role==='item')||(a.role==='item'&&b.role==='subtotal'))return true;
      return false;
    };

    for(let i=0;i<n;i++){
      for(let j=i+1;j<n;j++){
        const a=pool[i], b=pool[j];
        if(!canPair(a,b))continue;
        const sumCents=a.cents+b.cents;
        if(sumCents<=0n||sumCents>MAX_AMOUNT_CENTS)continue;
        if(singleCentsSet.has(sumCents))continue;
        const ordered=a.sourceLine<=b.sourceLine?[a,b]:[b,a];
        const roleBonus=(a.role==='paid'&&b.role==='paid')?20:((a.role==='subtotal'||b.role==='subtotal')?10:0);
        allSums.push({
          amount:fmt(sumCents).replaceAll(',',''),
          currency:cur,
          formula:ordered.map(x=>x.amount).join('+'),
          count:2,
          score:a.score+b.score+roleBonus,
          rawLines:ordered.map(x=>x.raw),
        });
      }
    }

    const tryAllSum=group=>{
      if(group.length<3||group.length>5)return false;
      const lineSet=new Set();
      let sumCents=0n;
      for(const x of group){
        if(derivedTotalUids.has(x.uid))return false;
        if(lineSet.has(x.sourceLine))return false;
        lineSet.add(x.sourceLine);
        sumCents+=x.cents;
      }
      if(sumCents<=0n||sumCents>MAX_AMOUNT_CENTS)return false;
      if(singleCentsSet.has(sumCents))return false;
      const ordered=[...group].sort((a,b)=>a.sourceLine-b.sourceLine);
      const maxScore=Math.max(...ordered.map(x=>x.score));
      allSums.push({
        amount:fmt(sumCents).replaceAll(',',''),
        currency:cur,
        formula:ordered.map(x=>x.amount).join('+'),
        count:ordered.length,
        score:maxScore*2+25,
        rawLines:ordered.map(x=>x.raw),
      });
      return true;
    };

    const paidGroup=pool.filter(x=>x.role==='paid');
    const paidDistinct=new Set(paidGroup.map(x=>x.cents)).size===paidGroup.length;
    let addedAll=false;
    if(paidGroup.length>=3&&paidGroup.length<=5&&paidDistinct){
      addedAll=tryAllSum(paidGroup);
    }
    if(!addedAll&&unlabeledItemCount>=3&&unlabeledItemCount<=5){
      const itemGroup=pool.filter(x=>x.role==='item');
      if(itemGroup.length===unlabeledItemCount)tryAllSum(itemGroup);
    }
  }

  allSums.sort((a,b)=>b.score-a.score||b.count-a.count);
  const seen=new Set(), result=[];
  for(const s of allSums){
    const k=s.currency+':'+s.amount;
    if(seen.has(k))continue;
    seen.add(k);
    result.push(s);
    if(result.length>=2)break;
  }
  return result;
}

function extractAmountSuggestions(text){
  const labels=[
    [/實[際付支][際支付款]{0,4}金額|实[际付支][际支付款]{0,4}金额|[實实]付[款金額额]{0,3}|[實实]收|付款金[額额]|支付金[額额]|(?:amount paid|paid amount)/gi,100,'實付字樣','paid'],
    [/總[收計计金額额]{1,5}|总[收計计金額额]{1,5}|合[計计]|小[計计]|應付|应付|訂單金額|订单金额|(?:grand total|total)/gi,54,'合計／訂單，核對實付','total'],
  ];
  const lines=text.normalize('NFKC').split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  const found=[];
  let nextUid=1;
  const customCodes=[...customCurrencies.map(c=>c.code)].sort((a,b)=>b.length-a.length);
  const customMatchers=customCodes.map(code=>[code,new RegExp('(?<![A-Za-z0-9])'+code+'(?![A-Za-z0-9])','i')]);
  const customPrefixParts=customCodes.map(c=>/\d$/.test(c)?c+'(?:\\s*\\$|(?=[\\s:：]))':c+'(?:\\s*\\$)?(?![A-Za-z])');
  const customPrefix=customCodes.length?'|(?<![A-Za-z0-9])(?:'+customPrefixParts.join('|')+')':'';
  const customSuffix=customCodes.length?'|(?<![A-Za-z])(?:'+customCodes.join('|')+')(?![A-Za-z0-9])':'';
  const customTag=customCodes.length?'|(?<![A-Za-z0-9])(?:'+customCodes.join('|')+')(?![A-Za-z0-9])':'';
  const amountRe=new RegExp(
    '(MOP(?:\\s*\\$)?|HKD|HK\\s*\\$|CNY|RMB|[¥￥$]|人民[幣币]|澳[門门][幣币元]|港[幣币元]'+customPrefix+')?\\s*'+
    '(\\d{1,3}(?:,\\d{3})+(?:[.]\\d{1,2})?|\\d{1,10}(?:[.]\\d{1,2})?)(?![\\d./%-])\\s*'+
    '(MOP|HKD|CNY|RMB|人民[幣币]|澳[門门][幣币元]|港[幣币元]'+customSuffix+')?','gi'
  );
  const splitFixRe=new RegExp('((?:MOP|HKD|CNY|RMB|[¥￥$]'+customTag+')\\s*[:：]?\\s*[0-9]+)\\s+(?=[0-9]+\\.[0-9]{1,2}(?:\\s|$))','gi');
  const nextLineRe=new RegExp('^\\s*(?:[¥￥$]\\s*|(?:MOP|HKD|CNY|RMB'+customTag+')\\s*)?\\d[\\d,.]*\\s*(?:MOP|HKD|CNY|RMB'+customTag+')?\\s*$','i');
  const mop=/MOP|澳[門门][幣币元]|葡[幣币]/i,hkd=/HKD|HK\s*\$|港[幣币元]/i,cny=/CNY|RMB|人民[幣币]|[¥￥]/i;
  const cnyExplicit=/CNY|RMB|人民[幣币]/i;
  const docHasBuiltin=mop.test(text)||hkd.test(text)||cnyExplicit.test(text)||(/[¥￥]/.test(text)&&/[实发拼货宝邮]|人民[幣币]/.test(text));
  const docCustomHits=docHasBuiltin?[]:customMatchers.filter(([,re])=>re.test(text)).map(([code])=>code);
  const docFallbackCustom=docCustomHits.length===1?docCustomHits[0]:'';
  function currency(s){
    const customHit=customMatchers.filter(([,re])=>re.test(s));
    const useCny=/[¥￥]/.test(s)&&!cnyExplicit.test(s)&&!/[实发拼货宝邮]|人民[幣币]/.test(text)?null:cny;
    const match=[['MOP',mop],['HKD',hkd],...(useCny?[['CNY',useCny]]:[]),...customMatchers].filter(([,re])=>re.test(s));
    if(match.length===1)return match[0][0];
    if(customHit.length===1&&!mop.test(s)&&!hkd.test(s)&&!cnyExplicit.test(s))return customHit[0][0];
    return '';
  }
  function collect(part, raw, score, type, contextual=false, role='item', sourceLine=0){
    for(const m of part.matchAll(amountRe)){
      const mstart=m.index, lead=part.slice(0,mstart), amount=integer(m[2],2);
      if(amount===null||amount===0n||amount>MAX_AMOUNT_CENTS||/\d[\d.,:/-]*$/.test(lead))continue;
      if(!m[1]&&!m[3]&&(!contextual||/退款|優惠|优惠|折扣|運費|运费|數量|数量/.test(lead)))continue;
      let cur=currency((m[1]||'')+' '+(m[3]||''));
      if(!cur&&docFallbackCustom)cur=docFallbackCustom;
      const isDeduction=NEG_LEAD_RE.test(lead)||DEDUCTION_RE.test(raw);
      found.push({
        uid:nextUid++,
        amount:fmt(amount).replaceAll(',',''),
        cents:amount,
        currency:cur,
        score:score+(cur?15:0)+(m[2].includes('.')?3:0),
        type,
        raw,
        role,
        sourceLine,
        isDeduction,
      });
      if(contextual)break;
    }
  }
  for(const [i,line] of lines.entries()){
    if(/^(?:[實实]付[价價]|单价|單價)|退款金[額额]|已退款|找[續续零]|折扣金[額额]|[積积]分[值價价]/.test(line.replace(/\s/g,'')))continue;
    const compact=line.replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g,'').replace(/\b[MW][Oo0][Pp]\b/g,'MOP');
    let labeled=false;
    for(const [re,score,type,baseRole] of labels){
      re.lastIndex=0;
      const m=re.exec(compact);
      if(!m)continue;
      labeled=true;
      const roleCtx=compact.slice(Math.max(0,m.index-4),m.index+m[0].length);
      const role=baseRole==='total'&&SUBTOTAL_RE.test(roleCtx)?'subtotal':baseRole;
      const after=compact.slice(m.index+m[0].length).replace(splitFixRe,'$1');
      const before=found.length;
      collect(after,line,score,type,true,role,i);
      if(found.length===before&&/^\s*[:：]?\s*$/.test(after)&&nextLineRe.test(lines[i+1]||'')){
        collect(lines[i+1],line+' / '+lines[i+1],score-6,type,true,role,i+1);
      }
      break;
    }
    if(!labeled)collect(compact,line,25,'金額字樣，請核對',false,'item',i);
  }
  const sorted=[...found].sort((a,b)=>b.score-a.score);
  const keys=new Set(), hints=[];
  for(const x of sorted){
    const k=x.currency+':'+x.amount;
    if(keys.has(k))continue;
    keys.add(k);
    hints.push({amount:x.amount,currency:x.currency,score:x.score,type:x.type,raw:x.raw});
    if(hints.length>=4)break;
  }
  const sumHints=buildSumHints(found);
  return {hints,sumHints};
}
function extractAmounts(text){return extractAmountSuggestions(text).hints}

function timeout(p,ms){let timer;return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('OCR timeout')),ms)})]).finally(()=>clearTimeout(timer))}
function improveContrast(canvas){
  const ctx=canvas.getContext('2d'), pixels=ctx.getImageData(0,0,canvas.width,canvas.height), data=pixels.data;
  let dark=0,n=0;
  for(let i=0;i<data.length;i+=148){if((data[i]+data[i+1]+data[i+2])/3<98)dark++;n++}
  const inverted=dark/n>.58, lo=inverted?105:105, hi=inverted?224:232;
  for(let i=0;i<data.length;i+=4){
    let v=.299*data[i]+.587*data[i+1]+.114*data[i+2];if(inverted)v=255-v;
    data[i]=data[i+1]=data[i+2]=(v-lo)*255/(hi-lo);
  }
  ctx.putImageData(pixels,0,0);
}
async function startOCR(){
  const workerUrl=new URL('vendor/ocr-worker.js',window.location.href).href;
  return await timeout(Tesseract.createWorker('chi_tra+chi_sim',1,{
    workerPath:workerUrl,workerBlobURL:false,cacheMethod:'none',
    langPath:'https://bundled.invalid/models',gzip:true,
    errorHandler:e=>console.error(e),
  }),30000);
}
async function scanBatch(rows){
  if(initPromise)await initPromise;
  if(scanning||importing||exporting||!rows.length)return;
  scanning=true;drawCards();const progress=$('ocrStatus');progress.textContent='正在啟動離線辨字…';
  let completed=0;
  try{
    ocrWorker ||= await startOCR();
    await ocrWorker.setParameters({tessedit_pageseg_mode:'11'});
    for(const [i,r] of rows.entries()){
      if(!receipts.includes(r))continue;
      progress.textContent='辨字中 '+(i+1)+' / '+rows.length+' · '+r.name;
      const canvas=await withWorkImage(r,async img=>{
        const c=rasterImage(img,r.poly,2100);
        improveContrast(c);
        return c;
      });
      let res;
      try{
        res=await timeout(ocrWorker.recognize(canvas),45000);
      }finally{
        canvas.width=canvas.height=1;
      }
      const text=res.data.text.trim(), {hints,sumHints}=extractAmountSuggestions(text);
      r.ocr={text,hints,sumHints,error:hints.length||sumHints.length?'':'未搵到可靠金額，請查看原相並手動填寫。'};
      scheduleReceiptMetaSave(r);
      completed++;
    }
    await writeQueue;
    progress.textContent='已辨字 '+completed+' 張；請按原相核對金額及幣種。';
  }catch(e){
    console.error(e);
    if(ocrWorker)ocrWorker.terminate();
    ocrWorker=null;
    progress.textContent='辨字中斷（已處理 '+completed+' 張）。可以重試或手動輸入。';
  }finally{scanning=false;drawCards()}
}
$('scan').onclick=()=>scanBatch([...receipts]);

async function signature(f){
  if(!globalThis.crypto?.subtle)return [f.name,f.size,f.lastModified].join(':');
  const bytes=await crypto.subtle.digest('SHA-256',await f.arrayBuffer());return Array.from(new Uint8Array(bytes)).join('.');
}
function canvasToBlob(c, type='image/jpeg', quality=0.91){
  return new Promise((ok,no)=>c.toBlob(b=>b?ok(b):no(new Error('Image encode error')),type,quality));
}
async function buildWorkingCopy(img, sourceBlob, isHeic){
  const w=img.naturalWidth, h=img.naturalHeight, longEdge=Math.max(w,h);
  let workBlob=null;
  if(!isHeic&&longEdge<=WORK_MAX_EDGE&&sourceBlob.size<=DIRECT_STORE_MAX_BYTES){
    workBlob=sourceBlob;
  }else if(isHeic&&longEdge<=WORK_MAX_EDGE&&sourceBlob.type==='image/jpeg'&&sourceBlob.size<=WORK_MAX_BYTES){
    workBlob=sourceBlob;
  }else{
    const c=rasterImage(img,null,WORK_MAX_EDGE);
    try{workBlob=await canvasToBlob(c,'image/jpeg',WORK_JPEG_QUALITY)}
    finally{c.width=c.height=1}
  }
  if(workBlob.size>WORK_MAX_BYTES){
    const ladder=[[2560,0.85],[2200,0.85],[2048,0.80],[1800,0.75],[1600,0.72],[1400,0.68]];
    for(const [edge,q] of ladder){
      const c=rasterImage(img,null,edge);
      try{workBlob=await canvasToBlob(c,'image/jpeg',q)}
      finally{c.width=c.height=1}
      if(workBlob.size<=WORK_MAX_BYTES)break;
    }
    if(workBlob.size>WORK_MAX_BYTES){
      const err=new Error('Work copy too large');
      err.code='WORK_TOO_LARGE';
      throw err;
    }
  }
  const tc=rasterImage(img,null,THUMB_MAX_EDGE);
  let thumbBlob;
  try{thumbBlob=await canvasToBlob(tc,'image/jpeg',THUMB_JPEG_QUALITY)}
  finally{tc.width=tc.height=1}
  return {workBlob,thumbBlob,width:w,height:h};
}

async function addFiles(list){
  if(initPromise)await initPromise;
  if(importing||!list.length)return;
  importing=true;refresh();
  const skipped=[], dup=[], tooBig=[], largeWarn=[], blocked=[];
  for(const file of list){
    status('正在讀取相片…');let tempUrl=null;
    try{
      if(file.size>IMPORT_MAX_BYTES){tooBig.push(file.name);continue}
      if(file.size>IMPORT_WARN_BYTES)largeWarn.push(file.name);
      const sig=await signature(file);
      if(receipts.some(r=>r.sig===sig)){dup.push(file.name);continue}
      let isHeic=/\.(heic|heif)$/i.test(file.name)||/^image\/hei[cf]/i.test(file.type);
      let sourceBlob=file, img=null;
      tempUrl=URL.createObjectURL(file);
      try{
        img=await decode(tempUrl);
      }catch(error){
        if(!isHeic&&!(await HeicTo.isHeic(file)))throw error;
        isHeic=true;
        URL.revokeObjectURL(tempUrl);tempUrl=null;
        status('正在本機解碼 HEIC／HEIF…');
        sourceBlob=await timeout(HeicTo({blob:file,type:'image/jpeg',quality:WORK_JPEG_QUALITY}),30000);
        tempUrl=URL.createObjectURL(sourceBlob);
        img=await decode(tempUrl);
      }
      const {workBlob,thumbBlob,width,height}=await buildWorkingCopy(img,sourceBlob,isHeic);
      URL.revokeObjectURL(tempUrl);tempUrl=null;img=null;

      const ts=Date.now();
      const thumbUrl=URL.createObjectURL(thumbBlob);
      const rec={
        id:newId(),
        name:file.name,
        sig,
        amount:'',
        currency:'',
        poly:null,
        ocr:null,
        workSize:workBlob.size,
        thumbSize:thumbBlob.size,
        totalBytes:workBlob.size+thumbBlob.size,
        width,
        height,
        createdAt:ts,
        updatedAt:ts,
        persisted:false,
        thumbUrl,
        _workBlob:null,
        _thumbBlob:null,
      };
      receipts.push(rec);
      const res=await persistNewReceipt(rec,workBlob,thumbBlob);
      if(res.blocked)blocked.push(file.name);
    }catch(err){
      if(tempUrl)URL.revokeObjectURL(tempUrl);
      if(err?.code==='WORK_TOO_LARGE')tooBig.push(file.name);
      else skipped.push(file.name);
    }
  }
  importing=false;drawCards();tellState();refreshCacheUI();
  const messages=[];
  if(tooBig.length)messages.push('超過 25 MB 上限（或壓縮後仍逾 3 MB）已略過：'+tooBig.join('、'));
  if(skipped.length)messages.push('讀唔到（可先轉成 JPG）：'+skipped.join('、'));
  if(dup.length)messages.push('已略過重複檔案：'+dup.join('、'));
  if(largeWarn.length)messages.push('超過 10 MB，已自動縮放壓縮為工作副本：'+largeWarn.join('、'));
  if(blocked.length)messages.push('已達暫存上限，以下單據僅留目前頁面記憶體：'+blocked.join('、'));
  if(messages.length)status(messages.join('；')+'。',!!(skipped.length||tooBig.length||blocked.length));
}

$('files').onchange=e=>{const list=Array.from(e.target.files);e.target.value='';addFiles(list)};
for(const type of ['dragover','dragleave','drop'])$('drop').addEventListener(type,e=>{
  e.preventDefault();$('drop').classList.toggle('over',type==='dragover');
  if(type==='drop')addFiles(Array.from(e.dataTransfer.files));
});
for(const id of ['start','end','cny','hkd','layout'])$(id).oninput=()=>{scheduleDraftSave();refresh();tellState()};

function shouldWarnBeforeUnload(){
  if(importing||exporting||pendingWrites>0)return true;
  if(!receipts.length)return false;
  if(!isCachingActive())return dirty;
  if(cacheWriteFailed||cacheWriteBlocked||receipts.some(r=>!r.persisted))return true;
  return false;
}
window.addEventListener('beforeunload',e=>{if(shouldWarnBeforeUnload()){e.preventDefault();e.returnValue=''}});

function releaseCropUrl(){
  if(cropObjectUrl){URL.revokeObjectURL(cropObjectUrl);cropObjectUrl=null}
  $('source').removeAttribute('src');
}
async function openCrop(r){
  if(importing||exporting||scanning)return;
  const blob=await getWorkBlob(r);
  if(!blob){status('找不到此單據嘅工作原圖，請重新匯入。',true);return}
  releaseCropUrl();
  cropItem=r;
  points=r.poly?r.poly.map(p=>[...p]):[];
  cropObjectUrl=URL.createObjectURL(blob);
  const srcImg=$('source');
  srcImg.src=cropObjectUrl;
  try{await srcImg.decode?.()}catch{}
  $('crop').showModal();
  updateCrop();
}
function validPoly(p){
  if(p.length<4)return false;
  let sign=0;
  for(let i=0;i<p.length;i++){
    const a=p[i],b=p[(i+1)%p.length];
    if(Math.hypot(b[0]-a[0],b[1]-a[1])<.007)return false;
    for(let j=0;j<p.length;j++){
      if(j===i||j===(i+1)%p.length)continue;
      const k=p[j],cross=(b[0]-a[0])*(k[1]-a[1])-(b[1]-a[1])*(k[0]-a[0]);
      if(Math.abs(cross)<.000002)continue;
      if(sign&&Math.sign(cross)!==sign)return false; sign=Math.sign(cross);
    }
  }
  return sign!==0;
}
function updateCrop(){
  const svg=$('overlay'), ns='http://www.w3.org/2000/svg';
  svg.replaceChildren();
  const shape=document.createElementNS(ns,points.length>=3?'polygon':'polyline');
  shape.setAttribute('points',points.map(([x,y])=>[x*1000,y*1000].join(',')).join(' '));
  for(const [k,v] of Object.entries({'fill':points.length>=3?'#00ce831c':'none','stroke':'#06c880','stroke-width':'3','vector-effect':'non-scaling-stroke'}))shape.setAttribute(k,v);
  svg.append(shape);for(const [x,y] of points){const dot=document.createElementNS(ns,'circle');dot.setAttribute('cx',x*1000);dot.setAttribute('cy',y*1000);dot.setAttribute('r',8);dot.setAttribute('fill','#24e297');svg.append(dot);}
  $('apply').disabled=!validPoly(points);$('undo').disabled=!points.length;
  $('cropStatus').textContent=`已選 ${points.length} 點`+(points.length>=4&&!validPoly(points)?' · 請順序沿邊點選，唔好交叉。':'');
}
$('stage').onclick=e=>{if(points.length>=16)return;const b=$('source').getBoundingClientRect();if(!b.width||!b.height)return;
  points.push([Math.min(1,Math.max(0,(e.clientX-b.left)/b.width)),Math.min(1,Math.max(0,(e.clientY-b.top)/b.height))]);updateCrop()};
$('undo').onclick=()=>{points.pop();updateCrop()};$('clear').onclick=()=>{points=[];updateCrop()};
$('cancel').onclick=()=>$('crop').close();
$('crop').addEventListener('close',()=>{releaseCropUrl();cropItem=null});

async function updateReceiptThumbAfterCrop(item, nextPoly){
  const srcImg=$('source');
  if(!srcImg.naturalWidth||!srcImg.naturalHeight)return;
  const c=rasterImage(srcImg,nextPoly,THUMB_MAX_EDGE);
  let newThumbBlob;
  try{newThumbBlob=await canvasToBlob(c,'image/jpeg',THUMB_JPEG_QUALITY)}
  finally{c.width=c.height=1}
  if(item.thumbUrl)URL.revokeObjectURL(item.thumbUrl);
  item.poly=nextPoly;
  item.thumbUrl=URL.createObjectURL(newThumbBlob);
  item.thumbSize=newThumbBlob.size;
  item.totalBytes=item.workSize+item.thumbSize;
  $('crop').close();
  drawCards();
  await persistReceiptCrop(item,newThumbBlob);
}
$('restore').onclick=async()=>{
  if(!cropItem)return;
  await updateReceiptThumbAfterCrop(cropItem,null);
};
$('apply').onclick=async()=>{
  if(!cropItem||!validPoly(points))return;
  await updateReceiptThumbAfterCrop(cropItem,points.map(p=>[...p]));
};

function rasterImage(img, poly, max){
  const w=img.naturalWidth,h=img.naturalHeight,p=poly;
  const left=p?Math.min(...p.map(a=>a[0])):0,top=p?Math.min(...p.map(a=>a[1])):0;
  const right=p?Math.max(...p.map(a=>a[0])):1,bottom=p?Math.max(...p.map(a=>a[1])):1;
  const scale=Math.min(1,max/Math.max((right-left)*w,(bottom-top)*h));
  const c=document.createElement('canvas');c.width=Math.max(1,Math.round((right-left)*w*scale));c.height=Math.max(1,Math.round((bottom-top)*h*scale));
  const ctx=c.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,c.width,c.height);
  if(p){ctx.beginPath();p.forEach(([x,y],i)=>ctx[i?'lineTo':'moveTo']((x-left)*w*scale,(y-top)*h*scale));ctx.closePath();ctx.clip()}
  ctx.drawImage(img,-left*w*scale,-top*h*scale,w*scale,h*scale);return c;
}
function jpeg(c){return canvasToBlob(c,'image/jpeg',.92)}
function pdfWriter(){
  const enc=new TextEncoder(), parts=[], offsets=[0];let length=0,count=0;
  const put=d=>{const bytes=typeof d==='string'?enc.encode(d):d;parts.push(bytes);length+=bytes instanceof Blob?bytes.size:bytes.byteLength};
  put('%PDF-1.4\n');
  return {id:()=>++count, obj(n,body,stream=null){offsets[n]=length;put(n+' 0 obj\n'+body);
    if(stream!==null){put('\nstream\n');put(stream);put('\nendstream')}put('\nendobj\n')},
    finish(root){const xref=length;put(`xref\n0 ${count+1}\n0000000000 65535 f \n`);
      for(let i=1;i<=count;i++){if(!offsets[i])throw Error('Missing PDF object');put(String(offsets[i]).padStart(10,'0')+' 00000 n \n')}
      put(`trailer\n<< /Size ${count+1} /Root ${root} 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
      return new Blob(parts,{type:'application/pdf'});
    }
  };
}
const num=n=>String(+n.toFixed(3));
function pdfText(text,x,y,size,bold=false){const safe=text.replace(/[()\\]/g,'\\$&');return `BT /${bold?'B':'F'} ${size} Tf 1 0 0 1 ${num(x)} ${num(y)} Tm (${safe}) Tj ET\n`}
async function makePDF(list, range, totals, small){
  const pdf=pdfWriter(), root=pdf.id(), tree=pdf.id(), regular=pdf.id(),bold=pdf.id(), pages=[];
  pdf.obj(root,`<< /Type /Catalog /Pages ${tree} 0 R >>`);
  for(const [id,font] of [[regular,'Helvetica'],[bold,'Helvetica-Bold']])pdf.obj(id,`<< /Type /Font /Subtype /Type1 /BaseFont /${font} >>`);
  const [w,h,cols,rows]=small?[595.276,841.89,3,2]:[841.89,1190.55,4,3], cap=cols*rows;
  const vals=[...Object.entries(totals.a),['TOTAL MOP',totals.total]];
  const margin=28,gap=10,maxPerRow=small?5:6;
  const boxRows=Math.ceil(vals.length/maxPerRow), perRow=Math.ceil(vals.length/boxRows);
  const boxH=boxRows===1?48:38, rowGap=6;
  const headerBottom=h-67-boxRows*boxH-(boxRows-1)*rowGap;
  const top=headerBottom-14, cw=(w-2*margin-(cols-1)*gap)/cols, ch=(top-margin-(rows-1)*gap)/rows;
  const enc=new TextEncoder();
  for(let start=0;start<list.length;start+=cap){
    const pg=pdf.id(), content=pdf.id();pages.push(pg);let res='', s='0.09 0.16 0.23 rg\n';
    s+=pdfText(range.join(' to ')+'  |  Receipts',margin,h-46,small?18:24,true);
    s+=pdfText(`${pages.length}/${Math.ceil(list.length/cap)}`,w-margin-30,h-46,10);
    for(const [i,[k,v]] of vals.entries()){
      const row=Math.floor(i/perRow), col=i%perRow, colsInRow=Math.min(perRow,vals.length-row*perRow);
      const tw=(w-2*margin-(colsInRow-1)*gap)/colsInRow, x=margin+col*(tw+gap);
      const by=h-67-(row+1)*boxH-row*rowGap, isTotal=i===vals.length-1, fv=fmt(v);
      const fs=fv.length>13||tw<105?10:(boxH<44?12:15);
      s+=`${isTotal?'0.86 0.94 0.92':'0.94 0.96 0.97'} rg ${num(x)} ${num(by)} ${num(tw)} ${boxH} re f\n0.09 0.16 0.23 rg\n`;
      s+=pdfText(k,x+10,by+boxH-17,9,true)+pdfText(fv,x+10,by+11,fs,true);
    }
    for(const [i,r] of list.slice(start,start+cap).entries()){
      const rendered=await withWorkImage(r,async img=>{
        const c=rasterImage(img,r.poly,2200);
        try{
          const data=await jpeg(c);
          return {width:c.width,height:c.height,data};
        }finally{c.width=c.height=1}
      });
      const id=pdf.id(), key='I'+i;
      pdf.obj(id,`<< /Type /XObject /Subtype /Image /Width ${rendered.width} /Height ${rendered.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${rendered.data.size} >>`,rendered.data);res+=`/${key} ${id} 0 R `;
      const x=margin+(i%cols)*(cw+gap), y=top-(Math.floor(i/cols)+1)*ch-Math.floor(i/cols)*gap;
      const sc=Math.min((cw-12)/rendered.width,(ch-36)/rendered.height), dw=rendered.width*sc,dh=rendered.height*sc;
      s+=`0.84 0.88 0.90 RG .55 w ${[x,y,cw,ch].map(num).join(' ')} re S\nq ${[dw,0,0,dh,x+(cw-dw)/2,y+27+(ch-36-dh)/2].map(num).join(' ')} cm /${key} Do Q\n`;
      s+=pdfText(String(start+i+1).padStart(2,'0'),x+9,y+11,8)+pdfText(r.currency+' '+fmt(integer(r.amount,2)),x+36,y+10,11,true);
    }
    const sBytes=enc.encode(s);
    pdf.obj(content,`<< /Length ${sBytes.byteLength} >>`,sBytes);
    pdf.obj(pg,`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${w} ${h}] /Contents ${content} 0 R /Resources << /Font << /F ${regular} 0 R /B ${bold} 0 R >> /XObject << ${res} >> >> >>`);
  }
  pdf.obj(tree,`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map(id=>id+' 0 R').join(' ')}] >>`);
  return pdf.finish(root);
}
function showPreview(){
  const root=$('previewFrame'), range=period(), {a,total}=getTotals(), cap=+$('layout').value, cols=cap===6?3:4;
  root.replaceChildren();
  for(let start=0;start<receipts.length;start+=cap){
    const block=el('section','proof'), grid=el('div','proof-grid');
    grid.style.gridTemplateColumns=`repeat(${cols}, minmax(0,1fr))`;
    block.append(el('div','proof-label',`${range.join(' 至 ')} · 第 ${1+start/cap} / ${Math.ceil(receipts.length/cap)} 頁`));
    block.append(el('div','note',[...Object.entries(a),['總 MOP',total]].map(([k,v])=>k+' '+fmt(v)).join(' · ')));
    for(const [i,r] of receipts.slice(start,start+cap).entries()){
      const cell=el('div','proof-cell'),img=el('img');img.src=r.thumbUrl||'';img.alt=r.name;
      cell.append(img,el('small','',`${start+i+1}. ${r.currency} ${fmt(integer(r.amount,2))}`));grid.append(cell);
    }
    block.append(grid);root.append(block);
  }
  $('preview').showModal();
}
async function output(){
  const range=period(), totals=getTotals();if(exporting||importing||!range||!receipts.length||totals.missing||totals.rateError)return;
  exporting=true;refresh();status('正在生成 PDF…');
  try{
    const pdf=await makePDF(receipts.map(r=>({...r})),range,totals,$('layout').value==='6'), url=URL.createObjectURL(pdf);
    const a=el('a');a.href=url;a.download='Receipts_'+range.join('_to_')+'.pdf';document.body.append(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),60000);
    dirty=false;
    const pdfBanner=$('pdfClearBanner');
    if(pdfBanner){
      const msg=pdfBanner.querySelector('span');
      if(msg)msg.textContent=isCachingActive()
        ?'PDF 已下載；單據仍暫存於本機，完成核對後可一鍵清空。'
        :'PDF 已下載；單據仍留於目前頁面，完成核對後可一鍵清空。';
      pdfBanner.hidden=false;
    }
    tellState();
  }catch(e){status('未能生成 PDF，請試用較細嘅相片或重新匯入。',true);console.error(e)}
  finally{exporting=false;refresh()}
}

function openClearAllConfirm(){
  if(!receipts.length||importing||exporting||scanning)return;
  const txt=$('confirmClearText');
  const scope=isCachingActive()?'本機暫存及目前頁面':'目前頁面';
  if(txt)txt.textContent=`將清空${scope}嘅 ${receipts.length} 張單據同相片，無法復原；自訂貨幣及匯率會保留。`;
  $('confirmClear').showModal();
}

$('save').onclick=output;$('see').onclick=showPreview;
$('closePreview').onclick=()=>$('preview').close();
$('preview').onclose=()=>$('previewFrame').replaceChildren();
$('clearAll').onclick=openClearAllConfirm;
$('cancelClear').onclick=()=>$('confirmClear').close();
$('doClear').onclick=async()=>{$('confirmClear').close();await clearAllReceipts()};
$('pdfClearBtn').onclick=openClearAllConfirm;
$('pdfClearDismiss').onclick=()=>{$('pdfClearBanner').hidden=true};
$('expiryClear').onclick=()=>clearAllReceipts('已清空逾期草稿（自訂貨幣已保留）。');
$('expiryKeep').onclick=()=>{
  dismissExpiryBanner();
  scheduleDraftSave();
  status('已繼續保留草稿並更新最後操作時間。');
};
$('tabReloadBtn').onclick=async()=>{
  $('tabConflictBanner').hidden=true;
  await hydrateDraftFromIDB();
  await estimateStorage();
  drawCards();tellState();refreshCacheUI();
  status('已重新載入最新本機草稿。');
};
$('tabIgnoreBtn').onclick=()=>{
  tabConflictIgnored=true;
  $('tabConflictBanner').hidden=true;
};
$('retentionMode').onchange=e=>handleRetentionChange(e.target.value);
$('currencyForm').onsubmit=e=>{
  e.preventDefault();
  if(addCustomCurrency($('newCurCode').value,$('newCurRate').value)){
    $('newCurCode').value='';$('newCurRate').value='';$('newCurCode').focus();
  }
};

async function initApp(){
  customCurrencies=loadCustomCurrencies();
  retentionMode=loadPrefs().retention;
  if($('retentionMode'))$('retentionMode').value=retentionMode;
  if(!storageAvailable)setCurrencyMsg('本機儲存不可用，自訂貨幣僅暫存於目前頁面。');
  renderCustomRates();
  initBroadcast();
  await openCacheDB();
  if(isCachingActive()){
    await hydrateDraftFromIDB();
    await estimateStorage();
  }
  drawCards();
  tellState();
  refreshCacheUI();
}
initPromise=initApp();
