'use strict';
const $ = x => document.getElementById(x);
const CURRENCY_STORAGE_KEY='si-tools.receipt-organizer.currencies';
const BUILTIN_CURRENCIES=['MOP','CNY','HKD'];
const BUILTIN_SET=new Set(BUILTIN_CURRENCIES);
const CUSTOM_CODE_RE=/^[A-Z][A-Z0-9]{1,4}$/;
const receipts = [];
let customCurrencies=[], storageAvailable=true;
let importing=false, exporting=false, cropItem=null, points=[], dirty=false, scanning=false, ocrWorker=null;
const now=new Date(), month=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;
$('start').value=$('end').value=month;
function status(s, error=false){$('status').textContent=s;$('status').className=error?'error':''}
function setCurrencyMsg(s, error=false){const m=$('currencyMsg');if(!m)return;m.textContent=s;m.className=error?'note error':'note'}
function allCurrencies(){return [...BUILTIN_CURRENCIES,...customCurrencies.map(c=>c.code)]}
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
function drawCards(){
  $('cards').replaceChildren(...receipts.map((r,index)=>{
    const card=el('article'), name=el('div','name',`${String(index+1).padStart(2,'0')} · ${r.name}`);name.title=r.name;
    const img=el('img','thumb');img.src=r.thumb||r.url;img.alt=r.name;
    const fields=el('div','fields'), m=el('label','','金額'), n=el('label','','幣種'), amount=el('input'), cur=el('select');
    amount.inputMode='decimal';amount.placeholder='例如 118.30';amount.value=r.amount;
    for(const k of ['', ...allCurrencies()]){const o=el('option','',k||'待選');o.value=k;cur.append(o)}cur.value=r.currency;
    amount.oninput=()=>{r.amount=amount.value;dirty=true;refresh();tellState()};cur.onchange=()=>{r.currency=cur.value;dirty=true;refresh();tellState()};
    m.append(amount);n.append(cur);fields.append(m,n);
    const a=el('div','actions');
    const move=delta=>{const j=index+delta;[receipts[index],receipts[j]]=[receipts[j],receipts[index]];dirty=true;drawCards()};
    const up=button('↑',()=>move(-1)),down=button('↓',()=>move(1));up.title='向前移';down.title='向後移';up.disabled=index===0;down.disabled=index===receipts.length-1;
    const read=button('辨字',()=>scanBatch([r]));read.disabled=scanning;
    a.append(button(r.poly?'調整去背':'去背',()=>openCrop(r)),read,up,down,button('移除',()=>{
      URL.revokeObjectURL(r.url);receipts.splice(receipts.indexOf(r),1);dirty=true;drawCards();tellState()
    },'danger'));
    card.append(name,img,fields,a);
    if(r.ocr){
      const review=el('div','ocrbox');review.append(el('div','',r.ocr.error||'辨字建議（未計入總額）'));
      for(const hint of r.ocr.hints||[]){
        const label=(hint.currency||'幣種待選')+' '+hint.amount+' · '+hint.type;
        const take=button('用 '+label,()=>{
          r.amount=hint.amount;r.currency=hint.currency||'';dirty=true;drawCards();tellState();
        });
        take.title=hint.raw;review.append(take);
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
function extractAmounts(text){
  const labels=[
    [/實[際付支][際支付款]{0,4}金額|实[际付支][际支付款]{0,4}金额|[實实]付[款金額额]{0,3}|[實实]收|付款金[額额]|支付金[額额]|(?:amount paid|paid amount)/gi,100,'實付字樣'],
    [/總[收計计金額额]{1,5}|总[收計计金額额]{1,5}|合[計计]|小[計计]|應付|应付|訂單金額|订单金额|(?:grand total|total)/gi,54,'合計／訂單，核對實付'],
  ];
  const lines=text.normalize('NFKC').split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  const found=[];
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
  function collect(part, raw, score, type, contextual=false){
    for(const m of part.matchAll(amountRe)){
      const mstart=m.index, lead=part.slice(0,mstart), amount=integer(m[2],2);
      if(amount===null||amount===0n||amount>99999999n||/\d[\d.,:/-]*$/.test(lead))continue;
      if(!m[1]&&!m[3]&&(!contextual||/退款|優惠|优惠|折扣|運費|运费|數量|数量/.test(lead)))continue;
      let cur=currency((m[1]||'')+' '+(m[3]||''));
      if(!cur&&docFallbackCustom)cur=docFallbackCustom;
      found.push({amount:fmt(amount).replaceAll(',',''),currency:cur,score:score+(cur?15:0)+(m[2].includes('.')?3:0),type,raw});
      if(contextual)break;
    }
  }
  for(const [i,line] of lines.entries()){
    if(/^(?:[實实]付[价價]|单价|單價)|退款金[額额]|已退款|找[續续零]|折扣金[額额]|[積积]分[值價价]/.test(line.replace(/\s/g,'')))continue;
    const compact=line.replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g,'').replace(/\b[MW][Oo0][Pp]\b/g,'MOP');
    let labeled=false;
    for(const [re,score,type] of labels){
      re.lastIndex=0;
      const m=re.exec(compact);
      if(!m)continue;
      labeled=true;
      const after=compact.slice(m.index+m[0].length).replace(splitFixRe,'$1');
      const before=found.length;
      collect(after,line,score,type,true);
      if(found.length===before&&/^\s*[:：]?\s*$/.test(after)&&nextLineRe.test(lines[i+1]||'')){
        collect(lines[i+1],line+' / '+lines[i+1],score-6,type,true);
      }
      break;
    }
    if(!labeled)collect(compact,line,25,'金額字樣，請核對');
  }
  found.sort((a,b)=>b.score-a.score);
  const keys=new Set();
  return found.filter(x=>{const k=x.currency+':'+x.amount;if(keys.has(k))return false;keys.add(k);return true}).slice(0,4);
}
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
  if(scanning||importing||exporting||!rows.length)return;
  scanning=true;drawCards();const progress=$('ocrStatus');progress.textContent='正在啟動離線辨字…';
  let completed=0;
  try{
    ocrWorker ||= await startOCR();
    await ocrWorker.setParameters({tessedit_pageseg_mode:'11'});
    for(const [i,r] of rows.entries()){
      if(!receipts.includes(r))continue;
      progress.textContent='辨字中 '+(i+1)+' / '+rows.length+' · '+r.name;
      const img=raster({...r,poly:r.poly},2100);
      improveContrast(img);
      const res=await timeout(ocrWorker.recognize(img),45000);
      img.width=img.height=1;
      const text=res.data.text.trim(),hints=extractAmounts(text);
      r.ocr={text,hints,error:hints.length?'':'未搵到可靠金額，請查看原相並手動填寫。'};
      completed++;
    }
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
async function addFiles(list){
  if(importing)return;importing=true;refresh();const skipped=[], dup=[];
  for(const file of list){
    status('正在讀取相片…');let url;
    try{
      const sig=await signature(file);
      if(receipts.some(r=>r.sig===sig)){dup.push(file.name);continue}
      url=URL.createObjectURL(file);
      let img;
      try{img=await decode(url)}catch(error){
        if(!/\.(heic|heif)$/i.test(file.name)&&!/^image\/hei[cf]/i.test(file.type)&&!(await HeicTo.isHeic(file)))throw error;
        URL.revokeObjectURL(url);url=null;
        status('正在本機解碼 HEIC／HEIF…');
        const converted=await timeout(HeicTo({blob:file,type:'image/png'}),30000);
        url=URL.createObjectURL(converted);img=await decode(url);
      }
      receipts.push({name:file.name,img,url,sig,amount:'',currency:'',poly:null,thumb:null});dirty=true;
    }catch{if(url)URL.revokeObjectURL(url);skipped.push(file.name)}
  }
  importing=false;drawCards();tellState();
  const messages=[];
  if(skipped.length)messages.push('讀唔到（可先轉成 JPG）：'+skipped.join('、'));
  if(dup.length)messages.push('已略過重複檔案：'+dup.join('、'));
  if(messages.length)status(messages.join('；')+'。',!!skipped.length);
}
$('files').onchange=e=>{const list=Array.from(e.target.files);e.target.value='';addFiles(list)};
for(const type of ['dragover','dragleave','drop'])$('drop').addEventListener(type,e=>{
  e.preventDefault();$('drop').classList.toggle('over',type==='dragover');
  if(type==='drop')addFiles(Array.from(e.dataTransfer.files));
});
for(const id of ['start','end','cny','hkd','layout'])$(id).oninput=()=>{dirty=true;refresh();tellState()};
window.addEventListener('beforeunload',e=>{if(receipts.length&&dirty){e.preventDefault();e.returnValue=''}});
function openCrop(r){cropItem=r;points=r.poly?r.poly.map(p=>[...p]):[];$('source').src=r.url;$('crop').showModal();updateCrop()}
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
$('stage').onclick=e=>{if(points.length>=16)return;const b=$('source').getBoundingClientRect();
  points.push([Math.min(1,Math.max(0,(e.clientX-b.left)/b.width)),Math.min(1,Math.max(0,(e.clientY-b.top)/b.height))]);updateCrop()};
$('undo').onclick=()=>{points.pop();updateCrop()};$('clear').onclick=()=>{points=[];updateCrop()};
$('cancel').onclick=()=>$('crop').close();
$('restore').onclick=()=>{cropItem.poly=cropItem.thumb=null;dirty=true;$('crop').close();drawCards()};
$('apply').onclick=()=>{if(!validPoly(points))return;cropItem.poly=points.map(p=>[...p]);cropItem.thumb=raster(cropItem,480).toDataURL('image/jpeg',.88);dirty=true;$('crop').close();drawCards()};
function raster(r,max){
  const w=r.img.naturalWidth,h=r.img.naturalHeight,p=r.poly;
  const left=p?Math.min(...p.map(a=>a[0])):0,top=p?Math.min(...p.map(a=>a[1])):0;
  const right=p?Math.max(...p.map(a=>a[0])):1,bottom=p?Math.max(...p.map(a=>a[1])):1;
  const scale=Math.min(1,max/Math.max((right-left)*w,(bottom-top)*h));
  const c=document.createElement('canvas');c.width=Math.max(1,Math.round((right-left)*w*scale));c.height=Math.max(1,Math.round((bottom-top)*h*scale));
  const ctx=c.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,c.width,c.height);
  if(p){ctx.beginPath();p.forEach(([x,y],i)=>ctx[i?'lineTo':'moveTo']((x-left)*w*scale,(y-top)*h*scale));ctx.closePath();ctx.clip()}
  ctx.drawImage(r.img,-left*w*scale,-top*h*scale,w*scale,h*scale);return c;
}
function jpeg(c){return new Promise((ok,no)=>c.toBlob(b=>b?ok(b):no(new Error('JPEG error')),'image/jpeg',.92))}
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
      const c=raster(r,2200), data=await jpeg(c), id=pdf.id(), key='I'+i;
      pdf.obj(id,`<< /Type /XObject /Subtype /Image /Width ${c.width} /Height ${c.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${data.size} >>`,data);res+=`/${key} ${id} 0 R `;
      const x=margin+(i%cols)*(cw+gap), y=top-(Math.floor(i/cols)+1)*ch-Math.floor(i/cols)*gap;
      const sc=Math.min((cw-12)/c.width,(ch-36)/c.height), dw=c.width*sc,dh=c.height*sc;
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
      const cell=el('div','proof-cell'),img=el('img');img.src=r.thumb||r.url;img.alt=r.name;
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
    tellState();
  }catch(e){status('未能生成 PDF，請試用較細嘅相片或重新匯入。',true);console.error(e)}
  finally{exporting=false;refresh()}
}
$('save').onclick=output;$('see').onclick=showPreview;
$('closePreview').onclick=()=>$('preview').close();
$('preview').onclose=()=>$('previewFrame').replaceChildren();
$('currencyForm').onsubmit=e=>{
  e.preventDefault();
  if(addCustomCurrency($('newCurCode').value,$('newCurRate').value)){
    $('newCurCode').value='';$('newCurRate').value='';$('newCurCode').focus();
  }
};
customCurrencies=loadCustomCurrencies();
if(!storageAvailable)setCurrencyMsg('本機儲存不可用，自訂貨幣僅暫存於目前頁面。');
renderCustomRates();
refresh();
