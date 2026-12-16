const STORE_KEY='giacenza-app-v1';
const PURCHASE_DASHBOARD_VERSION=6;
const emptyState={items:[],history:[],inventories:[],stockItems:[],stockInfo:null,siloInventory:null,purchaseDashboards:{},typeByCode:{},groupOrder:[]};
let data=loadData();
let ocrWorkerPromise=null;
let arcaSyncing=false;
let inventoryRefreshQueued=false;
let siloSyncing=false;
let inventorySyncing=false;
let inventorySyncStatus=navigator.onLine?'Verifica inventari condivisi…':'Offline · inventari sul dispositivo';
let activeInventoryId=null;
let editingInventory=false;
let inventoryDetailRowIndex=null;
let inventoryEditNewRowDraft=null;
const countDrafts=new Map();
const siloReadingDrafts=new Map();
const $=s=>document.querySelector(s);
const today=()=>{const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`};
function loadData(){try{return {...emptyState,...JSON.parse(localStorage.getItem(STORE_KEY)||'{}')}}catch{return {...emptyState}}}
function newId(){if(globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID(); return "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) + "-" + Math.random().toString(36).slice(2)}
function save(){localStorage.setItem(STORE_KEY,JSON.stringify(data));render();$('#sync-status').textContent=inventorySyncStatus}
function inventoryRevision(inventory){return Date.parse(inventory.updatedAt||inventory.at)||0}
async function putInventory(inventory){
  const response=await fetch(`/api/inventari/${encodeURIComponent(inventory.id)}`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(inventory)});
  const result=await response.json();if(!response.ok)throw Error(result.detail||'Salvataggio inventario sul server non riuscito');return result
}
async function syncInventoryRecord(inventory){
  if(!navigator.onLine){inventorySyncStatus='Offline · inventari in attesa di sincronizzazione';$('#sync-status').textContent=inventorySyncStatus;return false}
  try{
    const saved=await putInventory(inventory),index=data.inventories.findIndex(item=>item.id===saved.id);
    if(index>=0)data.inventories[index]=saved;else data.inventories.push(saved);
    inventorySyncStatus='Inventari condivisi · server aggiornato';save();return true
  }catch(error){
    console.error('Sincronizzazione inventario:',error);inventorySyncStatus='Inventario non sincronizzato · controlla la connessione';$('#sync-status').textContent=inventorySyncStatus;
    return false
  }
}
async function syncInventories(){
  if(inventorySyncing||!navigator.onLine)return {ok:false,refreshStock:false};
  inventorySyncing=true;
  try{
    const response=await fetch('/api/inventari',{cache:'no-store'}),remote=await response.json();
    if(!response.ok)throw Error(remote.detail||'Lettura inventari condivisi non riuscita');
    if(!Array.isArray(remote))throw Error('Risposta inventari condivisi non valida');
    const merged=new Map(remote.filter(item=>item&&typeof item.id==='string').map(item=>[item.id,item]));
    for(const local of data.inventories){
      const shared=merged.get(local.id);
      if(!shared||inventoryRevision(local)>inventoryRevision(shared))merged.set(local.id,await putInventory(local))
    }
    for(const local of data.inventories){
      const shared=merged.get(local.id);
      if(!shared||inventoryRevision(local)>inventoryRevision(shared))merged.set(local.id,local)
    }
    data.inventories=[...merged.values()].sort((a,b)=>inventoryRevision(a)-inventoryRevision(b));
    const latest=latestManualInventory(),stockInfo=data.stockInfo||{};
    const refreshStock=!!latest&&(!stockInfo.manualInventoryActive||stockInfo.manualInventoryId!==latest.id||stockInfo.manualInventoryUpdatedAt!==(latest.updatedAt||latest.at));
    if(refreshStock)applyManualInventoryLocally(latest);
    localStorage.setItem(STORE_KEY,JSON.stringify(data));
    inventorySyncStatus='Inventari condivisi · server aggiornato';render();if(!$('#count-view').classList.contains('hidden'))renderCountRows()
    return {ok:true,refreshStock}
  }catch(error){
    console.error('Sincronizzazione inventari:',error);inventorySyncStatus='Inventari non sincronizzati · controlla la connessione';$('#sync-status').textContent=inventorySyncStatus
    return {ok:false,refreshStock:false}
  }finally{inventorySyncing=false}
}
function refreshSharedInventories(refreshArca=false){syncInventories().then(result=>{if(result.ok&&(refreshArca||result.refreshStock))syncFromArca(false)})}
function esc(s=''){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function fmtDate(d){if(!d)return '—';const [y,m,day]=d.split('-');return `${day}/${m}/${y}`}
function fmtKg(value){return value==null||Number(value)===0?'—':new Intl.NumberFormat('it-IT',{maximumFractionDigits:3}).format(Number(value))}
function fmtInventoryKg(value){return value==null?'—':new Intl.NumberFormat('it-IT',{maximumFractionDigits:3}).format(Number(value))}
function fmtCount(value){return value==null||Number(value)===0?'—':new Intl.NumberFormat('it-IT',{maximumFractionDigits:1}).format(Number(value))}
function fmtInventoryCount(value){return value==null?'0':new Intl.NumberFormat('it-IT',{maximumFractionDigits:1}).format(Number(value))}
function typeKey(code){return String(code||'').toUpperCase().replace(/\s+/g,'')}
function groupOf(code){const map=data.typeByCode||{};const k=typeKey(code);if(map[k])return map[k];for(const part of String(code||'').split('/')){const g=map[typeKey(part)];if(g)return g}return 'ALTRO'}
function groupRank(name){const i=(data.groupOrder||[]).indexOf(name);return i<0?999:i}
function groupColorClass(name){const rank=groupRank(name);return 'grp-c'+(((rank>=0?rank:0)%7)+1)}
function groupedHtml(list,keyOf,headFn,footFn,rowFn){const sorted=list.map((x,i)=>[x,i]).sort((a,b)=>(groupRank(keyOf(a[0]))-groupRank(keyOf(b[0])))||(a[1]-b[1])).map(p=>p[0]),out=[];let start=0;while(start<sorted.length){const g=keyOf(sorted[start]);let end=start;while(end<sorted.length&&keyOf(sorted[end])===g)end++;const part=sorted.slice(start,end);out.push(headFn(g,part));part.forEach(x=>out.push(rowFn(x)));if(footFn)out.push(footFn(g,part));start=end}return out}
function fmtPurchase(value){return value==null?'—':new Intl.NumberFormat('it-IT',{minimumFractionDigits:2,maximumFractionDigits:4}).format(Number(value))}
function render(){
  const q=$('#search').value.trim().toLocaleLowerCase('it');
  const stock=data.stockItems||[];
  const info=data.stockInfo||{};
  const visibleStock=info.manualInventoryActive?stock:stock.filter(i=>i.currentKg==null||Number(i.currentKg)!==0);
  const rows=visibleStock.filter(i=>`${i.code} ${i.description} ${i.producer} ${(i.arcaCodes||[]).join(' ')}`.toLocaleLowerCase('it').includes(q));
  $('#items-body').innerHTML=groupedHtml(rows,i=>i.group||groupOf(i.code),(g,part)=>`<tr class="group-row ${groupColorClass(g)}"><td colspan="7"><b>${esc(g)}</b><span class="group-sub">${part.length} ${part.length===1?'articolo':'articoli'} · ${fmtInventoryKg(part.reduce((s,x)=>s+(x.mapped&&x.currentKg!=null?Number(x.currentKg)||0:0),0))} kg</span></td></tr>`,null,i=>{const code=i.code||i.sourceCode||'',group=i.group||groupOf(code);return `<tr class="${i.mapped?'':'unmapped-row'}"><td>${i.code?`<span class="code-pill">${esc(i.code)}</span>`:'—'}${i.arcaCodes?.length>1?`<small class="stock-sub">${esc(i.arcaCodes.join(' / '))}</small>`:''}</td><td><button type="button" class="inventory-material-edit" data-inventory-material="${esc(code)}" title="Modifica il conteggio di questo materiale" aria-label="Modifica inventario di ${esc(i.description)}">${esc(i.description)}</button><small class="stock-sub">${esc(i.producer||i.materialType||'')}</small></td><td><select class="inventory-category-select" data-category-code="${esc(code)}" aria-label="Categoria di ${esc(i.description)}">${(data.groupOrder||[]).map(name=>`<option value="${esc(name)}"${name===group?' selected':''}>${esc(name)}</option>`).join('')}</select></td><td class="num kg-strong">${i.mapped?fmtInventoryKg(i.currentKg):'—'}</td><td class="num">${i.manualInventory?fmtInventoryCount(i.pallets):Number(i.pallets)>0?`<span class="count-pill">${fmtCount(i.pallets)}</span>`:fmtCount(i.pallets)}</td><td class="num">${i.manualInventory?fmtInventoryCount(i.sacks):Number(i.sacks)>0?`<span class="count-pill">${fmtCount(i.sacks)}</span>`:fmtCount(i.sacks)}</td><td><span class="stock-state ${i.mapped&&!i.weightMissing?'': 'warning'}">${i.weightMissing?'Peso pallet da indicare':i.mapped?(i.manualInventory?'Inventariato':'Giacenza iniziale'):'Da associare'}</span></td></tr>`}).join('');
  $('#empty-state').classList.toggle('hidden',rows.length>0);
  $('#items-body').parentElement.classList.toggle('hidden',rows.length===0);
  if(!stock.length){$('#empty-state strong').textContent='Giacenza iniziale non ancora caricata';$('#empty-state p').textContent='Importa il file Excel della conta o aggiorna da Arca.'}
  else if(!rows.length){$('#empty-state strong').textContent=q?'Nessun materiale trovato':'Nessun articolo con giacenza';$('#empty-state p').textContent=q?'Modifica il testo cercato per vedere altre righe.':'Gli articoli con giacenza in kg pari a zero sono nascosti.';$('#empty-add').classList.add('hidden')}
  else{$('#empty-add').classList.remove('hidden')}
  const visibleUnmapped=visibleStock.filter(i=>!i.mapped||i.weightMissing).length;
  $('#row-count').textContent=`${rows.length} di ${visibleStock.length} righe · ${visibleUnmapped} da verificare`;
  $('#metric-items').textContent=visibleStock.length;
  $('#metric-date').textContent=info.inventoryAt?new Date(info.inventoryAt).toLocaleString('it-IT',{dateStyle:'short',timeStyle:'short'}):info.snapshotAt?new Date(info.snapshotAt).toLocaleString('it-IT',{dateStyle:'short',timeStyle:'short'}):'—';
  $('#metric-kg').textContent=info.estimatedKg==null?'—':fmtInventoryKg(info.estimatedKg);
  $('#metric-pending').textContent=visibleUnmapped;
  $('#table-caption').textContent=(info.manualInventoryActive?`Inventario manuale del ${new Date(info.inventoryAt).toLocaleString('it-IT',{dateStyle:'short',timeStyle:'short'})} · aggiornato con i movimenti successivi · seleziona un materiale per modificarlo`:`Giacenza iniziale del ${info.snapshotAt?new Date(info.snapshotAt).toLocaleString('it-IT',{dateStyle:'short',timeStyle:'short'}):'—'} · famiglia Mat`)+' · categoria modificabile dalla tabella';
  $('#inventory-history-list').innerHTML=data.inventories.length?data.inventories.slice().reverse().map(inv=>`<button type="button" class="inventory-entry" data-inventory-id="${esc(inv.id)}"><span class="inventory-entry-main"><strong>${esc(inv.note||'Conteggio rapido')}</strong><small>${inv.rows.length} ${inv.rows.length===1?'rilievo':'rilievi'} · ${inv.rows.length?esc(inv.rows.slice(0,3).map(r=>r.description).join(', '))+(inv.rows.length>3?'…':''):''}</small></span><span class="inventory-entry-date">${new Date(inv.at).toLocaleString('it-IT',{dateStyle:'short',timeStyle:'short'})}　›</span></button>`).join(''):'<div class="history-empty">Non ci sono ancora inventari registrati. Avvia un conteggio rapido per iniziare.</div>';
  $('#history-list').innerHTML=data.history.length?data.history.slice().reverse().slice(0,40).map(h=>`<div class="history-entry"><span>${esc(h.text)}</span><time>${new Date(h.at).toLocaleString('it-IT',{dateStyle:'short',timeStyle:'short'})}</time></div>`).join(''):'<div class="history-empty">Nessuna altra attività registrata.</div>'
}
function siloCodeNorm(value){return String(value||'').toUpperCase().replace(/[^A-Z0-9]/g,'').replace(/O/g,'0').replace(/[I|]/g,'1')}
function siloCodeCandidates(){
  const candidates=[],seen=new Set(),articles=data.items.filter(item=>item.family==='MAT');
  const add=(code,itemId,catalogCode=false)=>{const normalized=siloCodeNorm(code),key=`${normalized}|${itemId}`;if(normalized&&!seen.has(key)){seen.add(key);candidates.push({code:normalized,itemId,catalogCode})}};
  articles.forEach(item=>add(item.code,item.id,true));
  (data.stockItems||[]).forEach(stock=>{
    const aliases=[stock.code,...(stock.arcaCodes||[])].filter(Boolean);
    const related=articles.filter(item=>(stock.arcaCodes||[]).some(code=>siloCodeNorm(code)===siloCodeNorm(item.code)));
    related.forEach(item=>aliases.forEach(code=>add(code,item.id)));
  });
  return candidates;
}
function matchSiloMaterial(code,candidates){
  const normalized=siloCodeNorm(code);if(!normalized)return null;
  const scored=candidates.map(candidate=>({...candidate,distance:editDistance(normalized,candidate.code)}));
  const bestDistance=Math.min(Infinity,...scored.map(candidate=>candidate.distance));
  if(bestDistance>1)return null;
  const best=scored.filter(candidate=>candidate.distance===bestDistance),catalogMatches=best.filter(candidate=>candidate.catalogCode),preferred=catalogMatches.length?catalogMatches:best;
  const ids=new Set(preferred.map(candidate=>candidate.itemId));
  return ids.size===1?{itemId:[...ids][0]}:null;
}
let siloTotalsByItem=new Map(),unmatchedSiloReadings=[];
function updateSiloAggregation(){
  siloTotalsByItem=new Map();unmatchedSiloReadings=[];
  const snapshot=data.siloInventory;if(!snapshot)return;
  const candidates=siloCodeCandidates();
  snapshot.readings.forEach(reading=>{
    const draft=siloReadingDrafts.get(reading.id),match=draft?.itemId?{itemId:draft.itemId}:matchSiloMaterial(reading.code,candidates);
    const quantity=Number(draft&&Object.prototype.hasOwnProperty.call(draft,'quantityKg')?draft.quantityKg:reading.quantityKg);
    const item=match&&data.items.find(candidate=>candidate.id===match.itemId&&candidate.family==='MAT');
    if(item&&Number.isFinite(quantity)&&quantity>=0)siloTotalsByItem.set(item.id,(siloTotalsByItem.get(item.id)||0)+quantity);
    else unmatchedSiloReadings.push({...reading,quantityKg:Number.isFinite(quantity)&&quantity>=0?quantity:reading.quantityKg});
  });
}
function fmtSiloKg(value){return new Intl.NumberFormat('it-IT',{maximumFractionDigits:2}).format(Number(value)||0)}
function renderSiloUnmatched(){
  const container=$('#silo-unmatched'),rows=$('#silo-unmatched-rows');
  if(!container||!rows)return;
  container.classList.toggle('hidden',unmatchedSiloReadings.length===0);
  const materials=data.items.filter(item=>item.family==='MAT');
  rows.innerHTML=unmatchedSiloReadings.map(reading=>{
    const draft=siloReadingDrafts.get(reading.id)||{},options=groupedHtml(materials,item=>groupOf(item.code),group=>`<optgroup label="${esc(group)}">`,()=>'</optgroup>',item=>`<option value="${esc(item.id)}"${draft.itemId===item.id?' selected':''}>${esc(item.code||'—')} · ${esc(item.description)}</option>`).join('');
    return `<div class="silo-unmatched-row" data-silo-reading="${esc(reading.id)}"><span><strong>${esc(reading.silo)} · livello ${esc(reading.level)}</strong><small>${reading.code?`Codice letto: ${esc(reading.code)}`:'Codice non leggibile'}</small></span><select data-silo-assignment aria-label="Materiale per ${esc(reading.silo)} livello ${esc(reading.level)}"><option value="">Seleziona materiale…</option>${options}</select><input data-silo-quantity type="number" min="0" step="0.1" value="${esc(reading.quantityKg)}" aria-label="Kg ${esc(reading.silo)} livello ${esc(reading.level)}"></div>`;
  }).join('');
}
function updateSiloStatus(message){
  const status=$('#silo-count-status');if(!status)return;
  if(message){status.textContent=message;return}
  const snapshot=data.siloInventory;
  if(!snapshot){status.textContent=navigator.onLine?'Screenshot silos non ancora caricato.':'Offline · nessuno screenshot silos salvato su questo dispositivo.';return}
  const total=snapshot.readings.reduce((sum,reading)=>sum+(Number(reading.quantityKg)||0),0);
  const captured=new Date(snapshot.capturedAt).toLocaleString('it-IT',{dateStyle:'short',timeStyle:'short'});
  const unresolved=unmatchedSiloReadings.length?` · ${unmatchedSiloReadings.length} ${unmatchedSiloReadings.length===1?'posizione da associare':'posizioni da associare'}`:' · tutte le posizioni associate';
  status.textContent=`Screenshot ${captured} · ${snapshot.readings.length} posizioni, ${fmtSiloKg(total)} kg${unresolved}. I campi “Silos kg” sono modificabili.`;
}
function getPalletKgEach(code){
  const wanted=typeKey(code);
  const stock=(data.stockItems||[]).find(item=>[item.code,...(item.arcaCodes||[])].some(candidate=>typeKey(candidate)===wanted));
  if(Number(stock?.palletKgEach)>0)return Number(stock.palletKgEach);
  const inventories=(data.inventories||[]).slice().sort((a,b)=>inventoryRevision(a)-inventoryRevision(b)).reverse();
  for(const inventory of inventories){
    const row=(inventory.rows||[]).find(item=>typeKey(item.code)===wanted&&Number(item.palletKgEach)>0);
    if(row)return Number(row.palletKgEach)
  }
  return null
}
function isResetInventory(inventory){return typeof inventory.resetStock==='boolean'?inventory.resetStock:!String(inventory.note||'').startsWith('Scansione ')}
function latestManualInventory(){
  const baselineAt=Date.parse(data.stockInfo?.snapshotAt)||0;
  return (data.inventories||[]).filter(inventory=>isResetInventory(inventory)&&(Date.parse(inventory.at)||0)>=baselineAt).slice().sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)).pop()||null
}
function applyManualInventoryLocally(inventory){
  const rowsByCode=new Map();
  for(const row of inventory.rows||[])if(row.code)rowsByCode.set(typeKey(row.code),row);
  const usedCodes=new Set(),mappedRows=[];
  const quantities=(rows,weightFallback)=>{
    let pallets=0,sacks=0,siloKg=0,totalKg=0,weightMissing=false;
    for(const row of rows){
      const rowPallets=Number(row.pallets)||0,rowSacks=Number(row.sacks)||0,rowSilo=Number(row.siloKg)||0;
      const palletKg=row.palletKgEach==null?weightFallback:Number(row.palletKgEach);
      pallets+=rowPallets;sacks+=rowSacks;siloKg+=rowSilo;
      if(rowPallets>0){if(!(palletKg>0))weightMissing=true;else totalKg+=rowPallets*palletKg}
      totalKg+=rowSacks*25+rowSilo
    }
    return {pallets,sacks,siloKg,totalKg,weightMissing}
  };
  for(const stock of data.stockItems||[]){
    const codes=[stock.code,...(stock.arcaCodes||[]),...String(stock.code||'').split('/')].map(typeKey),rows=[];
    for(const code of new Set(codes)){const row=rowsByCode.get(code);if(row){rows.push(row);usedCodes.add(code)}}
    const values=quantities(rows,Number(stock.palletKgEach)||null),currentKg=values.weightMissing?null:values.totalKg;
    mappedRows.push({...stock,baselineKg:values.totalKg,siloKg:values.siloKg,pallets:values.pallets,sacks:values.sacks,cfKg:0,scKg:0,currentKg,weightMissing:values.weightMissing,manualInventory:true})
  }
  const represented=new Set(mappedRows.flatMap(row=>[row.code,...(row.arcaCodes||[])].map(typeKey)));
  for(const item of data.items.filter(article=>article.family==='MAT')){
    const code=typeKey(item.code);if(represented.has(code))continue;
    const row=rowsByCode.get(code),values=quantities(row?[row]:[],null),currentKg=values.weightMissing?null:values.totalKg;
    mappedRows.push({sourceCode:item.code,description:item.description,producer:item.producer||'',code:item.code,arcaCodes:[item.code],group:groupOf(item.code),mapped:true,baselineKg:values.totalKg,siloKg:values.siloKg,pallets:values.pallets,sacks:values.sacks,palletKgEach:row?.palletKgEach??null,weightMissing:values.weightMissing,manualInventory:true,cfKg:0,scKg:0,currentKg});
    if(row)usedCodes.add(code)
  }
  for(const [code,row] of rowsByCode){
    if(usedCodes.has(code)||represented.has(code))continue;
    const values=quantities([row],null);
    mappedRows.push({sourceCode:row.code,description:row.description||'',producer:row.producer||'',code:row.code,arcaCodes:[],group:'ALTRO',mapped:false,baselineKg:values.totalKg,siloKg:values.siloKg,pallets:values.pallets,sacks:values.sacks,palletKgEach:row.palletKgEach??null,weightMissing:values.weightMissing,manualInventory:true,cfKg:0,scKg:0,currentKg:values.weightMissing?null:values.totalKg})
  }
  data.stockItems=mappedRows;
  data.stockInfo={...(data.stockInfo||{}),manualInventoryActive:true,manualInventoryId:inventory.id,manualInventoryUpdatedAt:inventory.updatedAt||inventory.at,inventoryAt:inventory.at,snapshotAt:inventory.at,estimatedKg:mappedRows.reduce((total,row)=>total+(row.mapped&&row.currentKg!=null?Number(row.currentKg):0),0),updatedAt:new Date().toISOString()};
}
function renderCountRows(){
  updateSiloAggregation();
  const query=$('#count-search').value.trim().toLocaleLowerCase('it'),catalog=data.items.filter(item=>item.family==='MAT'&&`${item.code} ${item.description} ${item.producer}`.toLocaleLowerCase('it').includes(query));
  $('#count-rows').innerHTML=catalog.length?groupedHtml(catalog,item=>groupOf(item.code),group=>`<div class="count-group ${groupColorClass(group)}">${esc(group)}</div>`,null,item=>{
    const draft=countDrafts.get(item.id)||{},hasSiloDraft=Object.prototype.hasOwnProperty.call(draft,'siloKg');
    const siloValue=hasSiloDraft?draft.siloKg:(siloTotalsByItem.has(item.id)?String(siloTotalsByItem.get(item.id)):'');
    const pallets=draft.pallets??'',sacks=draft.sacks??'',palletWeight=Object.prototype.hasOwnProperty.call(draft,'palletKgEach')?draft.palletKgEach:(getPalletKgEach(item.code)??''),hasValue=pallets!==''||sacks!==''||siloValue!=='';
    return `<div class="count-row${hasValue?' has-value':''}" data-count-id="${esc(item.id)}"><span><strong>${esc(item.description)}</strong><small>${esc(item.code||'Senza codice')} · ${esc(item.producer||'Marca non indicata')}</small></span><div class="count-inputs"><input inputmode="numeric" type="number" min="0" step="1" value="${esc(pallets)}" data-count-pallets aria-label="Pallet per ${esc(item.description)}" placeholder="Pallet"><input inputmode="numeric" type="number" min="0" step="1" value="${esc(sacks)}" data-count-sacks aria-label="Sacchi per ${esc(item.description)}" placeholder="Sacchi"><input type="number" min="0" step="0.1" value="${esc(siloValue)}" data-count-silo aria-label="Giacenza silos kg per ${esc(item.description)}" placeholder="Silos kg"><input type="number" min="0" step="0.1" value="${esc(palletWeight)}" data-count-pallet-kg aria-label="Kg per pallet per ${esc(item.description)}" placeholder="Kg/pallet"></div></div>`;
  }).join(''):'<div class="history-empty">Nessun articolo trovato. Connettiti alla rete per aggiornare il catalogo Arca.</div>';
  $('#count-catalog-hint').textContent=`${catalog.length} articoli visualizzati · catalogo Arca famiglia Mat`;
  renderSiloUnmatched();updateSiloStatus();
}
async function loadSiloInventory(){
  if(siloSyncing)return;
  if(!navigator.onLine){renderCountRows();updateSiloStatus(data.siloInventory?'Offline · uso lo screenshot silos salvato.':'Offline · screenshot silos non disponibile.');return}
  siloSyncing=true;const button=$('#refresh-silos');button.disabled=true;updateSiloStatus('Lettura dello screenshot giornaliero dei silos…');
  try{
    const response=await fetch('/api/giacenza/silos',{cache:'no-store'}),result=await response.json();
    if(!response.ok)throw Error(result.detail||'Lettura screenshot silos non riuscita.');
    if(!result||typeof result.sourceName!=='string'||typeof result.capturedAt!=='string'||!Array.isArray(result.readings)||result.readings.some(reading=>!reading||typeof reading.id!=='string'||!Number.isFinite(Number(reading.quantityKg))||Number(reading.quantityKg)<0))throw Error('Il server ha restituito dati silos non validi.');
    if(data.siloInventory?.sourceName!==result.sourceName){
      siloReadingDrafts.clear();
      countDrafts.forEach(draft=>{delete draft.siloKg});
    }
    data.siloInventory=result;save();renderCountRows();
  }catch(error){
    console.error('Aggiornamento giacenze silos:',error);
    renderCountRows();
    updateSiloStatus(data.siloInventory?`Aggiornamento screenshot non riuscito: ${error.message}. Uso i dati salvati (${data.siloInventory.sourceName}).`:`Giacenze silos non disponibili: ${error.message}`);
  }finally{siloSyncing=false;button.disabled=false}
}
function selectedPurchaseCode(){return $('#dashboard-material').value}
function currentPurchases(){return data.purchaseDashboards?.[$('#dashboard-year').value]?.purchases||[]}
const MONTHS=['Gen','Feb','Mar','Apr','Mag','Giu','Lug','Ago','Set','Ott','Nov','Dic'];
let purchaseMetric='price';
function fmtEuro(v){return v==null?'—':new Intl.NumberFormat('it-IT',{maximumFractionDigits:0}).format(v)}
function fmtQty(v){return v?new Intl.NumberFormat('it-IT',{maximumFractionDigits:0}).format(v):'—'}
function groupPurchases(list){
  const groups=new Map();
  list.forEach(p=>{const g=groups.get(p.code)||{code:p.code,description:p.description,unit:p.unit,quantity:0,spend:0,pricedQuantity:0,monthly:Array.from({length:12},()=>({quantity:0,spend:0,pricedQuantity:0}))};
    const qty=Number(p.quantity)||0,month=Number(String(p.date).slice(5,7))-1,price=Number(p.unitPrice);
    g.quantity+=qty;if(month>=0&&month<12)g.monthly[month].quantity+=qty;
    if(p.unitPrice!=null&&Number.isFinite(price)&&price>0){g.spend+=qty*price;g.pricedQuantity+=qty;if(month>=0&&month<12){g.monthly[month].spend+=qty*price;g.monthly[month].pricedQuantity+=qty}}
    groups.set(p.code,g)});
  return groups}
function metricValue(x,metric){if(metric==='spend')return x.spend>0?x.spend:null;if(metric==='qty')return x.quantity>0?x.quantity:null;return x.pricedQuantity>0?x.spend/x.pricedQuantity:null}
function metricText(v,metric){return v==null?'—':metric==='price'?fmtPurchase(v):fmtEuroOrQty(v,metric)}
function fmtEuroOrQty(v,metric){return metric==='spend'?fmtEuro(v):fmtQty(v)}
function deltaCell(a,b,metric){if(a==null||b==null||!b)return '<td class="num delta">—</td>';const d=(a-b)/b*100,cls=metric==='qty'?'':(d>0.05?'delta-up':d<-0.05?'delta-down':'');return `<td class="num delta ${cls}">${d>0?'+':''}${d.toLocaleString('it-IT',{maximumFractionDigits:1})}%</td>`}
function renderDashboard(){
  const year=$('#dashboard-year').value,cmpYear=$('#dashboard-compare').value,purchases=currentPurchases(),selected=selectedPurchaseCode();
  const groups=groupPurchases(purchases),cmpData=cmpYear?data.purchaseDashboards?.[cmpYear]:null,cmpGroups=cmpData?groupPurchases(cmpData.purchases||[]):new Map();
  const articles=[...groups.values()].sort((a,b)=>b.quantity-a.quantity),previous=selected;
  const rowsCodes=[...new Set([...articles.map(a=>a.code),...cmpGroups.keys()])];
  $('#dashboard-material').innerHTML=groupedHtml(articles,a=>groupOf(a.code),g=>`<optgroup label="${esc(g)}">`,()=>'</optgroup>',a=>`<option value="${esc(a.code)}">${esc(a.code)} · ${esc(a.description)}</option>`).join('')||'<option value="">Nessun acquisto</option>';
  if(articles.some(a=>a.code===previous))$('#dashboard-material').value=previous;
  const chosen=$('#dashboard-material').value;
  $('#dash-material-count').textContent=articles.length;
  const units=[...new Set(articles.map(a=>a.unit).filter(Boolean))],quantityTotal=articles.reduce((s,a)=>s+a.quantity,0);
  $('#dash-quantity-total').textContent=units.length===1?`${fmtPurchase(quantityTotal)} ${units[0]}`:units.length?'U.M. diverse':'—';
  $('#dash-line-count').textContent=purchases.length;
  const dashboardData=data.purchaseDashboards?.[year];
  $('#dashboard-status').textContent=dashboardData?`${navigator.onLine?'Dati Arca':'Offline · dati salvati'} · ${year}${cmpYear?` vs ${cmpYear}`:''} · ${purchases.length} righe CF · Quantità: ${dashboardData.quantityField||'campo non trovato'} · Prezzo Un.: ${dashboardData.priceField||'campo non trovato'}`:'Offline · mostra gli ultimi dati acquisti salvati, se disponibili';
  const matching=purchases.filter(p=>p.code===chosen),months=Array.from({length:12},(_,i)=>({month:i+1,quantity:0,value:0,pricedQuantity:0}));
  matching.forEach(p=>{const m=Number(String(p.date).slice(5,7))-1;if(m<0||m>11)return;const q=Number(p.quantity)||0;months[m].quantity+=q;const up=Number(p.unitPrice);if(p.unitPrice!=null&&Number.isFinite(up)&&up>0){months[m].value+=q*up;months[m].pricedQuantity+=q}});
  $('#price-chart').innerHTML=drawLineChart(months.filter(m=>m.pricedQuantity>0).map(m=>({month:m.month,value:m.value/m.pricedQuantity})),'Prezzo medio');
  $('#monthly-chart').innerHTML=drawMonthlyBars(months,matching[0]?.unit||'');
  // ---- tabella unica ----
  const query=$('#purchase-search').value.trim().toLocaleLowerCase('it'),metric=purchaseMetric,compare=!!cmpYear;
  const meta=code=>groups.get(code)||cmpGroups.get(code);
  const shown=rowsCodes.map(meta).filter(a=>a&&`${a.code} ${a.description}`.toLocaleLowerCase('it').includes(query)).sort((a,b)=>(groupRank(groupOf(a.code))-groupRank(groupOf(b.code)))||((groups.get(b.code)?.quantity||0)-(groups.get(a.code)?.quantity||0))||String(a.code).localeCompare(String(b.code)));
  $('#monthly-price-head').innerHTML='<th>CODICE</th><th>MATERIA PRIMA</th>'+(compare?'<th>ANNO</th>':'')+'<th>U.M.</th><th class="num">QTÀ ANNO</th><th class="num">SPESA ANNO €</th><th class="num yearly-price">MEDIA €/KG</th>'+MONTHS.map(m=>`<th class="num">${m}</th>`).join('');
  const cells=g=>{const q=g?.quantity||0,sp=g?.spend||0,avg=g?.pricedQuantity?sp/g.pricedQuantity:null;return `<td class="num">${fmtQty(q)}</td><td class="num">${sp?fmtEuro(sp):'—'}</td><td class="num yearly-price">${avg==null?'—':fmtPurchase(avg)}</td>`+MONTHS.map((_,i)=>`<td class="num">${metricText(g?metricValue(g.monthly[i],metric):null,metric)}</td>`).join('')};
  const tot=(map,list)=>{const t={quantity:0,spend:0,monthly:Array.from({length:12},()=>({spend:0}))};list.forEach(a=>{const g=map.get(a.code);if(!g)return;t.spend+=g.spend;g.monthly.forEach((m,i)=>t.monthly[i].spend+=m.spend)});return t};
  const totRow=(label,t,cls)=>`<tr class="${cls}"><td colspan="${compare?3:2}">${label}</td><td></td><td class="num"></td><td class="num">${fmtEuro(t.spend||null)}</td><td class="num"></td>${t.monthly.map(m=>`<td class="num">${fmtEuro(m.spend||null)}</td>`).join('')}</tr>`;
  const ncols=(compare?7:6)+12;
  $('#monthly-price-body').innerHTML=groupedHtml(shown,a=>groupOf(a.code),g=>`<tr class="group-row ${groupColorClass(g)}"><td colspan="${ncols}"><b>${esc(g)}</b></td></tr>`,(g,part)=>totRow(`Totale ${esc(g)} · ${year}`,tot(groups,part),'sub-row')+(compare?totRow(`Totale ${esc(g)} · ${cmpYear}`,tot(cmpGroups,part),'sub-row cmp'):''),a=>{
    const A=groups.get(a.code),B=cmpGroups.get(a.code),u=esc(a.unit||'—');
    if(!compare)return `<tr><td>${esc(a.code||'—')}</td><td>${esc(a.description)}</td><td>${u}</td>${cells(A)}</tr>`;
    const dq=deltaCell(A?.quantity||null,B?.quantity||null,'qty'),dsp=deltaCell(A?.spend||null,B?.spend||null,'spend');
    const avgA=A?.pricedQuantity?A.spend/A.pricedQuantity:null,avgB=B?.pricedQuantity?B.spend/B.pricedQuantity:null;
    const dm=MONTHS.map((_,i)=>deltaCell(A?metricValue(A.monthly[i],metric):null,B?metricValue(B.monthly[i],metric):null,metric)).join('');
    return `<tr class="grp-first"><td rowspan="3">${esc(a.code||'—')}</td><td rowspan="3">${esc(a.description)}</td><td>${year}</td><td rowspan="3">${u}</td>${cells(A)}</tr><tr class="grp-cmp"><td>${cmpYear}</td>${cells(B)}</tr><tr class="grp-delta"><td>Δ %</td>${dq}${dsp}${deltaCell(avgA,avgB,'price')}${dm}</tr>`}).join('');
  $('#monthly-price-empty').classList.toggle('hidden',shown.length>0);
  $('#monthly-price-foot').innerHTML=shown.length?totRow(`SPESA TOTALE MP · ${year}`,tot(groups,shown),'total-row')+(compare?totRow(`SPESA TOTALE MP · ${cmpYear}`,tot(cmpGroups,shown),'total-row cmp'):''):'';
  $('#purchase-table-caption').textContent=`${year}${compare?` vs ${cmpYear}`:''} · ${articles.length} materie prime · Spesa = quantità × Prezzo Un., esclusi i CF senza prezzo`;
}
function drawLineChart(points,label){
  if(!points.length)return '<div class="chart-empty">Prezzi non disponibili per la materia prima selezionata.</div>';
  const w=620,h=260,left=48,right=18,top=20,bottom=38,values=points.map(p=>p.value),min=Math.min(...values),max=Math.max(...values),span=max-min||Math.max(Math.abs(max)*.1,1),lo=Math.max(0,min-span*.08),hi=max+span*.08,x=m=>left+(m-1)*(w-left-right)/11,y=v=>top+(hi-v)*(h-top-bottom)/(hi-lo||1);
  const grid=Array.from({length:4},(_,i)=>{const value=lo+(hi-lo)*i/3,yy=y(value);return `<line x1="${left}" y1="${yy}" x2="${w-right}" y2="${yy}" class="chart-gridline"/><text x="${left-8}" y="${yy+4}" text-anchor="end" class="chart-axis">${esc(fmtPurchase(value))}</text>`}).join('');
  const path=points.map((p,i)=>`${i?'L':'M'}${x(p.month)},${y(p.value)}`).join(' '),dots=points.map(p=>`<circle cx="${x(p.month)}" cy="${y(p.value)}" r="4" class="chart-dot"><title>${String(p.month).padStart(2,'0')}: ${fmtPurchase(p.value)}</title></circle>`).join('');
  const labels=Array.from({length:12},(_,i)=>`<text x="${x(i+1)}" y="${h-10}" text-anchor="middle" class="chart-axis">${['Gen','Feb','Mar','Apr','Mag','Giu','Lug','Ago','Set','Ott','Nov','Dic'][i]}</text>`).join('');
  return `<svg class="line-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)} per mese">${grid}<path d="${path}" class="chart-line"/>${dots}${labels}</svg>`
}
function drawMonthlyBars(months,unit){
  const max=Math.max(0,...months.map(m=>m.quantity));if(!max)return '<div class="chart-empty">Nessun acquisto mensile per la materia prima selezionata.</div>';
  const peak=months.reduce((best,m,i)=>m.quantity>(months[best]?.quantity||0)?i:best,0);
  const names=['Gen','Feb','Mar','Apr','Mag','Giu','Lug','Ago','Set','Ott','Nov','Dic'];
  return `<div class="month-bars">${months.map((m,i)=>`<div class="month-bar-row${i===peak?' is-peak':''}"><span>${names[i]}</span><div class="month-bar-track"><i style="width:${Math.max(m.quantity?1:0,m.quantity/max*100)}%"></i></div><b>${m.quantity?fmtPurchase(m.quantity):'—'}${unit?` <small>${esc(unit)}</small>`:''}</b></div>`).join('')}</div>`
}
async function fetchYear(year,force){
  const c=data.purchaseDashboards?.[year];
  if(!force&&c?.version===PURCHASE_DASHBOARD_VERSION&&c?.loadedAt&&Date.now()-Date.parse(c.loadedAt)<15*60*1000)return;
  const response=await fetch(`/api/dashboard/acquisti?year=${encodeURIComponent(year)}`,{cache:'no-store'});const result=await response.json();
  if(!response.ok)throw Error(result.detail||'Dashboard non disponibile');
  data.purchaseDashboards[year]={...result,version:PURCHASE_DASHBOARD_VERSION,loadedAt:new Date().toISOString()};
}
async function loadDashboard(force=false){
  const year=$('#dashboard-year').value,cmp=$('#dashboard-compare').value;if(!year)return;
  renderDashboard();if(!navigator.onLine){return}
  $('#dashboard-status').textContent='Lettura documenti CF da Arca…';$('#dashboard-refresh').disabled=true;
  try{await fetchYear(year,force);if(cmp)await fetchYear(cmp,force);localStorage.setItem(STORE_KEY,JSON.stringify(data));renderDashboard()}
  catch(error){console.error('Dashboard acquisti:',error);$('#dashboard-status').textContent=currentPurchases().length?`Arca non raggiungibile · dati salvati mostrati (${error.message})`:`Dati Arca non disponibili: ${error.message}`}
  finally{$('#dashboard-refresh').disabled=false}
}

async function syncFromArca(showMessage=true){
  if(!navigator.onLine){$('#sync-status').textContent='Offline · uso i dati salvati';document.querySelector('.offline-pill')?.classList.add('is-offline');document.querySelector('.status-dot')?.classList.add('is-offline');if(showMessage)toast('Offline: uso l’ultima giacenza salvata');return}
document.querySelector('.offline-pill')?.classList.remove('is-offline');document.querySelector('.status-dot')?.classList.remove('is-offline');
  if(arcaSyncing){inventoryRefreshQueued=true;return}
  arcaSyncing=true;
  const buttons=[$('#refresh-arca'),$('#add-item'),$('#empty-add')].filter(Boolean);
  buttons.forEach(button=>{button.disabled=true;button.dataset.oldText=button.textContent;button.textContent='Connessione…'});
  try{
    const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),30000);let response;
    try{response=await fetch('/api/giacenza',{cache:'no-store',signal:controller.signal})}finally{clearTimeout(timer)}
    const result=await response.json();if(!response.ok)throw Error(result.detail||'Arca non disponibile');
    if(!Array.isArray(result.articles)||!result.articles.length)throw Error('Catalogo Arca vuoto');
    const oldByCode=new Map(data.items.map(i=>[String(i.code||'').trim().toUpperCase(),i]));
    data.items=result.articles.filter(a=>String(a.family||'').trim().toUpperCase()==='MAT').map(a=>{const code=String(a.code||'').trim(),old=oldByCode.get(code.toUpperCase());return {...old,id:old?.id||newId(),code,description:String(a.description||'').trim(),producer:String(a.producer||old?.producer||'').trim(),unit:String(a.unit||'').trim(),family:'MAT',pallets:old?.pallets??null,sacks:old?.sacks??null,notes:old?.notes||'',countedAt:old?.countedAt||null}});
    data.stockItems=result.items||[];data.typeByCode=result.typeByCode||{};data.groupOrder=result.groupOrder||[];const {articles,items,typeByCode,groupOrder,...stockInfo}=result;data.stockInfo=stockInfo;
    data.lastSync=new Date().toISOString();record(`Aggiornato inventario Arca · ${result.snapshotCount} righe`);save();
    if(!$('#count-view').classList.contains('hidden'))renderCountRows();
    $('#sync-status').textContent=`Arca aggiornato · ${data.items.length} articoli · ${new Date(data.lastSync).toLocaleTimeString('it-IT',{hour:'2-digit',minute:'2-digit'})}`;
    if(showMessage)toast(`Inventario aggiornato · ${result.snapshotCount} righe · ${fmtInventoryKg(result.estimatedKg)} kg`)
  }catch(error){console.error('Aggiornamento giacenza:',error);$('#sync-status').textContent=data.stockItems?.length?'Arca non raggiungibile · mostro l’ultimo inventario salvato':'Arca non raggiungibile';if(showMessage)toast(error.message||'Arca non raggiungibile: restano disponibili i dati salvati')}
  finally{arcaSyncing=false;buttons.forEach(button=>{button.disabled=false;button.textContent=button.dataset.oldText||'↻ Aggiorna Arca'});if(inventoryRefreshQueued){inventoryRefreshQueued=false;syncFromArca(false)}}
}
async function importSnapshot(file,input){
  if(!file)return;
  if(!confirm(`Importare “${file.name}” come nuova conta fisica? L'inventario ripartirà dalla data indicata nel file.`)){input.value='';return}
  const form=new FormData();form.append('file',file);
  try{
    const response=await fetch('/api/giacenza/import',{method:'POST',body:form});const result=await response.json();if(!response.ok)throw Error(result.detail||'Importazione non riuscita');
    record(`Importata giacenza fisica · ${result.itemCount} righe · ${new Date(result.snapshotAt).toLocaleDateString('it-IT')}`);
    await syncFromArca(false);toast(`Conta importata · ${result.itemCount} righe · ${new Date(result.snapshotAt).toLocaleString('it-IT',{dateStyle:'short',timeStyle:'short'})}`)
  }catch(error){alert(`Importazione giacenza non riuscita: ${error.message}`)}finally{input.value=''}
}
function record(text){data.history.push({text,at:new Date().toISOString()})}
function toast(message){const t=$('#toast');t.textContent=message;t.classList.add('show');setTimeout(()=>t.classList.remove('show'),2400)}
function openItem(item){$('#item-form').reset();$('#item-id').value=item?.id||'';$('#dialog-title').textContent=item?'Modifica articolo':'Aggiungi articolo';$('#code').value=item?.code||'';$('#producer').value=item?.producer||'';$('#description').value=item?.description||'';$('#pallets').value=item?.pallets??'';$('#sacks').value=item?.sacks??'';$('#notes').value=item?.notes||'';$('#item-dialog').showModal()}
$('#add-item').onclick=$('#empty-add').onclick=$('#refresh-arca').onclick=()=>syncFromArca();$('#snapshot-file').addEventListener('change',e=>importSnapshot(e.target.files[0],e.target));$('#snapshot-file-footer').addEventListener('change',e=>importSnapshot(e.target.files[0],e.target));$('#search').addEventListener('input',render);
$('#item-form').addEventListener('submit',e=>{e.preventDefault();const id=$('#item-id').value;const old=data.items.find(x=>x.id===id);const pallets=$('#pallets').value===''?(old?.pallets??null):Number($('#pallets').value);const sacks=$('#sacks').value===''?(old?.sacks??null):Number($('#sacks').value);const item={id:id||newId(),code:$('#code').value.trim(),producer:$('#producer').value.trim(),description:$('#description').value.trim(),pallets,sacks,notes:$('#notes').value.trim(),countedAt:old?.countedAt||(pallets!==null||sacks!==null?today():null)};if(old){Object.assign(old,item);record(`Modificato articolo ${item.description}`)}else{data.items.push(item);record(`Aggiunto articolo ${item.description}`)}$('#item-dialog').close();save();toast('Articolo salvato')});
$('#items-body').addEventListener('click',e=>{const edit=e.target.closest('[data-edit]'),del=e.target.closest('[data-delete]');if(edit)openItem(data.items.find(i=>i.id===edit.dataset.edit));if(del){const i=data.items.find(x=>x.id===del.dataset.delete);if(i&&confirm(`Eliminare ${i.description}?`)){data.items=data.items.filter(x=>x.id!==i.id);record(`Eliminato articolo ${i.description}`);save()}}});
$('#items-body').addEventListener('change',async event=>{
  const select=event.target.closest('[data-category-code]');if(!select)return;
  const code=select.dataset.categoryCode,previous=groupOf(code),group=select.value;
  if(!navigator.onLine){select.value=previous;toast('Per modificare la categoria, collegati al server');return}
  select.disabled=true;
  try{
    const response=await fetch('/api/categoria',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({code,group})}),result=await response.json();
    if(!response.ok)throw Error(result.detail||'Salvataggio categoria non riuscito');
    data.typeByCode[typeKey(result.code)]=result.group;
    for(const item of data.stockItems||[])if([item.code,item.sourceCode,...(item.arcaCodes||[])].some(value=>typeKey(value)===typeKey(result.code)))item.group=result.group;
    record(`Categoria ${code} impostata su ${result.group}`);save();toast(`Categoria aggiornata · ${result.group}`)
  }catch(error){console.error('Salvataggio categoria:',error);select.value=previous;toast(error.message)}
  finally{select.disabled=false}
});
$('#count-search').addEventListener('input',renderCountRows);
$('#count-rows').addEventListener('input',event=>{const input=event.target.closest('input[data-count-pallets],input[data-count-sacks],input[data-count-silo],input[data-count-pallet-kg]'),row=input?.closest('.count-row');if(!input||!row)return;const draft=countDrafts.get(row.dataset.countId)||{};if(input.matches('[data-count-pallets]'))draft.pallets=input.value;else if(input.matches('[data-count-sacks]'))draft.sacks=input.value;else if(input.matches('[data-count-pallet-kg]'))draft.palletKgEach=input.value;else draft.siloKg=input.value;countDrafts.set(row.dataset.countId,draft);row.classList.toggle('has-value',[...row.querySelectorAll('input')].some(field=>field.value!==''))});
function updateUnmatchedSiloDraft(event){
  const input=event.target.closest('[data-silo-assignment],[data-silo-quantity]'),row=input?.closest('[data-silo-reading]');if(!input||!row)return;
  const draft=siloReadingDrafts.get(row.dataset.siloReading)||{};
  if(input.matches('[data-silo-assignment]'))draft.itemId=input.value;
  else draft.quantityKg=input.value;
  siloReadingDrafts.set(row.dataset.siloReading,draft);
  if(input.matches('[data-silo-assignment]'))renderCountRows();
  else{updateSiloAggregation();updateSiloStatus()}
}
$('#silo-unmatched-rows').addEventListener('input',updateUnmatchedSiloDraft);
$('#silo-unmatched-rows').addEventListener('change',updateUnmatchedSiloDraft);
$('#refresh-silos').onclick=loadSiloInventory;
$('#save-count').onclick=()=>{
  const rows=[];let invalid=false,missingPalletWeight='';
  data.items.filter(item=>item.family==='MAT').forEach(item=>{
    const draft=countDrafts.get(item.id)||{},pallets=Object.prototype.hasOwnProperty.call(draft,'pallets')?draft.pallets:null,sacks=Object.prototype.hasOwnProperty.call(draft,'sacks')?draft.sacks:null;
    const palletWeightInput=Object.prototype.hasOwnProperty.call(draft,'palletKgEach')?draft.palletKgEach:getPalletKgEach(item.code),palletKgEach=palletWeightInput===''||palletWeightInput==null?null:Number(palletWeightInput);
    const siloEdited=Object.prototype.hasOwnProperty.call(draft,'siloKg'),siloInput=siloEdited?draft.siloKg:null;
    const countedPallets=pallets===''||pallets===null?null:Number(pallets),countedSacks=sacks===''||sacks===null?null:Number(sacks);
    const countedSilo=siloEdited?(siloInput===''?null:Number(siloInput)):(siloTotalsByItem.has(item.id)?siloTotalsByItem.get(item.id):null);
    if([countedPallets,countedSacks,countedSilo,palletKgEach].some(value=>value!==null&&(!Number.isFinite(value)||value<0))){invalid=true;return}
    if(countedPallets>0&&(!palletKgEach||palletKgEach<=0)){missingPalletWeight=item.description;return}
    if(countedPallets!==null)item.pallets=countedPallets;
    if(countedSacks!==null)item.sacks=countedSacks;
    const hasSilo=countedSilo!==null||siloEdited,touched=countedPallets!==null||countedSacks!==null||hasSilo;
    if(countedPallets!==null||countedSacks!==null)item.countedAt=today();
    if(touched)rows.push({code:item.code,description:item.description,producer:item.producer||'',pallets:countedPallets,sacks:countedSacks,siloKg:hasSilo?countedSilo:null,palletKgEach});
  });
  if(missingPalletWeight){toast(`Inserisci i kg per pallet di ${missingPalletWeight}.`);return}
  if(invalid){toast('Controlla le quantità: inserisci solo numeri non negativi.');return}
  const unassignedSilo=unmatchedSiloReadings.filter(reading=>Number(reading.quantityKg)>0).map(({id,silo,level,code,quantityKg})=>({id,silo,level,code,quantityKg}));
  if(!rows.length&&!unassignedSilo.length&&!confirm('Non hai inserito quantità. Salvare comunque l’inventario azzerando tutte le giacenze?'))return;
  const note=$('#count-note').value.trim()||'Conteggio rapido';
  const at=new Date().toISOString(),inventory={id:newId(),at,updatedAt:at,note,resetStock:true,rows,siloCapturedAt:data.siloInventory?.capturedAt||null,siloSourceName:data.siloInventory?.sourceName||null,siloUnassigned:unassignedSilo};
  data.inventories.push(inventory);countDrafts.clear();
  record(`${note} · ${rows.length} articol${rows.length===1?'o':'i'} · ${unassignedSilo.length} ${unassignedSilo.length===1?'posizione silos non associata':'posizioni silos non associate'}`);
  applyManualInventoryLocally(inventory);save();renderCountRows();$('#count-note').value='';
  syncInventoryRecord(inventory).then(synced=>{toast(`${synced?'Inventario condiviso':'Inventario salvato su questo dispositivo'} · ${rows.length} materiali${unassignedSilo.length?` · ${unassignedSilo.length} ${unassignedSilo.length===1?'posizione silos da associare':'posizioni silos da associare'}`:''}`);if(synced)syncFromArca(false)});
};
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>b.closest('dialog').close());
const thisYear=new Date().getFullYear();$('#dashboard-year').innerHTML=Array.from({length:7},(_,i)=>`<option value="${thisYear-i}">${thisYear-i}</option>`).join('');
$('#dashboard-compare').innerHTML='<option value="">— nessuno —</option>'+Array.from({length:7},(_,i)=>`<option value="${thisYear-i}">${thisYear-i}</option>`).join('');$('#dashboard-compare').value=String(thisYear-1);
$('#dashboard-year').addEventListener('change',()=>loadDashboard(false));$('#dashboard-compare').addEventListener('change',()=>loadDashboard(false));
document.querySelectorAll('#metric-switch [data-metric]').forEach(b=>b.onclick=()=>{purchaseMetric=b.dataset.metric;document.querySelectorAll('#metric-switch [data-metric]').forEach(x=>x.classList.toggle('active',x===b));renderDashboard()});$('#dashboard-material').addEventListener('change',renderDashboard);$('#purchase-search').addEventListener('input',renderDashboard);$('#dashboard-refresh').onclick=()=>loadDashboard(true);
const views={dashboard:['dashboard-view','Dashboard acquisti'],inventario:['inventory-view','Inventario'],conteggio:['count-view','Conteggio rapido'],storico:['history-view','Rilevazioni']};document.querySelectorAll('.nav-item').forEach(b=>b.onclick=()=>{document.querySelectorAll('.nav-item').forEach(x=>x.classList.toggle('active',x===b));Object.keys(views).forEach(key=>$('#'+views[key][0]).classList.toggle('hidden',key!==b.dataset.view));$('#page-title').textContent=views[b.dataset.view][1];if(b.dataset.view==='conteggio'){renderCountRows();loadSiloInventory()}if(b.dataset.view==='dashboard')loadDashboard();if(b.dataset.view==='storico')refreshSharedInventories()});
function renderInventoryDetail(inv){
  const rows=(inv.rows||[]).slice(),unassigned=inv.siloUnassigned||[];
  if(activeInventoryId===inv.id&&inventoryEditNewRowDraft)rows.push(inventoryEditNewRowDraft);
  const selectedRow=inventoryDetailRowIndex===null?null:rows[inventoryDetailRowIndex];
  $('#inventory-detail-eyebrow').textContent=selectedRow?'MODIFICA MATERIALE':'DETTAGLIO INVENTARIO';
  $('#inventory-detail-title').textContent=selectedRow?`Modifica ${selectedRow.description||selectedRow.code}`:inv.note||'Conteggio rapido';
  $('#inventory-detail-meta').textContent=selectedRow?`Conteggio inventario · ${new Date(inv.at).toLocaleString('it-IT',{dateStyle:'short',timeStyle:'short'})}`:new Date(inv.at).toLocaleString('it-IT',{dateStyle:'full',timeStyle:'short'})+` · ${rows.length} rilievi${inv.siloCapturedAt?` · screenshot silos ${new Date(inv.siloCapturedAt).toLocaleString('it-IT',{dateStyle:'short',timeStyle:'short'})}`:''}`;
  $('#inventory-detail-note').value=inv.note||'';
  $('#inventory-detail-note-wrap').classList.toggle('hidden',!editingInventory||selectedRow!==null);
  $('#inventory-edit-button').classList.toggle('hidden',editingInventory);
  $('#inventory-save-button').classList.toggle('hidden',!editingInventory);
  $('#inventory-save-button').textContent=selectedRow?'Salva materiale':'Salva modifiche';
  const visibleRows=rows.map((row,index)=>({...row,_index:index})).filter(row=>inventoryDetailRowIndex===null||row._index===inventoryDetailRowIndex);
  const table=`<table class="detail-table"><thead><tr><th>CODICE</th><th>MATERIALE</th><th class="num">PALLET</th><th class="num">KG/PALLET</th><th class="num">SACCHI</th><th class="num">SILOS KG</th></tr></thead><tbody>${groupedHtml(visibleRows,row=>groupOf(row.code),group=>inventoryDetailRowIndex===null?`<tr class="group-row ${groupColorClass(group)}"><td colspan="6"><b>${esc(group)}</b></td></tr>`:'',null,row=>`<tr><td>${esc(row.code||'—')}</td><td>${esc(row.description)}${row.producer?`<small class="stock-sub">${esc(row.producer)}</small>`:''}</td><td class="num">${editingInventory?`<input type="number" min="0" step="any" data-inventory-row="${row._index}" data-inventory-field="pallets" value="${row.pallets??''}" aria-label="Pallet ${esc(row.description)}">`:row.pallets??'—'}</td><td class="num">${editingInventory?`<input type="number" min="0" step="0.1" data-inventory-row="${row._index}" data-inventory-field="palletKgEach" value="${row.palletKgEach??getPalletKgEach(row.code)??''}" aria-label="Kg per pallet ${esc(row.description)}">`:row.palletKgEach??getPalletKgEach(row.code)??'—'}</td><td class="num">${editingInventory?`<input type="number" min="0" step="any" data-inventory-row="${row._index}" data-inventory-field="sacks" value="${row.sacks??''}" aria-label="Sacchi ${esc(row.description)}">`:row.sacks??'—'}</td><td class="num">${editingInventory?`<input type="number" min="0" step="any" data-inventory-row="${row._index}" data-inventory-field="siloKg" value="${row.siloKg??''}" aria-label="Silos kg ${esc(row.description)}">`:row.siloKg==null?'—':`${fmtSiloKg(row.siloKg)} kg`}</td></tr>`).join('')}</tbody></table>`;
  const unassignedHtml=inventoryDetailRowIndex===null&&unassigned.length?`<div class="history-empty silo-history-unassigned"><strong>Posizioni silos non associate</strong><p>${unassigned.map(reading=>`${esc(reading.silo)} livello ${esc(reading.level)}${reading.code?` · codice ${esc(reading.code)}`:''}: ${fmtSiloKg(reading.quantityKg)} kg`).join('<br>')}</p></div>`:'';
  $('#inventory-detail-rows').innerHTML=table+unassignedHtml
}
function openInventoryMaterialEditor(stock){
  const inventory=latestManualInventory();
  if(!inventory){toast('Registra prima una conta manuale per poter modificare l’inventario.');return}
  inventory.rows=Array.isArray(inventory.rows)?inventory.rows:[];
  const codes=[stock.code,stock.sourceCode,...(stock.arcaCodes||[]),...String(stock.code||'').split('/')].map(typeKey).filter(Boolean);
  if(!codes.length){toast('Questo materiale non ha un codice associato e non può essere modificato.');return}
  const index=inventory.rows.findIndex(row=>codes.includes(typeKey(row.code)));
  if(index<0){
    const code=stock.code||stock.sourceCode||(stock.arcaCodes||[])[0]||'';
    inventoryEditNewRowDraft={code,description:stock.description||'',producer:stock.producer||'',pallets:0,sacks:0,siloKg:0,palletKgEach:Number(stock.palletKgEach)>0?Number(stock.palletKgEach):getPalletKgEach(code)};
    inventoryDetailRowIndex=inventory.rows.length
  }else{
    inventoryEditNewRowDraft=null;
    inventoryDetailRowIndex=index
  }
  activeInventoryId=inventory.id;editingInventory=true;renderInventoryDetail(inventory);$('#inventory-detail-dialog').showModal();
  $('#inventory-detail-rows').querySelector('[data-inventory-field="pallets"]')?.focus()
}
$('#items-body').addEventListener('click',event=>{
  const row=event.target.closest('tr');if(!row||row.classList.contains('group-row')||event.target.closest('a,input,select,textarea'))return;
  const button=row.querySelector('[data-inventory-material]');if(!button)return;
  const code=button.dataset.inventoryMaterial;
  const stock=(data.stockItems||[]).find(item=>[item.code,item.sourceCode,...(item.arcaCodes||[])].some(candidate=>typeKey(candidate)===typeKey(code)));
  if(stock)openInventoryMaterialEditor(stock)
});
$('#inventory-history-list').addEventListener('click',e=>{
  const button=e.target.closest('[data-inventory-id]');if(!button)return;
  const inv=data.inventories.find(x=>x.id===button.dataset.inventoryId);if(!inv)return;
  activeInventoryId=inv.id;editingInventory=false;inventoryDetailRowIndex=null;inventoryEditNewRowDraft=null;renderInventoryDetail(inv);$('#inventory-detail-dialog').showModal()
});
$('#inventory-edit-button').onclick=()=>{const inv=data.inventories.find(item=>item.id===activeInventoryId);if(!inv)return;editingInventory=true;renderInventoryDetail(inv)};
$('#inventory-save-button').onclick=async()=>{
  const inv=data.inventories.find(item=>item.id===activeInventoryId);if(!inv)return;
  const resetStock=typeof inv.resetStock==='boolean'?inv.resetStock:!String(inv.note).startsWith('Scansione ');
  const inputs=[...$('#inventory-detail-rows').querySelectorAll('[data-inventory-field]')];
  for(const input of inputs){if(input.value==='' )continue;const value=Number(input.value);if(!Number.isFinite(value)||value<0){toast('Inserisci quantità numeriche non negative.');input.focus();return}}
  if(resetStock)for(const index of new Set(inputs.map(input=>Number(input.dataset.inventoryRow)))){const row=inventoryEditNewRowDraft&&inventoryDetailRowIndex===index?inventoryEditNewRowDraft:inv.rows[index],palletInput=inputs.find(input=>Number(input.dataset.inventoryRow)===index&&input.dataset.inventoryField==='pallets'),weightInput=inputs.find(input=>Number(input.dataset.inventoryRow)===index&&input.dataset.inventoryField==='palletKgEach');if(Number(palletInput?.value)>0&&(!Number(weightInput?.value)||Number(weightInput.value)<=0)){toast(`Inserisci i kg per pallet di ${row.description}.`);weightInput?.focus();return}}
  if(inventoryEditNewRowDraft){inv.rows.push(inventoryEditNewRowDraft);inventoryEditNewRowDraft=null}
  for(const input of inputs){const row=inv.rows[Number(input.dataset.inventoryRow)];row[input.dataset.inventoryField]=input.value===''?null:Number(input.value)}
  if(inventoryDetailRowIndex===null)inv.note=$('#inventory-detail-note').value.trim()||'Conteggio rapido';inv.resetStock=resetStock;inv.updatedAt=new Date().toISOString();editingInventory=false;if(resetStock&&latestManualInventory()?.id===inv.id)applyManualInventoryLocally(inv);save();
  const synced=await syncInventoryRecord(inv);renderInventoryDetail(inv);toast(synced?'Modifiche condivise con gli altri dispositivi':'Modifiche salvate qui; sincronizzazione in attesa');if(synced&&inv.resetStock)syncFromArca(false)
};
$('#inventory-detail-dialog').addEventListener('close',()=>{
  inventoryEditNewRowDraft=null;inventoryDetailRowIndex=null;editingInventory=false
});
function csvCell(s){return `"${String(s??'').replaceAll('"','""')}"`}
$('#export-btn').onclick=()=>{const columns=['Codice Arca','Descrizione','Marca Arca','Famiglia','Pallet','Sacchi','Data rilevazione','Note'];const rows=data.items.filter(i=>i.family==='MAT').map(i=>[i.code,i.description,i.producer,'Mat',i.pallets??'',i.sacks??'',i.countedAt||'',i.notes]);const csv='\uFEFF'+[columns,...rows].map(r=>r.map(csvCell).join(';')).join('\r\n');download(csv,`giacenze_${today()}.csv`,'text/csv;charset=utf-8');toast('CSV esportato')};
function download(content,name,type){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([content],{type}));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)}
function parseCSV(text){const rows=[];let row=[],cell='',quoted=false;for(let i=0;i<text.length;i++){const c=text[i];if(quoted){if(c==='"'&&text[i+1]==='"'){cell+='"';i++}else if(c==='"')quoted=false;else cell+=c}else if(c==='"')quoted=true;else if(c===';'||c===','){row.push(cell);cell=''}else if(c==='\n'||c==='\r'){if(c==='\r'&&text[i+1]==='\n')i++;row.push(cell);if(row.some(x=>x.trim()))rows.push(row);row=[];cell=''}else cell+=c}row.push(cell);if(row.some(x=>x.trim()))rows.push(row);return rows}
function norm(s){return String(s||'').trim().toLocaleLowerCase('it').normalize('NFD').replace(/[\u0300-\u036f]/g,'')}
function isMatFamily(value){return ['mat','materia prima'].includes(norm(value))}
$('#import-file').addEventListener('change',async e=>{const file=e.target.files[0];if(!file)return;try{const rows=parseCSV((await file.text()).replace(/^\uFEFF/,''));if(rows.length<2)throw Error('Nessuna riga dati');const headers=rows.shift().map(norm);const col=(...keys)=>headers.findIndex(h=>keys.includes(h));const code=col('codice','codice arca','codice articolo','articolo','cod. articolo','cd_ar'),desc=col('descrizione','materiale','materiale nome commerciale','descrizione articolo','denominazione'),producer=col('produttore','produttore articolo','marca','cd_armarca'),unit=col('unita','unita di misura','um','cd_armisura'),fam=col('famiglia','cd_argruppo1','codice famiglia'),pallets=col('pallet','pallets'),sacks=col('sacchi','sacco','sacks'),date=col('data rilevazione','data'),notes=col('note');if(desc<0)throw Error('Colonna Materiale o Descrizione non trovata');if(fam<0)throw Error('Colonna Famiglia non trovata: importa solo un elenco verificabile per famiglia Mat');let imported=0,filtered=0;for(const r of rows){if(!isMatFamily(r[fam])){filtered++;continue}const description=(r[desc]||'').trim();if(!description)continue;const articleCode=code<0?'':(r[code]||'').trim();const existing=data.items.find(i=>articleCode&&i.code===articleCode);const item={id:existing?.id||newId(),code:articleCode,producer:producer<0?'':r[producer]||'',unit:unit<0?'':r[unit]||'',description,family:'MAT',pallets:pallets<0||!r[pallets]?.trim()?null:Number(r[pallets].trim().replace(',','.')),sacks:sacks<0||!r[sacks]?.trim()?null:Number(r[sacks].trim().replace(',','.')),countedAt:date<0?'':r[date]||'',notes:notes<0?'':r[notes]||''};if(existing)Object.assign(existing,item);else data.items.push(item);imported++}record(`Importati ${imported} articoli CSV · famiglia Mat`);save();toast(`Importati ${imported}${filtered?` · ignorati ${filtered} non Mat`:''}`)}catch(err){alert(`Importazione non riuscita: ${err.message}`)}finally{e.target.value=''}});
$('#network-label').textContent=navigator.onLine?'Connessione attiva':'Modalità offline';if(!navigator.onLine){document.querySelector('.offline-pill')?.classList.add('is-offline');document.querySelector('.status-dot')?.classList.add('is-offline')}else{document.querySelector('.offline-pill')?.classList.remove('is-offline');document.querySelector('.status-dot')?.classList.remove('is-offline')}window.addEventListener('online',()=>{$('#network-label').textContent='Connessione attiva';document.querySelector('.offline-pill')?.classList.remove('is-offline');document.querySelector('.status-dot')?.classList.remove('is-offline');inventorySyncStatus='Sincronizzazione inventari…';$('#sync-status').textContent=inventorySyncStatus;refreshSharedInventories(true);loadDashboard(true);if(!$('#count-view').classList.contains('hidden'))loadSiloInventory()});window.addEventListener('offline',()=>{$('#network-label').textContent='Modalità offline';document.querySelector('.offline-pill')?.classList.add('is-offline');document.querySelector('.status-dot')?.classList.add('is-offline');inventorySyncStatus='Offline · inventari sul dispositivo';$('#sync-status').textContent=inventorySyncStatus;renderDashboard()});
if('serviceWorker'in navigator)window.addEventListener('load',()=>navigator.serviceWorker.register('./sw.js').catch(()=>{}));
$('#sync-status').textContent=inventorySyncStatus;
const savedManualInventory=latestManualInventory();if(savedManualInventory)applyManualInventoryLocally(savedManualInventory);
if(!navigator.onLine){document.querySelector('.offline-pill')?.classList.add('is-offline');document.querySelector('.status-dot')?.classList.add('is-offline')}render();
if(navigator.onLine){refreshSharedInventories(true);loadDashboard()}
window.addEventListener('focus',()=>refreshSharedInventories());
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')refreshSharedInventories()});
setInterval(()=>{if(navigator.onLine&&document.visibilityState==='visible')refreshSharedInventories()},30*1000);
setInterval(()=>{if(navigator.onLine&&document.visibilityState==='visible')syncFromArca(false)},30*60*1000);

function clearScanResult(){
  $('#scan-output').classList.add('hidden');
  $('#scan-match').classList.add('hidden');
  $('#scan-candidates').innerHTML='';
  $('#ocr-text').textContent='';
  $('#scan-pallets').value='';
  $('#scan-sacks').value='';
  $('#scan-match').dataset.itemId='';
  $('#scan-status').textContent='Scatta una foto leggibile dell’etichetta della materia prima.';
}
function getOcrWorker(){
  if(!ocrWorkerPromise){
    ocrWorkerPromise=Tesseract.createWorker('ita',1,{
      workerPath:new URL('vendor/tesseract/worker.min.js',location.href).href,
      corePath:new URL('vendor/tesseract/tesseract-core-lstm.js',location.href).href,
      langPath:new URL('vendor/tessdata',location.href).href,
      gzip:false,
      logger:message=>{if(message.status)$('#scan-status').textContent=`OCR: ${message.status}${message.progress?` · ${Math.round(message.progress*100)}%`:''}`;}
    }).catch(error=>{ocrWorkerPromise=null;throw error});
  }
  return ocrWorkerPromise;
}
async function prepareScanImage(file){
  if(typeof createImageBitmap!=='function')return file;
  const bitmap=await createImageBitmap(file);
  const scale=Math.min(1,1800/bitmap.width);
  const canvas=document.createElement('canvas');canvas.width=Math.round(bitmap.width*scale);canvas.height=Math.round(bitmap.height*scale);
  const context=canvas.getContext('2d',{willReadFrequently:false});context.filter='grayscale(1) contrast(1.12)';context.drawImage(bitmap,0,0,canvas.width,canvas.height);bitmap.close?.();
  return await new Promise(resolve=>canvas.toBlob(blob=>resolve(blob||file),'image/jpeg',0.88));
}
function scanNorm(value){return String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9]+/g,' ').trim()}
function editDistance(a,b){const row=Array.from({length:b.length+1},(_,i)=>i);for(let i=1;i<=a.length;i++){let diagonal=row[0];row[0]=i;for(let j=1;j<=b.length;j++){const above=row[j];row[j]=Math.min(row[j]+1,row[j-1]+1,diagonal+(a[i-1]===b[j-1]?0:1));diagonal=above}}return row[b.length]}
function scanScore(article,text){
  const textNorm=scanNorm(text),code=scanNorm(article.code).replace(/\s/g,'');
  if(code.length>=4&&textNorm.replace(/\s/g,'').includes(code))return 1.1;
  const name=scanNorm(article.description),nameTokens=name.split(' ').filter(t=>t.length>2),textTokens=textNorm.split(' ').filter(Boolean);
  if(!nameTokens.length||!textTokens.length)return 0;
  if(textNorm.includes(name))return 1;
  const covered=nameTokens.filter(token=>textTokens.some(word=>word===token||(token.length>=5&&word.length>=5&&editDistance(token,word)<=Math.max(1,Math.floor(token.length*0.15))))).length;
  return covered/nameTokens.length;
}
function selectScannedArticle(item){
  $('#scan-match').dataset.itemId=item.id;$('#scan-material-name').textContent=item.description;$('#scan-material-code').textContent=`${item.code} · ${item.unit||'unità non indicata'}`;
  $('#scan-match').classList.remove('hidden');$('#scan-candidates').innerHTML='';
}
$('#scan-material').onclick=$('#scan-material-count').onclick=()=>{clearScanResult();$('#scan-dialog').showModal()};
$('#take-scan-photo').onclick=()=>{if(!data.items.some(i=>i.family==='MAT')){toast('Collega Arca e carica prima il catalogo Mat');return}$('#scan-camera').click()};
$('#scan-rescan').onclick=()=>{clearScanResult();$('#scan-camera').click()};
$('#scan-camera').addEventListener('change',async event=>{
  const file=event.target.files?.[0];event.target.value='';if(!file)return;
  $('#scan-output').classList.remove('hidden');$('#scan-match').classList.add('hidden');$('#scan-candidates').innerHTML='';$('#scan-status').textContent='Preparo l’immagine…';
  try{
    const worker=await getOcrWorker();$('#scan-status').textContent='Leggo il testo dell’etichetta…';
    const image=await prepareScanImage(file);const result=await worker.recognize(image);const text=result.data.text.trim();$('#ocr-text').textContent=text||'Nessun testo leggibile';
    if(!text)throw Error('Non riesco a leggere il testo. Avvicina la fotocamera e riprova.');
    const catalog=data.items.filter(i=>i.family==='MAT');const ranked=catalog.map(item=>({item,score:scanScore(item,text)})).sort((a,b)=>b.score-a.score);const best=ranked[0],second=ranked[1];
    if(!best||best.score<0.35){$('#scan-status').textContent='Non trovo una corrispondenza nel catalogo Mat. Riprova con l’etichetta più vicina e a fuoco.';return}
    if(best.score>=0.78&&(!second||best.score-second.score>=0.16)){selectScannedArticle(best.item);$('#scan-status').textContent='Materiale riconosciuto. Verifica il nome e inserisci il conteggio.';return}
    $('#scan-status').textContent='Ho letto il testo; scegli il materiale corrispondente.';
    $('#scan-candidates').innerHTML='<p class="candidate-title">Materiali più simili</p>'+ranked.filter(x=>x.score>=0.3).slice(0,5).map(x=>`<button type="button" class="candidate-button" data-scan-item="${esc(x.item.id)}"><span><strong>${esc(x.item.description)}</strong><small>${esc(x.item.code)}</small></span><span>Seleziona ›</span></button>`).join('');
  }catch(error){$('#scan-status').textContent=error.message||'Scansione non riuscita. Controlla la foto e riprova.'}
});
$('#scan-candidates').addEventListener('click',event=>{const button=event.target.closest('[data-scan-item]');if(!button)return;const item=data.items.find(i=>i.id===button.dataset.scanItem);if(item)selectScannedArticle(item)});
$('#save-scan-count').onclick=()=>{const item=data.items.find(i=>i.id===$('#scan-match').dataset.itemId);if(!item)return;const pallets=$('#scan-pallets').value,sacks=$('#scan-sacks').value;if(pallets===''&&sacks===''){toast('Inserisci almeno pallet o sacchi');return}const countedPallets=pallets===''?null:Number(pallets),countedSacks=sacks===''?null:Number(sacks);if(countedPallets!==null)item.pallets=countedPallets;if(countedSacks!==null)item.sacks=countedSacks;item.countedAt=today();const note=`Scansione ${item.code}`,at=new Date().toISOString(),inventory={id:newId(),at,updatedAt:at,note,resetStock:false,rows:[{code:item.code,description:item.description,producer:item.producer||'',pallets:countedPallets,sacks:countedSacks}]};data.inventories.push(inventory);record(`${note} · pallet ${countedPallets??'—'} · sacchi ${countedSacks??'—'}`);save();$('#scan-dialog').close();syncInventoryRecord(inventory).then(synced=>toast(`${item.description}: inventario ${synced?'condiviso':'salvato su questo dispositivo'}`))};
$('#export-inventory-xlsx').onclick=async()=>{const button=$('#export-inventory-xlsx');const q=$('#search').value.trim().toLocaleLowerCase('it');const rows=(data.stockItems||[]).filter(i=>i.currentKg==null||Number(i.currentKg)!==0).filter(i=>`${i.code} ${i.description} ${i.producer} ${(i.arcaCodes||[]).join(' ')}`.toLocaleLowerCase('it').includes(q));if(!rows.length){toast('Nessuna riga da esportare');return}if(!navigator.onLine){toast('Esportazione Excel disponibile solo con il server raggiungibile');return}button.disabled=true;try{const response=await fetch('/api/giacenza/export',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({rows:rows.map(i=>({...i,group:i.group||groupOf(i.code)})),groupOrder:data.groupOrder||[]})});const result=await response.json();if(!response.ok)throw Error(result.detail||'Esportazione non riuscita');toast(`Excel salvato nella cartella condivisa · ${result.filename}`)}catch(error){console.error('Export inventario:',error);toast(error.message)}finally{button.disabled=false}};
