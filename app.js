import * as pdfjsLib from './pdf.min.mjs';
{
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs', import.meta.url).href;
const BASE = new URL('./', import.meta.url).href;
const CFG = window.BANCA || { CLIENT_ID: '', COLLECTIONS: [] };
const API = 'https://www.googleapis.com/drive/v3/';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ls = {
  get(k, d) { try { const v = localStorage.getItem('banca:' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('banca:' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('banca:' + k); } catch {} }
};
const mb = n => Math.round(n / 1048576) + ' MB';

/* ---------- IndexedDB ---------- */
let dbp = null;
function idb() {
  if (dbp) return dbp;
  dbp = new Promise(res => {
    try {
      const r = indexedDB.open('banca', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('pdfs'); r.result.createObjectStore('thumbs'); };
      r.onsuccess = () => res(r.result); r.onerror = () => res(null);
    } catch { res(null); }
  });
  return dbp;
}
function tx(store, mode, fn) {
  return idb().then(db => db ? new Promise(res => { try { const t = db.transaction(store, mode); const q = fn(t.objectStore(store)); t.oncomplete = () => res(q && 'result' in q ? q.result : true); t.onerror = t.onabort = () => res(null); } catch { res(null); } }) : null);
}
const iget = (s, k) => tx(s, 'readonly', o => o.get(k));
const iput = (s, k, v) => tx(s, 'readwrite', o => o.put(v, k));
const idel = (s, k) => tx(s, 'readwrite', o => o.delete(k));
const ikeys = s => tx(s, 'readonly', o => o.getAllKeys()).then(r => r || []);

/* ---------- login Google (fluxo por redirecionamento) ---------- */
function readTokenFromHash() {
  if (!location.hash.includes('access_token=') && !location.hash.includes('error=')) return;
  const p = new URLSearchParams(location.hash.slice(1));
  const st = ls.get('authstate', null);
  history.replaceState(null, '', location.pathname + location.search);
  if (p.get('error')) { ls.set('autherr', p.get('error')); return; }
  if (st && p.get('state') !== st) return;
  ls.set('token', { t: p.get('access_token'), exp: Date.now() + (Number(p.get('expires_in')) || 3600) * 1000 - 60000 });
  ls.del('autherr');
}
function token() { const t = ls.get('token', null); return t && t.exp > Date.now() ? t.t : null; }
function login(silent, intent) {
  if (!CFG.CLIENT_ID || CFG.CLIENT_ID.startsWith('COLE_')) { setMsg('Falta configurar o ID do cliente do Google no arquivo config.js.'); return; }
  const state = Math.random().toString(36).slice(2);
  ls.set('authstate', state);
  if (intent) ls.set('intent', intent);
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.search = new URLSearchParams({
    client_id: CFG.CLIENT_ID, redirect_uri: location.origin + location.pathname, response_type: 'token',
    scope: 'https://www.googleapis.com/auth/drive.readonly', include_granted_scopes: 'true', state,
    prompt: silent ? 'none' : 'select_account', ...(ls.get('hint', '') ? { login_hint: ls.get('hint', '') } : {})
  }).toString();
  location.href = u.href;
}
class AuthNeeded extends Error {}
async function api(path, opts = {}) {
  const t = token();
  if (!t) throw new AuthNeeded();
  const r = await fetch(path.startsWith('http') ? path : API + path, { ...opts, headers: { Authorization: 'Bearer ' + t, ...(opts.headers || {}) } });
  if (r.status === 401) { ls.del('token'); throw new AuthNeeded(); }
  if (!r.ok) { let m = ''; try { m = (await r.json()).error.message; } catch {} throw new Error(m || 'O Drive respondeu com erro ' + r.status); }
  return r;
}
// garante login: se o token venceu, vai ao Google em silêncio e volta já fazendo o que foi pedido
function needAuth(intent) {
  if (!navigator.onLine) { setMsg('Sem internet. As edições já baixadas continuam abrindo normalmente.'); return; }
  const err = ls.get('autherr', null);
  if (err) { ls.del('autherr'); showLogin(true); setMsg('Entre com sua conta Google para ver as edições do Drive.'); return; }
  login(!!ls.get('everLogged', false), intent);
}
function showLogin(on) { $('#login').hidden = !on; $('#refresh').hidden = on; }
$('#login').onclick = () => login(false);

/* ---------- estado ---------- */
let items = ls.get('items', []);
let saved = new Map();
let thumbs = {};
let progress = ls.get('prog', {});
let mag = ls.get('mag', CFG.COLLECTIONS[0]?.key || '');
let tab = 'all';
let swReady = false;

const MESES = { jan: 'Janeiro', fev: 'Fevereiro', mar: 'Março', abr: 'Abril', mai: 'Maio', jun: 'Junho', jul: 'Julho', ago: 'Agosto', set: 'Setembro', out: 'Outubro', nov: 'Novembro', dez: 'Dezembro' };
function parse(title, parentId, folders, col) {
  let t = String(title).replace(/\s+/g, ' ').replace(/^c[óo]pia de\s+/i, '').replace(/\.pdf$/i, '').trim();
  let name = col.name, num = null, suf = '', rest = t;
  const m = t.match(/^(.*?)\s*(?:#|\bed(?:i[çc][ãa]o)?\.?\s*|\bn[º°o]\.?\s*)(\d+)([a-z]?)\b\s*(.*)$/i) || t.match(/^(\D*?)\s*(\d+)([a-z]?)\b\s*(.*)$/i);
  if (m) {
    const nm = m[1].replace(/^revista\s+/i, '').replace(/[\s\-–—:]+$/, '').trim();
    name = !nm || nm.toLowerCase() === col.name.toLowerCase() ? col.name : nm;
    num = parseInt(m[2], 10); suf = (m[3] || '').toUpperCase(); rest = m[4];
  }
  let when = '';
  const d = rest.match(/\(([^)]*)\)/);
  if (d) { when = d[1].replace('/', ' '); rest = rest.replace(d[0], ''); }
  if (!when) {
    const y = rest.match(/\b(?:(janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)\.?\s*[\/-]?\s*)?((?:19|20)\d\d)\b/i);
    if (y) { const mo = y[1] ? (MESES[y[1].slice(0, 3).toLowerCase()] || y[1]) : ''; when = (mo ? mo[0].toUpperCase() + mo.slice(1).toLowerCase() + ' ' : '') + y[2]; rest = rest.replace(y[0], ''); }
  }
  const who = rest.replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, '').trim();
  const yr = parseInt((when.match(/(?:19|20)\d\d/) || [])[0], 10) || null;
  const cat = parentId === col.folder ? col.rootLabel : (folders[parentId] || 'Outras');
  return { mag: name, num, suf, who, when, yr, cat, col: col.key };
}
const label = i => i.num != null ? '#' + String(i.num).padStart(3, '0') + (i.suf || '') : '—';
const short = i => `${i.mag}${i.num != null ? ' #' + i.num + (i.suf || '') : ''}`;
function setMsg(text, btnLabel, fn) {
  const el = $('#msg'); el.textContent = text || '';
  if (text && btnLabel) { const b = document.createElement('button'); b.className = 'btn'; b.type = 'button'; b.textContent = btnLabel; b.onclick = fn; el.append(document.createElement('br'), b); }
}

/* ---------- lista do Drive ---------- */
async function listAll(q) {
  const out = []; let pageToken = '';
  do {
    const p = new URLSearchParams({ q, pageSize: '1000', fields: 'nextPageToken,files(id,name,size,parents,thumbnailLink)', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', ...(pageToken ? { pageToken } : {}) });
    const r = await (await api('files?' + p)).json();
    out.push(...(r.files || [])); pageToken = r.nextPageToken || '';
  } while (pageToken);
  return out;
}
async function listFolderTree(root) {
  // pastas descendentes (até 3 níveis), depois PDFs de todas elas
  const folders = { [root]: '' }; let frontier = [root];
  for (let lvl = 0; lvl < 3 && frontier.length; lvl++) {
    const q = '(' + frontier.map(id => `'${id}' in parents`).join(' or ') + `) and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    const sub = await listAll(q); frontier = [];
    for (const f of sub) { folders[f.id] = f.name; frontier.push(f.id); }
  }
  const ids = Object.keys(folders), files = [];
  for (let i = 0; i < ids.length; i += 20) {
    const q = '(' + ids.slice(i, i + 20).map(id => `'${id}' in parents`).join(' or ') + `) and mimeType = 'application/pdf' and trashed = false`;
    files.push(...await listAll(q));
  }
  return { folders, files };
}
let refreshing = false;
async function refresh() {
  if (refreshing) return;
  if (!token()) { needAuth({ do: 'refresh' }); return; }
  refreshing = true; setMsg(''); $('#refresh').textContent = 'Atualizando…'; $('#status').textContent = 'Lendo o Drive…';
  try {
    const next = [];
    for (const col of CFG.COLLECTIONS) {
      const { folders, files } = await listFolderTree(col.folder);
      for (const f of files) next.push({ id: f.id, title: f.name, size: Number(f.size) || 0, thumb: f.thumbnailLink || '', ...parse(f.name, (f.parents || [])[0], folders, col) });
    }
    items = next; ls.set('items', items); ls.set('listedAt', Date.now()); ls.set('everLogged', true);
  } catch (e) {
    if (e instanceof AuthNeeded) { refreshing = false; needAuth({ do: 'refresh' }); return; }
    setMsg('Não consegui ler o Drive: ' + e.message, 'Tentar de novo', refresh);
  } finally { refreshing = false; $('#refresh').textContent = 'Atualizar do Drive'; render(); }
}

/* ---------- estante ---------- */
const noCover = new Set();
let ncT;
function coverFailed(id) {
  noCover.add(id);
  // tira do cache a resposta ruim, para tentar de novo na próxima atualização
  try { caches.open('banca-covers-v1').then(c => c.delete(new URL('cover/' + id, location.href).href)); } catch {}
  clearTimeout(ncT); ncT = setTimeout(coverBar, 400);
}
document.addEventListener('error', e => { const t = e.target; if (t && t.tagName === 'IMG' && t.dataset.c) { coverFailed(t.dataset.c); t.remove(); } }, true);
function missingCovers() { return items.filter(i => i.col === mag && !thumbs[i.id] && (noCover.has(i.id) || (swReady && !i.thumb))); }
let genning = false;
function coverBar() {
  if (genning || $('#reader').classList.contains('on')) return;
  const miss = missingCovers();
  if (!miss.length) { if ($('#msg').dataset.k === 'cov') { setMsg(''); $('#msg').dataset.k = ''; } return; }
  if ($('#msg').textContent && $('#msg').dataset.k !== 'cov') return;
  setMsg(`${miss.length} ${miss.length === 1 ? 'capa não veio' : 'capas não vieram'} do Drive. Posso gerar a partir do PDF. Leva alguns segundos por edição e é melhor no Wi-Fi.`, 'Gerar capas', () => genCovers(miss));
  $('#msg').dataset.k = 'cov';
}
async function coverFromPdf(item) {
  const t = token(); if (!t) throw new AuthNeeded();
  const doc = await pdfjsLib.getDocument({
    url: API + 'files/' + encodeURIComponent(item.id) + '?alt=media&supportsAllDrives=true',
    httpHeaders: { Authorization: 'Bearer ' + t }, length: item.size || undefined,
    rangeChunkSize: 1 << 18, disableAutoFetch: true, disableStream: true,
    wasmUrl: BASE, standardFontDataUrl: BASE, useSystemFonts: true, isEvalSupported: false
  }).promise;
  try {
    const page = await doc.getPage(1); const v1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: 360 / v1.width });
    const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
    await page.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp }).promise;
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', .78));
    if (blob) { await iput('thumbs', item.id, blob); thumbs[item.id] = URL.createObjectURL(blob); noCover.delete(item.id); }
  } finally { try { doc.destroy(); } catch {} }
}
async function genCovers(list) {
  if (genning) return;
  if (!token()) { needAuth({ do: 'refresh' }); return; }
  genning = true; let ok = 0, n = 0;
  for (const it of list) {
    n++; setMsg(`Gerando capas… ${n} de ${list.length}`); $('#msg').dataset.k = 'cov';
    try { await coverFromPdf(it); ok++; } catch (e) { if (e instanceof AuthNeeded) { genning = false; needAuth({ do: 'refresh' }); return; } }
  }
  genning = false; setMsg(ok === list.length ? '' : `Gerei ${ok} de ${list.length} capas. As que faltam aparecem quando você abrir a edição.`);
  render();
}
function coverSrc(i) {
  if (thumbs[i.id]) return thumbs[i.id];
  if (!swReady) return '';
  const big = i.thumb ? i.thumb.replace(/=s\d+$/, '=s600') : '';
  return 'cover/' + encodeURIComponent(i.id) + (big ? '?src=' + encodeURIComponent(big) : '');
}
function card(i) {
  const pg = progress[i.id];
  const pct = pg && pg.n ? Math.round((pg.p + 1) / pg.n * 100) : 0;
  const src = coverSrc(i);
  return `<button class="ed" type="button" data-id="${esc(i.id)}">
    ${saved.has(i.id) ? (tab === 'saved' ? `<span class="pill rm" role="button" aria-label="Remover do aparelho">✕ remover · ${mb(saved.get(i.id) || i.size)}</span>` : '<span class="pill">no aparelho</span>') : ''}
    <div class="cov"><div class="ph"><span class="mag">${esc(i.mag)}</span><span class="num">${label(i)}</span></div>${src ? `<img alt="" loading="lazy" src="${esc(src)}" data-c="${esc(i.id)}">` : ''}</div>
    ${pct ? `<div class="prog"><i style="width:${pct}%"></i></div>` : ''}
    <div class="meta"><div class="who">${esc(i.who || short(i))}</div><div class="when">${esc(i.when || '')}${i.size ? (i.when ? ' · ' : '') + mb(i.size) : ''}</div></div>
  </button>`;
}
function subgroups(arr) {
  if (arr.length < 24) return [['', arr]];
  const out = new Map();
  const dated = arr.filter(i => i.yr).length / arr.length >= .7;
  for (const i of arr) {
    let k;
    if (dated) k = i.yr ? (i.yr >= 2000 ? 'Anos 2000' : 'Anos ' + String(i.yr).slice(2, 3) + '0') : 'Sem data';
    else if (i.num != null) { const a = Math.floor((i.num - 1) / 50) * 50 + 1; k = `Edições ${a} a ${a + 49}`; }
    else k = 'Outras';
    if (!out.has(k)) out.set(k, []); out.get(k).push(i);
  }
  return [...out.entries()];
}
function applyTheme() {
  const c = CFG.COLLECTIONS.find(x => x.key === mag) || {}; const th = c.theme || {};
  const r = document.documentElement.style;
  r.setProperty('--y', th.bg || '#ffd400'); r.setProperty('--topink', th.ink || '#111'); r.setProperty('--r', th.accent || '#e30613');
  const meta = document.querySelector('meta[name=theme-color]'); if (meta) meta.content = th.bg || '#ffd400';
}
function render() {
  applyTheme();
  const cols = CFG.COLLECTIONS;
  if (!cols.some(c => c.key === mag)) mag = cols[0]?.key || '';
  $('#tabs').innerHTML = cols.length > 1 ? cols.map(c => `<button class="tab" type="button" data-k="${esc(c.key)}" aria-pressed="${c.key === mag}">${esc(c.name)}<small>${items.filter(i => i.col === c.key).length || ''}</small></button>`).join('') : '';
  const mine = items.filter(i => i.col === mag);
  const cats = []; mine.forEach(i => { if (!cats.includes(i.cat)) cats.push(i.cat); });
  const rank = c => c === (cols.find(x => x.key === mag) || {}).rootLabel ? '0' : '1' + c;
  cats.sort((a, b) => rank(a) < rank(b) ? -1 : 1);
  if (tab !== 'all' && tab !== 'saved' && !cats.includes(tab)) tab = 'all';
  $('#chips').innerHTML = mine.length ? [['all', 'Tudo'], ...cats.map(c => [c, c]), ['saved', 'Baixadas']].map(([k, l]) => `<button class="chip" type="button" data-k="${esc(k)}" aria-pressed="${k === tab}">${esc(l)}</button>`).join('') : '';
  const q = $('#q').value.trim().toLowerCase().replace(/^#0*/, '');
  let list = mine.slice();
  if (tab === 'saved') list = list.filter(i => saved.has(i.id));
  else if (tab !== 'all') list = list.filter(i => i.cat === tab);
  if (q) list = list.filter(i => (i.title + ' ' + i.num + ' ' + i.who + ' ' + i.when).toLowerCase().includes(q));
  list.sort((a, b) => (rank(a.cat) < rank(b.cat) ? -1 : rank(a.cat) > rank(b.cat) ? 1 : 0) || (a.num ?? 1e9) - (b.num ?? 1e9) || a.title.localeCompare(b.title));
  let html = '';
  if (!items.length) {
    html = token() || refreshing ? `<p class="empty">Buscando suas edições…</p>` :
      `<div class="welcome"><h2>Bem-vindo à Banca</h2><p>Entre com a conta Google onde estão as revistas. O app só lê os arquivos, não altera nada no seu Drive.</p><button class="btn" type="button" id="wlogin">Entrar com Google</button></div>`;
  } else {
    const reading = mine.filter(i => progress[i.id]).sort((a, b) => progress[b.id].t - progress[a.id].t).slice(0, 6);
    if (reading.length && !q && tab === 'all') html += `<h2>Continuar lendo</h2><div class="grid">${reading.map(card).join('')}</div>`;
    if (tab === 'saved') {
      const tot = list.reduce((a, i) => a + (saved.get(i.id) || 0), 0);
      html += `<p class="empty" style="padding-bottom:0">${list.length} ${list.length === 1 ? 'edição ocupando' : 'edições ocupando'} ${mb(tot)} neste aparelho. ${list.length ? '<button class="btn ghost" type="button" id="wipe" style="color:var(--ink);border-color:var(--ink)">Apagar todas do aparelho</button>' : ''}</p>`;
    }
    if (!list.length) html += `<p class="empty">Nada encontrado.</p>`;
    else {
      const groups = {}; list.forEach(i => (groups[i.cat] = groups[i.cat] || []).push(i));
      for (const [c, arr] of Object.entries(groups)) {
        html += `<h2>${esc(c)} <small>${arr.length}</small></h2>`;
        for (const [sub, part] of subgroups(arr)) html += (sub ? `<h3>${esc(sub)}</h3>` : '') + `<div class="grid">${part.map(card).join('')}</div>`;
      }
    }
  }
  $('#lib').innerHTML = html;
  clearTimeout(ncT); ncT = setTimeout(coverBar, 1500);
  const at = ls.get('listedAt', 0);
  if (!refreshing) $('#status').innerHTML = items.length ? `<b>${mine.length}</b> edições${at ? ' · atualizado em ' + new Date(at).toLocaleDateString('pt-BR') : ''}` : '';
}
$('#tabs').addEventListener('click', e => { const b = e.target.closest('.tab'); if (b) { mag = b.dataset.k; ls.set('mag', mag); tab = 'all'; render(); } });
$('#chips').addEventListener('click', e => { const b = e.target.closest('.chip'); if (b) { tab = b.dataset.k; render(); } });
$('#q').addEventListener('input', render);
$('#refresh').addEventListener('click', refresh);
$('#lib').addEventListener('click', async e => {
  if (e.target.id === 'wlogin') { login(false); return; }
  if (e.target.id === 'wipe') {
    if (e.target.dataset.sure !== '1') { e.target.dataset.sure = '1'; e.target.textContent = 'Toque de novo para confirmar'; return; }
    for (const k of saved.keys()) await idel('pdfs', k);
    saved.clear(); render(); return;
  }
  const rm = e.target.closest('.pill.rm');
  if (rm) {
    const id = rm.closest('.ed').dataset.id;
    if (rm.dataset.sure !== '1') { rm.dataset.sure = '1'; rm.textContent = 'toque de novo p/ confirmar'; setTimeout(() => { if (rm.isConnected) render(); }, 3500); return; }
    await removeDownload(id); render(); return;
  }
  const b = e.target.closest('.ed'); if (b) openItem(items.find(i => i.id === b.dataset.id));
});

/* ---------- abrir edição ---------- */
function failed(text, label, fn) {
  loading(true, text); $('#loading .spin').style.display = 'none';
  const b = $('#lbtn'); b.hidden = !label; if (label) { b.textContent = label; b.onclick = fn; }
}
async function download(item, onProgress) {
  const r = await api(`files/${encodeURIComponent(item.id)}?alt=media&supportsAllDrives=true`);
  const total = Number(r.headers.get('content-length')) || item.size || 0;
  if (!r.body || !r.body.getReader) return await r.blob();
  const rd = r.body.getReader(); let blob = new Blob([]), parts = [], pending = 0, got = 0, last = 0;
  for (;;) {
    const { done, value } = await rd.read(); if (done) break;
    parts.push(value); pending += value.length; got += value.length;
    if (pending > 16 * 1048576) { blob = new Blob([blob, ...parts]); parts = []; pending = 0; }
    if (onProgress && performance.now() - last > 250) { last = performance.now(); onProgress(got, total); }
  }
  return new Blob([blob, ...parts], { type: 'application/pdf' });
}
class BlobRange extends pdfjsLib.PDFDataRangeTransport {
  constructor(blob) { super(blob.size, null); this.blob = blob; }
  requestDataRange(begin, end) { this.blob.slice(begin, end).arrayBuffer().then(b => this.onDataRange(begin, new Uint8Array(b))); }
}
const PDFOPTS = { wasmUrl: BASE, standardFontDataUrl: BASE, useSystemFonts: true, isEvalSupported: false, rangeChunkSize: 1 << 20, disableAutoFetch: true, disableStream: true };
const AUTO_SAVE = 60 * 1048576;
let saving = null;
async function saveOffline(item) {
  if (saving || saved.has(item.id)) return;
  saving = item.id; $('#dl').textContent = '0%';
  try {
    const blob = await download(item, (g, t) => { if (t) $('#dl').textContent = Math.round(g / t * 100) + '%'; });
    if (await iput('pdfs', item.id, blob)) { saved.set(item.id, blob.size); hint('Edição guardada no aparelho'); try { navigator.storage?.persist?.(); } catch {} }
    else hint('Não coube no aparelho. Libere espaço na aba Baixadas.');
  } catch (e) { hint(e instanceof AuthNeeded ? 'Sessão expirada: entre de novo para baixar' : 'O download falhou'); }
  saving = null; dlButton();
}
function dlButton() {
  const b = $('#dl'); const it = R.item;
  if (!it || !$('#reader').classList.contains('on')) return;
  if (saved.has(it.id)) { b.textContent = '✓'; b.disabled = true; b.title = 'Guardada no aparelho'; }
  else if (saving === it.id) { b.disabled = true; }
  else { b.textContent = '⤓'; b.disabled = false; b.title = 'Baixar para ler offline'; }
}
async function removeDownload(id) {
  await idel('pdfs', id); saved.delete(id);
}
async function openItem(item) {
  if (!item) return;
  enterReader(); showUI(false);
  $('#rtitle').textContent = short(item) + (item.who ? ' · ' + item.who : '');
  sheet.innerHTML = ''; $('#lbtn').hidden = true; $('#loading .spin').style.display = ''; loading(true, 'Abrindo…');
  R.item = item; dlButton();
  try {
    let blob = await iget('pdfs', item.id);
    if (!blob) {
      if (!navigator.onLine) { failed('Você está sem internet e esta edição ainda não foi baixada para o aparelho.'); return; }
      if (!token()) throw new AuthNeeded();
      if (item.size && item.size <= AUTO_SAVE) {
        // edições menores: baixa inteira e guarda, abre na hora depois
        blob = await download(item, (g, t) => { if (t) $('#ltext').textContent = `Baixando do Drive… ${Math.min(99, Math.round(g / t * 100))}%\n${mb(g)} de ${mb(t)}`; });
        if (await iput('pdfs', item.id, blob)) saved.set(item.id, blob.size);
        try { navigator.storage?.persist?.(); } catch {}
      }
    }
    if (blob) await openSource({ range: new BlobRange(blob) }, item);
    else {
      // edições grandes: lê direto do Drive, página por página
      loading(true, `Abrindo direto do Drive (${mb(item.size)})…\nAs páginas carregam conforme você lê. Para ler offline, toque em ⤓.`);
      await openSource({ url: API + 'files/' + encodeURIComponent(item.id) + '?alt=media&supportsAllDrives=true', httpHeaders: { Authorization: 'Bearer ' + token() }, length: item.size || undefined }, item);
    }
    dlButton();
  } catch (e) {
    if (e instanceof AuthNeeded || /401|unauthori/i.test(e && e.message || '')) { ls.del('token'); failed('Sua sessão com o Google expirou.', 'Entrar de novo', () => needAuth({ do: 'open', id: item.id })); return; }
    failed('Não deu para abrir esta edição. ' + (e.message || ''), 'Tentar de novo', () => openItem(item));
  }
}
/* ---------- leitor ---------- */
const R = { doc: null, item: null, sizes: [], idx: 0, spreads: [], mode: ls.get('mode', 'auto'), z: 1, tx: 0, ty: 0, ox: 0, oy: 0, w: 0, h: 0, tasks: [], gen: 0 };
const stage = $('#stage'), sheet = $('#sheet');
const cache = new Map();

function loading(on, text) { $('#loading').classList.toggle('on', on); if (text) $('#ltext').textContent = text; }
let hintT; function hint(t) { const h = $('#hint'); h.textContent = t; h.classList.add('on'); clearTimeout(hintT); hintT = setTimeout(() => h.classList.remove('on'), 1600); }
let uiT; function showUI(autoHide) { $('#reader').classList.remove('hide'); clearTimeout(uiT); if (autoHide) uiT = setTimeout(() => $('#reader').classList.add('hide'), 2600); }
function toggleUI() { $('#reader').classList.contains('hide') ? showUI(false) : $('#reader').classList.add('hide'); }

function enterReader() { $('#reader').classList.add('on'); try { if (location.hash !== '#leitura') location.hash = 'leitura'; } catch {} }
async function openSource(src, item) {
  $('#loading .spin').style.display = ''; $('#lbtn').hidden = true;
  loading(true, 'Preparando as páginas…');
  if (R.doc) { try { R.doc.destroy(); } catch {} }
  cache.clear();
  R.doc = await pdfjsLib.getDocument({ ...PDFOPTS, ...src }).promise;
  R.item = item;
  const n = R.doc.numPages;
  R.sizes = new Array(n).fill(null);
  const p1 = await R.doc.getPage(1); const v = p1.getViewport({ scale: 1 });
  R.sizes.fill({ w: v.width, h: v.height });
  const startPage = progress[item.id]?.p || 0;
  layoutSpreads(startPage);
  loading(false);
  hint(startPage ? `Retomando na página ${startPage + 1}` : 'Toque nas bordas ou deslize para virar');
  showUI(true);
  show();
  makeThumb(item);
}
function isDouble() { return R.mode === '2' || (R.mode === 'auto' && stage.clientWidth > stage.clientHeight && stage.clientWidth >= 560); }
function layoutSpreads(keepPage) {
  const n = R.doc.numPages, s = [];
  if (isDouble()) { s.push([0]); for (let i = 1; i < n; i += 2) s.push(i + 1 < n ? [i, i + 1] : [i]); }
  else for (let i = 0; i < n; i++) s.push([i]);
  R.spreads = s;
  R.idx = Math.max(0, s.findIndex(sp => sp.includes(keepPage)));
  $('#slider').max = s.length - 1;
  $('#mode').textContent = R.mode === 'auto' ? 'Auto' : R.mode === '2' ? 'Dupla' : 'Simples';
}
function curPage() { return R.spreads[R.idx]?.[0] || 0; }
async function size(i) {
  if (R.sizes[i] && R.sizes[i].real) return R.sizes[i];
  const p = await R.doc.getPage(i + 1); const v = p.getViewport({ scale: 1 });
  return (R.sizes[i] = { w: v.width, h: v.height, real: true });
}
function geometry(dims) {
  const pad = 8, W = stage.clientWidth - pad * 2, H = stage.clientHeight - pad * 2;
  const hh = Math.max(...dims.map(d => d.h));
  const tw = dims.reduce((a, d) => a + d.w * hh / d.h, 0);
  const s = Math.min(W / tw, H / hh);
  return { s, hh, cw: dims.map(d => Math.floor(d.w * hh / d.h * s)), ch: Math.floor(hh * s) };
}
function maxPx(cssW, cssH, z) {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  let k = dpr * z;
  const cap = 4096, area = 12e6;
  k = Math.min(k, cap / cssW, cap / cssH, Math.sqrt(area / (cssW * cssH)));
  return Math.max(1, k);
}
async function renderPage(i, cssW, cssH, k, gen) {
  const key = `${i}:${Math.round(cssW * k)}`;
  if (cache.has(key)) return cache.get(key);
  const page = await R.doc.getPage(i + 1);
  const v1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: cssW * k / v1.width });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const task = page.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp });
  R.tasks.push(task);
  try { await task.promise; } catch (e) { return null; }
  if (gen !== R.gen && k > 3) return null;
  cache.set(key, c);
  if (cache.size > 10) cache.delete(cache.keys().next().value);
  return c;
}
async function show() {
  const gen = ++R.gen;
  R.tasks.forEach(t => { try { t.cancel(); } catch {} }); R.tasks = [];
  R.z = 1; R.tx = 0; R.ty = 0;
  const sp = R.spreads[R.idx];
  const dims = await Promise.all(sp.map(size));
  if (gen !== R.gen) return;
  const g = geometry(dims);
  R.w = g.cw.reduce((a, b) => a + b, 0); R.h = g.ch;
  R.ox = (stage.clientWidth - R.w) / 2; R.oy = (stage.clientHeight - R.h) / 2;
  sheet.style.left = R.ox + 'px'; sheet.style.top = R.oy + 'px';
  apply();
  sheet.innerHTML = '';
  const slots = sp.map((pi, j) => { const c = document.createElement('canvas'); c.style.width = g.cw[j] + 'px'; c.style.height = g.ch + 'px'; sheet.append(c); return c; });
  R.slots = { sp, cw: g.cw, ch: g.ch, els: slots };
  updateLabel(); saveProgress();
  await paint(gen, 1);
  if (gen === R.gen) prefetch(gen);
}
async function paint(gen, z) {
  const S = R.slots; if (!S) return;
  await Promise.all(S.sp.map(async (pi, j) => {
    const k = maxPx(S.cw[j], S.ch, z);
    const src = await renderPage(pi, S.cw[j], S.ch, k, gen);
    if (!src || gen !== R.gen) return;
    const dst = S.els[j];
    if (dst.width === src.width) return;
    dst.width = src.width; dst.height = src.height;
    dst.getContext('2d').drawImage(src, 0, 0);
  }));
}
async function prefetch(gen) {
  for (const d of [1, -1]) {
    const sp = R.spreads[R.idx + d]; if (!sp) continue;
    const dims = await Promise.all(sp.map(size));
    const g = geometry(dims);
    for (let j = 0; j < sp.length; j++) { if (gen !== R.gen) return; await renderPage(sp[j], g.cw[j], g.ch, maxPx(g.cw[j], g.ch, 1), gen); }
  }
}
function updateLabel() {
  const sp = R.spreads[R.idx], n = R.doc.numPages;
  $('#slider').value = R.idx;
  $('#plabel').textContent = `${sp.map(p => p + 1).join('–')} de ${n}`;
}
function saveProgress() {
  if (!R.item) return;
  progress[R.item.id] = { p: curPage(), n: R.doc.numPages, t: Date.now() };
  ls.set('prog', progress);
}
function go(d) {
  const ni = R.idx + d;
  if (ni < 0 || ni >= R.spreads.length) { hint(d > 0 ? 'Fim da edição' : 'Esta é a capa'); return; }
  R.idx = ni; show();
}
function apply() { sheet.style.transform = `translate(${R.tx}px,${R.ty}px) scale(${R.z})`; }
function clampPan() {
  const W = stage.clientWidth, H = stage.clientHeight, sw = R.w * R.z, sh = R.h * R.z;
  R.tx = sw <= W ? (W - sw) / 2 - R.ox : Math.min(-R.ox, Math.max(W - sw - R.ox, R.tx));
  R.ty = sh <= H ? (H - sh) / 2 - R.oy : Math.min(-R.oy, Math.max(H - sh - R.oy, R.ty));
}
function zoomAt(sx, sy, nz) {
  nz = Math.min(5, Math.max(1, nz));
  const px = (sx - R.ox - R.tx) / R.z, py = (sy - R.oy - R.ty) / R.z;
  R.z = nz; R.tx = sx - R.ox - px * nz; R.ty = sy - R.oy - py * nz;
  if (nz === 1) { R.tx = 0; R.ty = 0; }
  clampPan(); apply();
}
let hiT; function sharpen() { clearTimeout(hiT); hiT = setTimeout(() => { if (R.z > 1.05) paint(R.gen, R.z); }, 220); }

/* gestos */
const P = new Map(); let G = null, lastTap = { t: 0, x: 0, y: 0 }, tapT = null;
function pt(e) { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
stage.addEventListener('pointerdown', e => {
  stage.setPointerCapture?.(e.pointerId);
  P.set(e.pointerId, pt(e));
  if (P.size === 2) {
    const [a, b] = [...P.values()];
    G = { pinch: true, d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, z0: R.z, moved: true };
  } else if (P.size === 1) {
    const p = pt(e); G = { pinch: false, x: p.x, y: p.y, t: performance.now(), tx: R.tx, ty: R.ty, moved: false };
  }
});
stage.addEventListener('pointermove', e => {
  if (!P.has(e.pointerId) || !G) return;
  P.set(e.pointerId, pt(e));
  if (G.pinch && P.size >= 2) {
    const [a, b] = [...P.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, G.z0 * d / G.d0);
  } else if (!G.pinch) {
    const p = pt(e), dx = p.x - G.x, dy = p.y - G.y;
    if (Math.hypot(dx, dy) > 10) G.moved = true;
    if (R.z > 1) { R.tx = G.tx + dx; R.ty = G.ty + dy; clampPan(); apply(); }
    else if (G.moved) { sheet.style.transform = `translate(${dx * .5}px,0)`; }
  }
});
function up(e) {
  if (!P.has(e.pointerId)) return;
  const p = pt(e); P.delete(e.pointerId);
  if (!G) return;
  if (G.pinch) { if (P.size === 0) { G = null; if (R.z < 1.05) zoomAt(0, 0, 1); sharpen(); } else { const q = [...P.values()][0]; G = { pinch: false, x: q.x, y: q.y, t: performance.now(), tx: R.tx, ty: R.ty, moved: true }; } return; }
  const dx = p.x - G.x, dy = p.y - G.y, dt = performance.now() - G.t;
  const g = G; G = null;
  if (R.z <= 1) apply();
  if (R.z <= 1 && g.moved && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.2) { go(dx < 0 ? 1 : -1); return; }
  if (g.moved || dt > 400 || e.type === 'pointercancel') return;
  const now = performance.now();
  if (now - lastTap.t < 300 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 40) {
    clearTimeout(tapT); lastTap.t = 0;
    if (R.z > 1) zoomAt(p.x, p.y, 1); else { zoomAt(p.x, p.y, 2.5); sharpen(); }
    return;
  }
  lastTap = { t: now, x: p.x, y: p.y };
  tapT = setTimeout(() => {
    if (R.z > 1) { toggleUI(); return; }
    const W = stage.clientWidth;
    if (p.x < W * .28) go(-1); else if (p.x > W * .72) go(1); else toggleUI();
  }, 260);
}
stage.addEventListener('pointerup', up);
stage.addEventListener('pointercancel', up);
stage.addEventListener('wheel', e => {
  e.preventDefault();
  if (e.ctrlKey || e.metaKey || R.z > 1 && Math.abs(e.deltaY) > 0 && e.ctrlKey) { const p = pt(e); zoomAt(p.x, p.y, R.z * Math.exp(-e.deltaY * .01)); sharpen(); }
  else if (R.z > 1) { R.tx -= e.deltaX; R.ty -= e.deltaY; clampPan(); apply(); }
  else if (Math.abs(e.deltaY) > 30 || Math.abs(e.deltaX) > 30) { if (!stage._wl) { stage._wl = 1; go((e.deltaY || e.deltaX) > 0 ? 1 : -1); setTimeout(() => stage._wl = 0, 350); } }
}, { passive: false });
document.addEventListener('keydown', e => {
  if (!$('#reader').classList.contains('on')) return;
  if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') { e.preventDefault(); go(1); }
  else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); go(-1); }
  else if (e.key === 'Escape') closeReader();
  else if (e.key === '+' || e.key === '=') { zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, R.z * 1.4); sharpen(); }
  else if (e.key === '-') zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, R.z / 1.4);
});
$('#prev').onclick = () => go(-1);
$('#next').onclick = () => go(1);
$('#slider').addEventListener('input', e => { const sp = R.spreads[+e.target.value]; $('#plabel').textContent = `${sp.map(p => p + 1).join('–')} de ${R.doc.numPages}`; });
$('#slider').addEventListener('change', e => { R.idx = +e.target.value; show(); });
$('#mode').onclick = () => { R.mode = R.mode === 'auto' ? '1' : R.mode === '1' ? '2' : 'auto'; ls.set('mode', R.mode); if (R.doc) { layoutSpreads(curPage()); show(); } };
function closeReader() {
  if (!$('#reader').classList.contains('on')) return;
  $('#reader').classList.remove('on'); R.gen++; pending = null;
  if (location.hash === '#leitura') { try { history.back(); } catch {} }
  R.tasks.forEach(t => { try { t.cancel(); } catch {} });
  if (R.doc) { try { R.doc.destroy(); } catch {} R.doc = null; }
  cache.clear(); sheet.innerHTML = '';
  render();
}
$('#close').onclick = closeReader;
$('#dl').onclick = () => { if (R.item && !saved.has(R.item.id)) saveOffline(R.item); };
$('#fab').onclick = closeReader;
window.addEventListener('hashchange', () => { if (location.hash !== '#leitura') closeReader(); });
let rzT; window.addEventListener('resize', () => { clearTimeout(rzT); rzT = setTimeout(() => { if (R.doc && $('#reader').classList.contains('on')) { cache.clear(); layoutSpreads(curPage()); show(); } }, 200); });

async function makeThumb(item) {
  if (thumbs[item.id]) return;
  try {
    const page = await R.doc.getPage(1); const v1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: 360 / v1.width });
    const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
    await page.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp }).promise;
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', .78));
    if (!blob) return;
    await iput('thumbs', item.id, blob);
    thumbs[item.id] = URL.createObjectURL(blob);
  } catch {}
}


/* ---------- início ---------- */
readTokenFromHash();
if (token()) ls.set('everLogged', true);
let pending = null;
(async () => {
  render();
  for (const k of await ikeys('pdfs')) { const b = await iget('pdfs', k); saved.set(k, b ? b.size : 0); }
  for (const k of await ikeys('thumbs')) { const b = await iget('thumbs', k); if (b) thumbs[k] = URL.createObjectURL(b); }
  render();
  const intent = ls.get('intent', null); ls.del('intent');
  if (intent && intent.do === 'open' && token()) { const it = items.find(i => i.id === intent.id); if (it) openItem(it); }
  else if (token() && (!items.length || Date.now() - ls.get('listedAt', 0) > 6 * 3600e3 || (intent && intent.do === 'refresh'))) refresh();
  else if (!token() && !items.length) showLogin(ls.get('everLogged', false) ? false : true);
  if (!items.length && !token() && ls.get('everLogged', false)) needAuth({ do: 'refresh' });
})();
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  const ready = () => { if (navigator.serviceWorker.controller && !swReady) { swReady = true; render(); } };
  ready(); navigator.serviceWorker.addEventListener('controllerchange', ready);
}
window.addEventListener('online', () => setMsg(''));
}
