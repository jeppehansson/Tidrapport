/* ==================================================================
   Tidrapport – app.js
   Ren vanilla JS, inget byggsteg.

   Lagring: lokal cache (localStorage) + Supabase i bakgrunden.
   - Appen läser och skriver alltid lokalt först → snabb och fungerar offline.
   - Varje ändring läggs i en kö (outbox) som skickas till Supabase så fort
     det finns nät och du är inloggad.
   - Vid start hämtas allt från Supabase och ersätter den lokala cachen.
   Utan Supabase-konfiguration fungerar allt precis som förut, bara lokalt.

   Innehåll:
     1. Konfiguration & hjälpfunktioner (datum, format)
     2. Lokal cache, outbox och Supabase-synk
     3. State, härledda beräkningar & mutationer
     4. Vyer (Registrera/veckoregistrering, Rapportera, Översikt, Inställningar)
     5. Banner, toast, navigation, uppstart
================================================================== */

// ---------- 1. Konfiguration ----------
const KLEER_URL = 'https://my.kleer.se';

/* Fyll i dessa två om du vill slippa mata in dem på varje enhet – då är appen
   förkonfigurerad och du behöver bara logga in. Publishable-nyckeln är gjord för
   att ligga i frontend; det är Row Level Security som skyddar datan.
   Lämna tomma för att i stället ange dem under Inställningar. */
const SUPABASE_URL = 'https://cfnpvlpaqlrroquxwekg.supabase.co';   // t.ex. 'https://abcdefgh.supabase.co'
const SUPABASE_KEY = 'sb_publishable_1ywUPhN6yd8Pv2B2oh8wKA_G0tK9ep6';   // t.ex. 'sb_publishable_...'
const LS_DATA = 'tidrapport.data.v1';
const LS_OUTBOX = 'tidrapport.outbox.v1';
const LS_CFG = 'tidrapport.config.v1';
const LS_UI = 'tidrapport.ui.v1';
const DEFAULT_CLIENT = { name: 'Riksbyggen', hourly_rate: 1260 };   // skapas vid första start
const QUICK_HOURS = [4, 6, 7.5, 8, 9, 10];

const MONTHS = ['Januari','Februari','Mars','April','Maj','Juni','Juli','Augusti','September','Oktober','November','December'];
const MONTHS_SHORT = ['jan','feb','mar','apr','maj','jun','jul','aug','sep','okt','nov','dec'];
const DAYS_SHORT = ['sön','mån','tis','ons','tor','fre','lör'];

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Math.random().toString(36).slice(2) + Date.now());
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Datum – allt lagras som 'YYYY-MM-DD' (lokal tid)
const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const todayStr = () => fmtDate(new Date());
const monthKey = (s) => s.slice(0, 7);                        // 'YYYY-MM'
const weekStart = (d) => addDays(d, -((d.getDay() + 6) % 7)); // måndag
function isoWeek(d) {
  const x = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = x.getUTCDay() || 7;
  x.setUTCDate(x.getUTCDate() + 4 - day);
  const yStart = new Date(Date.UTC(x.getUTCFullYear(), 0, 1));
  return { year: x.getUTCFullYear(), week: Math.ceil(((x - yStart) / 86400000 + 1) / 7) };
}
const lastWorkdayOfMonth = (y, m) => { let d = new Date(y, m + 1, 0); while (d.getDay() === 0 || d.getDay() === 6) d = addDays(d, -1); return d; };
const isWeekend = (d) => d.getDay() === 0 || d.getDay() === 6;
const longDate = (s) => { const d = parseDate(s); return `${DAYS_SHORT[d.getDay()]} ${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}`; };

const fmtHours = (h) => (Math.round(h * 100) / 100).toLocaleString('sv-SE', { maximumFractionDigits: 2 }) + ' h';
const fmtSEK = (n) => Math.round(n).toLocaleString('sv-SE') + ' kr';

// ---------- 2. Lagring ----------
/* Datamodell – samma fält som tabellerna i Supabase
   clients:  { id, name, hourly_rate, active }
   projects: { id, client_id, name, hourly_rate (null = kundens), active }
   entries:  { id, date, client_id, project_id (null ok), hours, note, reported_at }
   invoices: { id, client_id, month, paid, paid_at }
*/
const emptyData = () => ({ clients: [], projects: [], entries: [], invoices: [] });

function loadLocal() {
  try { return { ...emptyData(), ...JSON.parse(localStorage.getItem(LS_DATA) || '{}') }; }
  catch { return emptyData(); }
}
function saveLocal() {
  try { localStorage.setItem(LS_DATA, JSON.stringify(state)); }
  catch (e) { toast('Kunde inte spara lokalt: ' + e.message); }
}

const storedCfg = () => { try { return JSON.parse(localStorage.getItem(LS_CFG) || 'null'); } catch { return null; } };
/** Konfiguration från Inställningar, annars den inbyggda i toppen av filen. */
const getCfg = () => storedCfg() || (SUPABASE_URL && SUPABASE_KEY ? { url: SUPABASE_URL, anonKey: SUPABASE_KEY, builtin: true } : null);

/* --- Outbox: ändringar som ännu inte nått Supabase ---
   { t: 'clients'|'projects'|'entries'|'invoices', a: 'up'|'del', row?, id? } */
let outbox = (() => { try { return JSON.parse(localStorage.getItem(LS_OUTBOX) || '[]'); } catch { return []; } })();
const saveOutbox = () => { try { localStorage.setItem(LS_OUTBOX, JSON.stringify(outbox)); } catch {} };

let sb = null;          // Supabase-klient
let session = null;     // inloggad session
let flushing = false;
let lastSyncError = null;
let syncState = 'local';  // 'local' | 'ok' | 'pending' | 'offline' | 'error'

const cloudReady = () => !!(sb && session);

function queue(op) {
  if (!getCfg()) return;              // ingen Supabase konfigurerad – bara lokalt
  outbox.push(op); saveOutbox();
  updateSyncPill();
  flush();
}

/** Byter ett kund-id överallt lokalt – i datan, i kön och i UI-valen. */
function remapClientId(from, to) {
  for (const c of state.clients) if (c.id === from) c.id = to;
  state.clients = state.clients.filter((c, i, arr) => arr.findIndex((x) => x.id === c.id) === i);
  for (const list of [state.projects, state.entries, state.invoices]) for (const x of list) if (x.client_id === from) x.client_id = to;
  for (const op of outbox) {
    if (op.row?.client_id === from) op.row.client_id = to;
    if (op.t === 'clients' && op.row?.id === from) op.row.id = to;
    if (op.t === 'clients' && op.id === from) op.id = to;
  }
  if (ui.clientId === from) ui.clientId = to;
  if (ui.defaultClientId === from) ui.defaultClientId = to;
  saveLocal(); saveOutbox(); saveUi();
}

/** Ser till att kunden (och ev. projektet) som en rad pekar på finns i molnet.
    Finns en kund med samma namn där redan tas dess id över lokalt, annars laddas den lokala upp. */
async function ensureParents(row) {
  const c = clientById(row.client_id);
  if (!c) throw new Error(`Kunden för posten ${row.date ?? row.month ?? row.name ?? row.id} finns inte längre lokalt`);
  const { data: same, error } = await sb.from('clients').select('id').ilike('name', c.name.trim()).limit(1);
  if (error) throw error;
  if (same?.[0]?.id) { if (same[0].id !== c.id) remapClientId(c.id, same[0].id); }
  else { const { error: e2 } = await sb.from('clients').upsert(clientRow(c)); if (e2) throw e2; }
  if (row.project_id) {
    const p = projectById(row.project_id);
    if (p) { const { error: e3 } = await sb.from('projects').upsert(projectRow(p)); if (e3) throw e3; }
  }
}

/** Skickar en kö-post till Supabase. */
async function applyOp(op, retried = false) {
  if (op.a === 'del') {
    const { error } = await sb.from(op.t).delete().eq('id', op.id);
    if (error) throw error;
    return;
  }
  const { error } = await sb.from(op.t).upsert(op.row);
  if (!error) return;

  // Kunden/projektet saknas i molnet (t.ex. standardkunden som bara skapats lokalt
  // i den här webbläsaren). Skapa eller koppla ihop den och försök igen.
  if (!retried && op.row?.client_id && (error.code === '23503' || /foreign key/i.test(error.message || ''))) {
    await ensureParents(op.row);
    return applyOp(op, true);
  }

  // Krock på unik-index: samma dag/kund/projekt finns redan i molnet med ett
  // annat id (kan hända om två enheter skapat samma dag var för sig).
  // Vi uppdaterar molnets rad och tar över dess id lokalt.
  if (op.t === 'entries' && (error.code === '23505' || /duplicate key/i.test(error.message || ''))) {
    const r = op.row;
    let q = sb.from('entries').select('id').eq('date', r.date).eq('client_id', r.client_id);
    q = r.project_id ? q.eq('project_id', r.project_id) : q.is('project_id', null);
    const { data } = await q.limit(1);
    const serverId = data?.[0]?.id;
    if (serverId) {
      const { error: e2 } = await sb.from('entries').update({ hours: r.hours, note: r.note, reported_at: r.reported_at }).eq('id', serverId);
      if (e2) throw e2;
      const local = state.entries.find((e) => e.id === r.id);
      if (local) local.id = serverId;
      state.entries = state.entries.filter((e, i, arr) => arr.findIndex((x) => x.id === e.id) === i);
      saveLocal();
      return;
    }
  }
  throw error;
}

/** Avbryter ett anrop som hänger sig, så att synken aldrig fastnar för gott. */
const withTimeout = (promise, ms = 15000, what = 'Anropet') =>
  Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} tog för lång tid (${ms / 1000}s)`)), ms))]);

/** Tömmer kön mot Supabase. Körs efter varje ändring, vid start och när nätet kommer tillbaka. */
async function flush(silent = true) {
  if (!cloudReady()) return;
  if (flushing) { if (!silent) toast('En synk pågår redan'); return; }
  if (!navigator.onLine) { setSync('offline'); return; }
  if (outbox.length === 0) { lastSyncError = null; setSync('ok'); return; }
  flushing = true;
  try {
    while (outbox.length) {
      await withTimeout(applyOp(outbox[0]), 15000, 'Synken');
      outbox.shift(); saveOutbox(); updateSyncPill();
    }
    lastSyncError = null;
    setSync('ok');
    if (!silent) toast('Synkat med Supabase');
  } catch (e) {
    console.error(e);
    lastSyncError = e.message || String(e);
    setSync('pending');
    if (!silent) toast('Kunde inte synka: ' + lastSyncError);
  } finally { flushing = false; }
}

/** Hämtar allt från Supabase och ersätter den lokala cachen. */
async function pull() {
  const [c, p, e, i] = await withTimeout(Promise.all([
    sb.from('clients').select('*').order('name'),
    sb.from('projects').select('*').order('name'),
    sb.from('entries').select('*').order('date'),
    sb.from('invoices').select('*'),
  ]), 20000, 'Hämtningen');
  for (const r of [c, p, e, i]) if (r.error) throw r.error;
  state = {
    clients: c.data.map((x) => ({ ...x, hourly_rate: Number(x.hourly_rate) })),
    projects: p.data.map((x) => ({ ...x, hourly_rate: x.hourly_rate == null ? null : Number(x.hourly_rate) })),
    entries: e.data.map((x) => ({ ...x, hours: Number(x.hours) })),
    invoices: i.data,
  };
  saveLocal();
}

/** Lägger hela den lokala datan i kön – används första gången du loggar in. */
function uploadAll() {
  for (const c of state.clients) queue({ t: 'clients', a: 'up', row: clientRow(c) });
  for (const p of state.projects) queue({ t: 'projects', a: 'up', row: projectRow(p) });
  for (const e of state.entries) queue({ t: 'entries', a: 'up', row: entryRow(e) });
  for (const i of state.invoices) queue({ t: 'invoices', a: 'up', row: invoiceRow(i) });
}

// Rad-former som matchar tabellerna (user_id sätts av databasen)
const clientRow = (c) => ({ id: c.id, name: c.name, hourly_rate: c.hourly_rate, active: c.active !== false });
const projectRow = (p) => ({ id: p.id, client_id: p.client_id, name: p.name, hourly_rate: p.hourly_rate ?? null, active: p.active !== false });
const entryRow = (e) => ({ id: e.id, date: e.date, client_id: e.client_id, project_id: e.project_id ?? null, hours: e.hours, note: e.note ?? '', reported_at: e.reported_at ?? null });
const invoiceRow = (i) => ({ id: i.id, client_id: i.client_id, month: i.month, paid: !!i.paid, paid_at: i.paid_at ?? null });

function setSync(s) { syncState = s; updateSyncPill(); }
function updateSyncPill() {
  const el = $('#syncStatus'); if (!el) return;
  const n = outbox.length;
  const label = !getCfg() ? 'Lokalt'
    : !session ? 'Ej inloggad'
    : syncState === 'offline' ? 'Offline' + (n ? ` (${n})` : '')
    : syncState === 'pending' || n ? `Väntar${n ? ` (${n})` : ''}`
    : 'Synkad';
  el.textContent = label;
  el.classList.toggle('online', label === 'Synkad');
  el.classList.toggle('warn', label.startsWith('Väntar') || label.startsWith('Offline'));
}

window.addEventListener('online', () => { setSync('pending'); flush(); });
window.addEventListener('offline', () => setSync('offline'));

// ---------- 3. State ----------
let state = emptyData();
let ui = Object.assign(
  { tab: 'today', date: todayStr(), clientId: null, projectId: null, defaultClientId: null, year: new Date().getFullYear() },
  JSON.parse(localStorage.getItem(LS_UI) || '{}')
);
ui.date = todayStr(); // börja alltid på idag

const saveUi = () => localStorage.setItem(LS_UI, JSON.stringify({ tab: ui.tab, clientId: ui.clientId, projectId: ui.projectId, defaultClientId: ui.defaultClientId, year: ui.year }));

const activeClients = () => state.clients.filter((c) => c.active !== false);
const clientById = (id) => state.clients.find((c) => c.id === id);
const projectById = (id) => state.projects.find((p) => p.id === id);
const projectsFor = (clientId, includeInactive = false) => state.projects.filter((p) => p.client_id === clientId && (includeInactive || p.active !== false));
const rateFor = (e) => { const p = e.project_id ? projectById(e.project_id) : null; return Number((p && p.hourly_rate != null && p.hourly_rate !== '') ? p.hourly_rate : clientById(e.client_id)?.hourly_rate || 0); };
const currentClient = () => clientById(ui.clientId) || clientById(ui.defaultClientId) || activeClients()[0] || null;
const labelFor = (e) => { const c = clientById(e.client_id)?.name ?? '?'; const p = e.project_id ? projectById(e.project_id)?.name : null; return p ? `${c} · ${p}` : c; };

const entriesFor = (pred) => state.entries.filter(pred);
const sumHours = (list) => list.reduce((s, e) => s + Number(e.hours || 0), 0);
const sumAmount = (list) => list.reduce((s, e) => s + Number(e.hours || 0) * rateFor(e), 0);
const unreported = (upTo = todayStr()) => entriesFor((e) => !e.reported_at && e.date <= upTo && Number(e.hours) > 0);

function reminder() {
  const t = new Date();
  const isFriday = t.getDay() === 5;
  const isMonthEnd = fmtDate(t) === fmtDate(lastWorkdayOfMonth(t.getFullYear(), t.getMonth()));
  const list = unreported();
  return { isFriday, isMonthEnd, due: (isFriday || isMonthEnd) && list.length > 0, hours: sumHours(list), count: list.length };
}

// ---------- Mutationer (lokalt först, sedan kö mot Supabase) ----------
function saveEntry({ date, client_id, project_id, hours, note }) {
  hours = Number(hours); project_id = project_id || null;
  let e = state.entries.find((x) => x.date === date && x.client_id === client_id && (x.project_id || null) === project_id);
  if (hours <= 0) {
    if (e) { state.entries = state.entries.filter((x) => x.id !== e.id); saveLocal(); queue({ t: 'entries', a: 'del', id: e.id }); toast('Post borttagen'); }
    return;
  }
  if (e) { e.hours = hours; e.note = note; }
  else { e = { id: uid(), date, client_id, project_id, hours, note, reported_at: null }; state.entries.push(e); }
  saveLocal(); queue({ t: 'entries', a: 'up', row: entryRow(e) });
  toast(`Sparat ${fmtHours(hours)} – ${longDate(date)}`);
}
function deleteEntry(id) {
  const e = state.entries.find((x) => x.id === id); if (!e) return;
  state.entries = state.entries.filter((x) => x.id !== id);
  saveLocal(); queue({ t: 'entries', a: 'del', id });
  toast(`Tog bort ${fmtHours(e.hours)} – ${longDate(e.date)}`);
}
function upsertClient(c) {
  const i = state.clients.findIndex((x) => x.id === c.id);
  if (i >= 0) state.clients[i] = c; else state.clients.push(c);
  saveLocal(); queue({ t: 'clients', a: 'up', row: clientRow(c) });
}
function deleteClient(id) {
  state.clients = state.clients.filter((c) => c.id !== id);
  state.projects = state.projects.filter((p) => p.client_id !== id);
  state.entries = state.entries.filter((e) => e.client_id !== id);
  state.invoices = state.invoices.filter((i) => i.client_id !== id);
  saveLocal(); queue({ t: 'clients', a: 'del', id });   // databasen kaskadraderar barnen
}
function upsertProject(p) {
  const i = state.projects.findIndex((x) => x.id === p.id);
  if (i >= 0) state.projects[i] = p; else state.projects.push(p);
  saveLocal(); queue({ t: 'projects', a: 'up', row: projectRow(p) });
}
function deleteProject(id) {
  state.projects = state.projects.filter((p) => p.id !== id);
  state.entries = state.entries.filter((e) => e.project_id !== id);
  saveLocal(); queue({ t: 'projects', a: 'del', id });
}
function setInvoicePaid(client_id, month, paid) {
  let inv = state.invoices.find((i) => i.client_id === client_id && i.month === month);
  if (!inv) { inv = { id: uid(), client_id, month, paid: false, paid_at: null }; state.invoices.push(inv); }
  inv.paid = paid; inv.paid_at = paid ? new Date().toISOString() : null;
  saveLocal(); queue({ t: 'invoices', a: 'up', row: invoiceRow(inv) });
}
function markReported(ids) {
  const ts = new Date().toISOString();
  for (const e of state.entries) if (ids.includes(e.id)) { e.reported_at = ts; queue({ t: 'entries', a: 'up', row: entryRow(e) }); }
  saveLocal();
  toast(`${plural(ids.length, 'dag markerad', 'dagar markerade')} som rapporterade`);
}
function unmarkReported(ids) {
  for (const e of state.entries) if (ids.includes(e.id)) { e.reported_at = null; queue({ t: 'entries', a: 'up', row: entryRow(e) }); }
  saveLocal();
}

/** Import av JSON-fil. Kunder och projekt matchas på namn så att inget dubbleras. */
function importData(data) {
  const clientMap = new Map(), projectMap = new Map();
  let added = 0, updated = 0;

  for (const c of data.clients ?? []) {
    const existing = state.clients.find((x) => x.name.trim().toLowerCase() === String(c.name).trim().toLowerCase());
    if (existing) clientMap.set(c.id, existing.id);
    else { const n = { ...c, id: uid(), active: c.active !== false }; state.clients.push(n); clientMap.set(c.id, n.id); queue({ t: 'clients', a: 'up', row: clientRow(n) }); }
  }
  for (const p of data.projects ?? []) {
    const cid = clientMap.get(p.client_id) ?? p.client_id;
    const existing = state.projects.find((x) => x.client_id === cid && x.name.trim().toLowerCase() === String(p.name).trim().toLowerCase());
    if (existing) projectMap.set(p.id, existing.id);
    else { const n = { ...p, id: uid(), client_id: cid, active: p.active !== false }; state.projects.push(n); projectMap.set(p.id, n.id); queue({ t: 'projects', a: 'up', row: projectRow(n) }); }
  }
  for (const e of data.entries ?? []) {
    const client_id = clientMap.get(e.client_id) ?? e.client_id;
    const project_id = e.project_id ? (projectMap.get(e.project_id) ?? e.project_id) : null;
    if (!clientById(client_id)) continue;
    const existing = state.entries.find((x) => x.date === e.date && x.client_id === client_id && (x.project_id || null) === project_id);
    if (existing) { Object.assign(existing, { hours: Number(e.hours), note: e.note ?? existing.note, reported_at: e.reported_at ?? existing.reported_at }); updated++; queue({ t: 'entries', a: 'up', row: entryRow(existing) }); }
    else { const n = { id: uid(), date: e.date, client_id, project_id, hours: Number(e.hours), note: e.note ?? '', reported_at: e.reported_at ?? null }; state.entries.push(n); added++; queue({ t: 'entries', a: 'up', row: entryRow(n) }); }
  }
  for (const i of data.invoices ?? []) {
    const cid = clientMap.get(i.client_id) ?? i.client_id;
    if (!clientById(cid)) continue;
    const existing = state.invoices.find((x) => x.client_id === cid && x.month === i.month);
    if (existing) { Object.assign(existing, { paid: i.paid, paid_at: i.paid_at }); queue({ t: 'invoices', a: 'up', row: invoiceRow(existing) }); }
    else { const n = { ...i, id: uid(), client_id: cid }; state.invoices.push(n); queue({ t: 'invoices', a: 'up', row: invoiceRow(n) }); }
  }
  saveLocal();
  return { added, updated };
}

// ---------- 4. Vyer ----------
function render() {
  $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === ui.tab));
  renderBanner();
  const v = $('#view');
  v.classList.remove('wide');
  ({ today: renderToday, report: renderReport, months: renderMonths, settings: renderSettings })[ui.tab](v);
  updateSyncPill();
}

const clientSelectHtml = (id, selected) => `<select id="${id}">${activeClients().map((c) => `<option value="${c.id}" ${c.id === selected ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`;
const projectSelectHtml = (id, clientId, selected) => {
  const ps = projectsFor(clientId); if (ps.length === 0) return '';
  return `<select id="${id}"><option value="">Inget projekt</option>${ps.map((p) => `<option value="${p.id}" ${p.id === selected ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>`;
};

/* --- Registrera: veckoregistrering ---
   Månadskalender med status per dag, veckosummering, veckogrid (en rad per
   kund/projekt) och en dialog för att registrera tid. Bygger helt på den
   befintliga datamodellen – inga nya fält eller tabeller. */
const SCHEDULE_HOURS = 8;   // normal arbetsdag, används för "Enligt schema" och debiteringsgrad
const DAYS_GRID = ['Må', 'Ti', 'On', 'To', 'Fr', 'Lö', 'Sö'];

/** Påskdagen (gregoriansk, anonym algoritm). */
function easterSunday(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(y, month - 1, day);
}
const holidayCache = new Map();
/** Svenska helgdagar + de dagar som i praktiken är lediga (midsommar-, jul- och nyårsafton). */
function holidays(y) {
  if (holidayCache.has(y)) return holidayCache.get(y);
  const es = easterSunday(y);
  let midsummer = new Date(y, 5, 19); while (midsummer.getDay() !== 5) midsummer = addDays(midsummer, 1);
  const map = new Map([
    [`${y}-01-01`, 'Nyårsdagen'], [`${y}-01-06`, 'Trettondedag jul'],
    [fmtDate(addDays(es, -2)), 'Långfredagen'], [fmtDate(addDays(es, 1)), 'Annandag påsk'],
    [`${y}-05-01`, 'Första maj'], [fmtDate(addDays(es, 39)), 'Kristi himmelsfärd'],
    [`${y}-06-06`, 'Nationaldagen'], [fmtDate(midsummer), 'Midsommarafton'],
    [`${y}-12-24`, 'Julafton'], [`${y}-12-25`, 'Juldagen'], [`${y}-12-26`, 'Annandag jul'], [`${y}-12-31`, 'Nyårsafton'],
  ]);
  holidayCache.set(y, map);
  return map;
}
const holidayName = (ds) => holidays(Number(ds.slice(0, 4))).get(ds) || null;
const isWorkday = (ds) => !isWeekend(parseDate(ds)) && !holidayName(ds);
const scheduleFor = (ds) => (isWorkday(ds) ? SCHEDULE_HOURS : 0);
const firstEntryDate = () => state.entries.reduce((min, e) => (!min || e.date < min ? e.date : min), null);

/** Status för en dag: reported (allt rapporterat i Kleer), logged (timmar men ej rapporterat),
    missing (passerad arbetsdag utan timmar), off (helg/helgdag) eller open (idag/framtid). */
function dayStatus(ds) {
  const es = state.entries.filter((e) => e.date === ds && Number(e.hours) > 0);
  if (es.length) return es.every((e) => e.reported_at) ? 'reported' : 'logged';
  if (!isWorkday(ds)) return 'off';
  const first = firstEntryDate();
  return ds < todayStr() && first && ds >= first ? 'missing' : 'open';
}
const STATUS_TEXT = { reported: 'Rapporterad i Kleer', logged: 'Registrerad, ej rapporterad', missing: 'Saknar tid', off: 'Ledig dag', open: '' };

const parseHours = (s) => { const n = Number(String(s ?? '').trim().replace(',', '.')); return Number.isFinite(n) ? n : NaN; };
const fmtNum = (h) => (Math.round(h * 100) / 100).toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const rowKey = (cid, pid) => `${cid}|${pid || ''}`;
const splitKey = (k) => { const [cid, pid] = k.split('|'); return { client_id: cid, project_id: pid || null }; };
const findEntry = (date, cid, pid) => state.entries.find((e) => e.date === date && e.client_id === cid && (e.project_id || null) === (pid || null));
const rateForRow = (cid, pid) => rateFor({ client_id: cid, project_id: pid });

// Tillfälliga (tomma) rader per vecka – lever bara i minnet tills timmar registreras
const extraRows = new Map();   // veckans måndag → Set av rowKey

function weekRows(days) {
  const keys = new Set();
  for (const e of state.entries) if (days.includes(e.date)) keys.add(rowKey(e.client_id, e.project_id));
  for (const k of extraRows.get(days[0]) ?? []) keys.add(k);
  if (keys.size === 0) { const c = currentClient(); if (c) keys.add(rowKey(c.id, ui.projectId && projectById(ui.projectId)?.client_id === c.id ? ui.projectId : null)); }
  return [...keys].map(splitKey).filter((r) => clientById(r.client_id))
    .sort((a, b) => clientById(a.client_id).name.localeCompare(clientById(b.client_id).name, 'sv')
      || (a.project_id ? projectById(a.project_id)?.name ?? '' : '').localeCompare(b.project_id ? projectById(b.project_id)?.name ?? '' : '', 'sv'));
}

/** Sparar timmar från grid eller dialog. Tom/0 tar bort posten. Behåller noteringen om ingen ny anges. */
function commitHours(date, cid, pid, hours, note) {
  const existing = findEntry(date, cid, pid);
  if (hours <= 0 && existing?.reported_at && !confirm(`Posten ${longDate(date)} är redan rapporterad i Kleer. Ta bort den här ändå?`)) return false;
  saveEntry({ date, client_id: cid, project_id: pid, hours, note: note ?? existing?.note ?? '' });
  return true;
}

function renderToday(v) {
  const client = currentClient();
  if (!client) { v.innerHTML = `<div class="card"><p class="eyebrow">Kom igång</p><h2>Ingen kund ännu</h2><p class="muted">Lägg till en kund under Inställningar för att börja logga timmar.</p><button class="btn primary" data-go="settings">Gå till Inställningar</button></div>`; return; }
  v.classList.add('wide');

  const sel = parseDate(ui.date);
  const ws = weekStart(sel);
  const days = [...Array(7)].map((_, i) => fmtDate(addDays(ws, i)));
  const wk = isoWeek(sel);
  const today = todayStr();
  const rows = weekRows(days);
  const weekEntries = entriesFor((e) => days.includes(e.date));

  // Kalender
  if (!ui.calMonth) ui.calMonth = monthKey(ui.date);
  const [cy, cm] = ui.calMonth.split('-').map(Number);
  const first = new Date(cy, cm - 1, 1);
  let cur = weekStart(first);
  const calWeeks = [];
  while (cur.getMonth() === cm - 1 || cur < first) { calWeeks.push(cur); cur = addDays(cur, 7); }

  // Summering
  const total = sumHours(weekEntries);
  const billable = sumHours(weekEntries.filter((e) => rateFor(e) > 0));
  const reportedH = sumHours(weekEntries.filter((e) => e.reported_at));
  const schedule = days.reduce((s, ds) => s + scheduleFor(ds), 0);
  const unrepIds = weekEntries.filter((e) => !e.reported_at && Number(e.hours) > 0).map((e) => e.id);
  const pct = (n) => (schedule ? Math.round((n / schedule) * 100) + ' %' : '–');

  // Grupper per kund
  const groups = [];
  for (const r of rows) {
    let g = groups.find((x) => x.client_id === r.client_id);
    if (!g) { g = { client_id: r.client_id, rows: [] }; groups.push(g); }
    g.rows.push(r);
  }
  const dayCls = (ds) => `d-${dayStatus(ds)}${ds === today ? ' d-today' : ''}${ds === ui.date ? ' d-sel' : ''}`;

  v.innerHTML = `
  <div class="page-head">
    <div><p class="eyebrow">Registrera</p><h2>Veckoregistrering</h2></div>
    <button class="btn primary" id="newEntry">+ Registrera tid</button>
  </div>

  <div class="split">
    <div class="card cal">
      <div class="cal-head">
        <button class="btn sm ghost round" id="calPrev" aria-label="Föregående månad">‹</button>
        <strong>${MONTHS[cm - 1]} ${cy}</strong>
        <button class="btn sm ghost round" id="calNext" aria-label="Nästa månad">›</button>
      </div>
      <div class="cal-grid cal-dow"><span>v.</span>${DAYS_GRID.map((d) => `<span>${d}</span>`).join('')}</div>
      ${calWeeks.map((w) => {
        const wds = [...Array(7)].map((_, i) => fmtDate(addDays(w, i)));
        return `<div class="cal-grid cal-week ${wds.includes(ui.date) ? 'selected' : ''}">
          <button class="cal-wn" data-pick="${wds[0]}" title="Välj vecka ${isoWeek(w).week}">${isoWeek(w).week}</button>
          ${wds.map((ds) => { const d = parseDate(ds); const st = dayStatus(ds); const hn = holidayName(ds);
            return `<button class="cal-day s-${st} ${d.getMonth() !== cm - 1 ? 'out' : ''} ${ds === today ? 'today' : ''}" data-pick="${ds}" title="${esc([longDate(ds), hn, STATUS_TEXT[st]].filter(Boolean).join(' · '))}">${d.getDate()}</button>`; }).join('')}
        </div>`; }).join('')}
      <div class="legend"><span class="s-reported">Rapporterad</span><span class="s-logged">Ej rapporterad</span><span class="s-missing">Saknar tid</span></div>
    </div>

    <div class="card summary">
      <div class="row between"><p class="eyebrow" style="margin:0">Sammanfattning vecka ${wk.week}</p><span class="small muted">${longDate(days[0])} – ${longDate(days[6])}</span></div>
      <dl class="sum-list">
        <div><dt>Totalt registrerad tid</dt><dd>${fmtHours(total)}</dd></div>
        <div class="sub"><dt>varav rapporterad i Kleer</dt><dd>${fmtHours(reportedH)}</dd></div>
        <div class="sub"><dt>varav ej rapporterad</dt><dd>${fmtHours(total - reportedH)}</dd></div>
        <div><dt>Enligt schema</dt><dd>${fmtHours(schedule)}</dd></div>
        <div><dt>Debiterbar tid</dt><dd>${fmtHours(billable)}</dd></div>
        <div><dt>Debiteringsgrad</dt><dd>${pct(billable)}</dd></div>
        <div class="big"><dt>Att fakturera</dt><dd>${fmtSEK(sumAmount(weekEntries))}</dd></div>
      </dl>
      ${unrepIds.length ? `<button class="btn ok block" id="markWeek">Markera veckan som rapporterad i Kleer</button>`
        : total ? `<div class="badge ok" style="justify-self:start">Veckan är rapporterad</div>` : ''}
    </div>
  </div>

  <div class="card weekgrid">
    <div class="wk-toolbar">
      <div class="row">
        <button class="btn sm ghost round" id="wkPrev" aria-label="Föregående vecka">‹</button>
        <strong>Vecka ${wk.week}</strong>
        <button class="btn sm ghost round" id="wkNext" aria-label="Nästa vecka">›</button>
        ${days.includes(today) ? '' : '<button class="btn sm" id="wkToday">Idag</button>'}
      </div>
      <div class="row">
        <button class="btn sm" id="addRow">+ Ny rad</button>
        <button class="btn sm ghost" id="copyRows" title="Lägg till förra veckans kunder och projekt som tomma rader">⧉ Rader från förra veckan</button>
      </div>
    </div>

    <div class="wk-row wk-head">
      <div class="wk-label"></div>
      ${days.map((ds, i) => { const d = parseDate(ds); const st = dayStatus(ds);
        return `<button class="wk-day ${dayCls(ds)}" data-pick="${ds}" title="${esc([holidayName(ds), STATUS_TEXT[st]].filter(Boolean).join(' · '))}">
          <span class="wk-check">${st === 'reported' ? '✓' : st === 'missing' ? '!' : ''}</span>
          <span>${DAYS_GRID[i]}</span><span class="small">${d.getDate()}/${d.getMonth() + 1}</span></button>`; }).join('')}
      <div class="wk-total">Summa</div>
    </div>

    ${groups.map((g) => `
      <div class="wk-group">${esc(clientById(g.client_id).name)}</div>
      ${g.rows.map((r) => {
        const k = rowKey(r.client_id, r.project_id);
        const rowEntries = weekEntries.filter((e) => e.client_id === r.client_id && (e.project_id || null) === r.project_id);
        const rate = rateForRow(r.client_id, r.project_id);
        return `<div class="wk-row">
          <div class="wk-label"><div class="title">${esc(r.project_id ? projectById(r.project_id)?.name ?? 'Okänt projekt' : 'Utan projekt')}</div>
            <div class="sub">${rate > 0 ? fmtSEK(rate) + '/h' : 'Ej debiterbar'}</div></div>
          ${days.map((ds) => { const e = findEntry(ds, r.client_id, r.project_id);
            return `<div class="wk-cell ${dayCls(ds)} ${e?.reported_at ? 'locked' : ''}">
              <input data-cell="${k}|${ds}" value="${e ? String(e.hours).replace('.', ',') : ''}" inputmode="decimal" aria-label="${esc(longDate(ds))}" autocomplete="off" />
              <button class="wk-edit ${e?.note ? 'has-note' : ''}" data-open="${k}|${ds}" title="${esc(e?.note || 'Registrera med kommentar')}" aria-label="Öppna">✎</button>
            </div>`; }).join('')}
          <div class="wk-total">${fmtNum(sumHours(rowEntries))}</div>
        </div>`; }).join('')}`).join('')}

    <div class="wk-row wk-foot strong">
      <div class="wk-label">Registrerad tid</div>
      ${days.map((ds) => `<div class="wk-sum ${dayCls(ds)}">${fmtNum(sumHours(weekEntries.filter((e) => e.date === ds)))}</div>`).join('')}
      <div class="wk-total">${fmtNum(total)}</div>
    </div>
    <div class="wk-row wk-foot">
      <div class="wk-label">Debiterbar tid</div>
      ${days.map((ds) => `<div class="wk-sum">${fmtNum(sumHours(weekEntries.filter((e) => e.date === ds && rateFor(e) > 0)))}</div>`).join('')}
      <div class="wk-total">${fmtNum(billable)}</div>
    </div>
    <div class="wk-row wk-foot">
      <div class="wk-label">Enligt schema</div>
      ${days.map((ds) => `<div class="wk-sum">${fmtNum(scheduleFor(ds))}</div>`).join('')}
      <div class="wk-total">${fmtNum(schedule)}</div>
    </div>
  </div>`;

  const go = (ds) => { ui.date = ds; ui.calMonth = monthKey(ds); render(); };
  $$('[data-pick]').forEach((b) => (b.onclick = () => { ui.date = b.dataset.pick; render(); }));
  $('#calPrev').onclick = () => { ui.calMonth = monthKey(fmtDate(new Date(cy, cm - 2, 1))); render(); };
  $('#calNext').onclick = () => { ui.calMonth = monthKey(fmtDate(new Date(cy, cm, 1))); render(); };
  $('#wkPrev').onclick = () => go(fmtDate(addDays(sel, -7)));
  $('#wkNext').onclick = () => go(fmtDate(addDays(sel, 7)));
  $('#wkToday') && ($('#wkToday').onclick = () => go(today));
  $('#newEntry').onclick = () => openEntryModal({ date: ui.date, client_id: client.id, project_id: ui.projectId && projectById(ui.projectId)?.client_id === client.id ? ui.projectId : null });
  $('#markWeek') && ($('#markWeek').onclick = () => { markReported(unrepIds); render(); });
  $('#addRow').onclick = () => openRowModal(days[0]);
  $('#copyRows').onclick = () => {
    const prev = days.map((ds) => fmtDate(addDays(parseDate(ds), -7)));
    const keys = [...new Set(state.entries.filter((e) => prev.includes(e.date)).map((e) => rowKey(e.client_id, e.project_id)))];
    if (!keys.length) return toast('Inga rader förra veckan');
    const set = extraRows.get(days[0]) ?? new Set(); keys.forEach((k) => set.add(k)); extraRows.set(days[0], set);
    render(); toast(plural(keys.length, 'rad kopierad', 'rader kopierade'));
  };
  $$('[data-cell]').forEach((inp) => {
    inp.onfocus = () => inp.select();
    inp.onkeydown = (ev) => { if (ev.key === 'Enter') inp.blur(); if (ev.key === 'Escape') { inp.value = inp.defaultValue; inp.blur(); } };
    inp.onchange = () => {
      const [cid, pid, ds] = inp.dataset.cell.split('|');
      const raw = inp.value.trim(); const h = raw === '' ? 0 : parseHours(raw);
      if (!Number.isFinite(h) || h < 0 || h > 24) { toast('Ange timmar mellan 0 och 24'); inp.value = inp.defaultValue; return; }
      if (!commitHours(ds, cid, pid || null, Math.round(h * 4) / 4)) { inp.value = inp.defaultValue; return; }
      ui.clientId = cid; ui.projectId = pid || null; saveUi();
      const y = window.scrollY; render(); window.scrollTo(0, y);
    };
  });
  $$('[data-open]').forEach((b) => (b.onclick = () => { const [cid, pid, ds] = b.dataset.open.split('|'); openEntryModal({ date: ds, client_id: cid, project_id: pid || null }); }));
}

/* --- Dialoger --- */
function openModal(html, onMount) {
  closeModal();
  const wrap = document.createElement('div');
  wrap.className = 'modal-wrap'; wrap.id = 'modal';
  wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(wrap);
  document.body.classList.add('modal-open');
  wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) closeModal(); });
  $$('[data-close]', wrap).forEach((b) => (b.onclick = closeModal));
  onMount?.(wrap);
}
function closeModal() { $('#modal')?.remove(); document.body.classList.remove('modal-open'); }
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#modal')) closeModal(); });

const modalHead = (title) => `<div class="modal-head"><h3>${title}</h3><button class="icon-btn" data-close aria-label="Stäng">✕</button></div>`;

function openEntryModal({ date, client_id, project_id }) {
  let st = { date, client_id, project_id: project_id || null };
  const body = () => {
    const e = findEntry(st.date, st.client_id, st.project_id);
    const ps = projectsFor(st.client_id);
    if (st.project_id && !ps.some((p) => p.id === st.project_id) && projectById(st.project_id)) ps.push(projectById(st.project_id));
    const hours = e ? Number(e.hours) : 8;
    return `${modalHead(e ? 'Ändra tid' : 'Registrera tid')}
    <div class="modal-body">
      <div class="modal-meta">
        <label class="field">Datum<input type="date" id="mDate" value="${st.date}" /></label>
        <label class="field">Kund<select id="mClient">${state.clients.filter((c) => c.active !== false || c.id === st.client_id).map((c) => `<option value="${c.id}" ${c.id === st.client_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
        <label class="field">Projekt<select id="mProject"><option value="">Utan projekt</option>${ps.map((p) => `<option value="${p.id}" ${p.id === st.project_id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      </div>
      <div class="form-grid">
        <span class="lbl">Klockslag</span>
        <div class="row wrap clock">
          <input type="time" id="mFrom" aria-label="Från" /> <span>–</span> <input type="time" id="mTo" aria-label="Till" />
          <span class="small muted">rast</span><input type="number" id="mBreak" min="0" step="5" inputmode="numeric" placeholder="0" aria-label="Rast i minuter" /><span class="small muted">min</span>
        </div>
        <span></span><div class="small muted" style="margin-top:-.4rem">Valfritt – räknar ut timmarna åt dig (klockslagen sparas inte)</div>
        <span class="lbl">Arbetade timmar</span>
        <div class="row"><button class="btn sm ghost" id="mMinus" aria-label="Minska">−</button><input id="mHours" class="hours-input" inputmode="decimal" value="${String(hours).replace('.', ',')}" /><span class="muted">h</span><button class="btn sm ghost" id="mPlus" aria-label="Öka">+</button></div>
        <span></span><div class="chips">${QUICK_HOURS.map((h) => `<button class="chip ${h === hours ? 'active' : ''}" data-h="${h}">${String(h).replace('.', ',')} h</button>`).join('')}</div>
        <span class="lbl">Debiterbart</span>
        <div class="small" id="mAmount"></div>
        <span class="lbl">Kommentar</span>
        <textarea id="mNote" rows="3" placeholder="t.ex. workshop, resa">${esc(e?.note ?? '')}</textarea>
      </div>
      ${e?.reported_at ? `<div class="banner info small" style="margin:0">Rapporterad i Kleer ${new Date(e.reported_at).toLocaleDateString('sv-SE')}. Ändringar här påverkar inte Kleer.</div>` : ''}
      ${holidayName(st.date) ? `<div class="small muted">${esc(holidayName(st.date))}</div>` : ''}
    </div>
    <div class="modal-foot">
      ${e ? '<button class="btn danger" id="mDelete">Ta bort</button>' : ''}
      <span class="grow"></span>
      <button class="btn ghost" data-close>Avbryt</button>
      <button class="btn primary" id="mSave">Spara & stäng</button>
    </div>`;
  };
  const mount = (wrap) => {
    const m = $('.modal', wrap);
    const rerender = () => { m.innerHTML = body(); $$('[data-close]', m).forEach((b) => (b.onclick = closeModal)); bind(); };
    const bind = () => {
      const hi = $('#mHours');
      const amount = () => { const h = parseHours(hi.value); const r = rateForRow(st.client_id, st.project_id); $('#mAmount').textContent = Number.isFinite(h) ? (r > 0 ? `${fmtSEK(h * r)} (${fmtSEK(r)}/h)` : 'Ej debiterbar (timpris 0)') : ''; };
      const setH = (h) => { hi.value = String(Math.max(0, Math.min(24, Math.round(h * 4) / 4))).replace('.', ','); $$('.chip', m).forEach((c) => c.classList.toggle('active', Number(c.dataset.h) === parseHours(hi.value))); amount(); };
      amount();
      hi.oninput = amount;
      $('#mMinus').onclick = () => setH((parseHours(hi.value) || 0) - 0.5);
      $('#mPlus').onclick = () => setH((parseHours(hi.value) || 0) + 0.5);
      $$('.chip', m).forEach((c) => (c.onclick = () => setH(Number(c.dataset.h))));
      const clock = () => {
        const f = $('#mFrom').value, t = $('#mTo').value; if (!f || !t) return;
        const mins = (s) => { const [h, mi] = s.split(':').map(Number); return h * 60 + mi; };
        let diff = mins(t) - mins(f); if (diff < 0) diff += 24 * 60;
        setH((diff - (Number($('#mBreak').value) || 0)) / 60);
      };
      ['#mFrom', '#mTo', '#mBreak'].forEach((s) => ($(s).oninput = clock));
      $('#mDate').onchange = (ev) => { if (ev.target.value) { st.date = ev.target.value; rerender(); } };
      $('#mClient').onchange = (ev) => { st.client_id = ev.target.value; st.project_id = null; rerender(); };
      $('#mProject').onchange = (ev) => { st.project_id = ev.target.value || null; rerender(); };
      $('#mSave').onclick = () => {
        const h = parseHours(hi.value);
        if (!Number.isFinite(h) || h < 0 || h > 24) return toast('Ange timmar mellan 0 och 24');
        if (!commitHours(st.date, st.client_id, st.project_id, Math.round(h * 4) / 4, $('#mNote').value.trim())) return;
        ui.clientId = st.client_id; ui.projectId = st.project_id; ui.date = st.date; ui.calMonth = monthKey(st.date); saveUi();
        closeModal(); render();
      };
      $('#mDelete') && ($('#mDelete').onclick = () => {
        const e = findEntry(st.date, st.client_id, st.project_id);
        if (!confirm(`Ta bort ${fmtHours(e.hours)} – ${longDate(e.date)}?${e.reported_at ? '\n\nPosten är redan rapporterad i Kleer – ta bort den där också.' : ''}`)) return;
        deleteEntry(e.id); closeModal(); render();
      });
      setTimeout(() => hi.focus(), 30);
    };
    bind();
  };
  openModal(body(), mount);
}

function openRowModal(weekMonday) {
  const c0 = currentClient();
  const html = (cid) => `${modalHead('Ny rad')}
    <div class="modal-body stack">
      <label class="field">Kund<select id="rClient">${activeClients().map((c) => `<option value="${c.id}" ${c.id === cid ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
      <label class="field">Projekt<select id="rProject"><option value="">Utan projekt</option>${projectsFor(cid).map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label>
      <p class="small muted" style="margin:0">Raden visas tom i veckan tills du fyller i timmar. Nya kunder och projekt lägger du till under Inställningar.</p>
    </div>
    <div class="modal-foot"><span class="grow"></span><button class="btn ghost" data-close>Avbryt</button><button class="btn primary" id="rAdd">Lägg till</button></div>`;
  const bind = (wrap) => {
    $('#rClient').onchange = (ev) => { $('.modal', wrap).innerHTML = html(ev.target.value); $$('[data-close]', wrap).forEach((b) => (b.onclick = closeModal)); bind(wrap); };
    $('#rAdd').onclick = () => {
      const set = extraRows.get(weekMonday) ?? new Set();
      set.add(rowKey($('#rClient').value, $('#rProject').value || null)); extraRows.set(weekMonday, set);
      closeModal(); render();
    };
  };
  openModal(html(c0?.id), bind);
}

/* --- Rapportera (Kleer) --- */
function renderReport(v) {
  const r = reminder();
  const list = unreported();
  const groups = new Map();
  for (const e of list) {
    const d = parseDate(e.date); const w = isoWeek(d);
    const key = `${w.year}-W${pad(w.week)}-${monthKey(e.date)}`;
    if (!groups.has(key)) groups.set(key, { key, week: w.week, month: monthKey(e.date), entries: [] });
    groups.get(key).entries.push(e);
  }
  const sorted = [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
  const recent = entriesFor((e) => e.reported_at).sort((a, b) => b.reported_at.localeCompare(a.reported_at) || b.date.localeCompare(a.date)).slice(0, 10);

  v.innerHTML = `
  <div class="card stack">
    <div><p class="eyebrow">Kleer</p><h2>Rapportera timmar</h2></div>
    <p class="muted small" style="margin:0">Varje <b>fredag</b>, samt sista arbetsdagen i månaden när månadsbrytet infaller mitt i veckan: logga in i Kleer, för över timmarna nedan och markera dem sedan som rapporterade här.</p>
    <a class="btn primary block" href="${KLEER_URL}" target="_blank" rel="noopener">Öppna my.kleer.se ↗</a>
    <div class="kpis">
      <div class="kpi"><div class="k">Ej rapporterat</div><div class="v">${fmtHours(r.hours)}</div></div>
      <div class="kpi"><div class="k">Dagar</div><div class="v">${r.count}</div></div>
      <div class="kpi"><div class="k">Status</div><div class="v" style="font-size:.95rem">${r.due ? '<span style="color:var(--warn)">Dags nu</span>' : r.count ? 'Väntar' : '<span style="color:var(--ok)">Klart</span>'}</div></div>
    </div>
  </div>

  ${sorted.length === 0 ? `<div class="card"><div class="empty">Allt är rapporterat.</div></div>` : sorted.map((g) => {
    const byLabel = new Map();
    for (const e of g.entries) { const k = labelFor(e); byLabel.set(k, (byLabel.get(k) || 0) + Number(e.hours)); }
    const [y, m] = g.month.split('-').map(Number);
    return `<div class="card stack">
      <div class="row between">
        <div><p class="eyebrow">${MONTHS[m - 1]} ${y}</p><h2>Vecka ${g.week}</h2></div>
        <span class="value mono">${fmtHours(sumHours(g.entries))}</span>
      </div>
      ${(byLabel.size > 1 || state.projects.length || activeClients().length > 1) ? `<div class="chips">${[...byLabel].map(([k, h]) => `<span class="chip">${esc(k)}: ${fmtHours(h)}</span>`).join('')}</div>` : ''}
      <div class="list">
        ${g.entries.sort((a, b) => a.date.localeCompare(b.date)).map((e) => `<div class="list-item">
          <div><div class="title">${longDate(e.date)}</div><div class="sub">${esc([labelFor(e), e.note].filter(Boolean).join(' – '))}</div></div>
          <div class="value">${fmtHours(e.hours)}</div></div>`).join('')}
      </div>
      <button class="btn ok block" data-mark="${g.key}">Markera veckan som rapporterad</button>
    </div>`; }).join('')}

  ${recent.length ? `<div class="card">
    <details><summary>Senast rapporterat (${recent.length})</summary>
      <div class="list" style="margin-top:.5rem">${recent.map((e) => `<div class="list-item">
        <div><div class="title">${longDate(e.date)}</div><div class="sub">${esc(labelFor(e))} · rapporterad ${new Date(e.reported_at).toLocaleDateString('sv-SE')}</div></div>
        <div class="row"><span class="value">${fmtHours(e.hours)}</span><button class="btn sm ghost" data-unmark="${e.id}" title="Ångra">↶</button></div></div>`).join('')}</div>
    </details></div>` : ''}`;

  $$('[data-mark]').forEach((b) => (b.onclick = () => { markReported(groups.get(b.dataset.mark).entries.map((e) => e.id)); render(); }));
  $$('[data-unmark]').forEach((b) => (b.onclick = () => { unmarkReported([b.dataset.unmark]); render(); }));
}

/* --- Översikt (månader/år) --- */
function renderMonths(v) {
  const year = ui.year;
  const years = [...new Set([new Date().getFullYear(), ...state.entries.map((e) => Number(e.date.slice(0, 4)))])].sort();
  const yearEntries = entriesFor((e) => e.date.startsWith(String(year)));
  const clients = state.clients.filter((c) => yearEntries.some((e) => e.client_id === c.id) || c.active !== false);
  const multi = clients.length > 1;

  const rows = MONTHS.map((name, mi) => {
    const mk = `${year}-${pad(mi + 1)}`;
    const list = yearEntries.filter((e) => monthKey(e.date) === mk);
    return { name, mk, list, hours: sumHours(list), amount: sumAmount(list) };
  });

  v.innerHTML = `
  <div class="card stack">
    <div class="row between">
      <div><p class="eyebrow">Översikt</p><h2>${year}</h2></div>
      <div class="row">
        <button class="btn sm ghost" id="prevYear">‹</button>
        <select id="yearSel" style="width:auto">${years.map((y) => `<option ${y === year ? 'selected' : ''}>${y}</option>`).join('')}</select>
        <button class="btn sm ghost" id="nextYear">›</button>
      </div>
    </div>
    <table>
      <thead><tr><th>Månad</th><th class="num">Timmar</th><th class="num">Belopp</th><th>Faktura</th></tr></thead>
      <tbody>
        ${rows.map((r) => `<tr class="${r.hours ? '' : 'dim'}">
          <td>${r.name}</td>
          <td class="num">${r.hours ? fmtHours(r.hours) : '–'}</td>
          <td class="num">${r.hours ? fmtSEK(r.amount) : '–'}</td>
          <td>${r.hours ? clients.filter((c) => r.list.some((e) => e.client_id === c.id)).map((c) => {
            const inv = state.invoices.find((i) => i.client_id === c.id && i.month === r.mk);
            return `<label class="toggle" title="${esc(c.name)}"><input type="checkbox" data-paid="${c.id}|${r.mk}" ${inv?.paid ? 'checked' : ''}/>${multi ? esc(c.name.slice(0, 10)) : 'Betald'}</label>`;
          }).join('<br>') : ''}</td>
        </tr>
        ${multi && r.hours ? clients.filter((c) => r.list.some((e) => e.client_id === c.id)).map((c) => { const l = r.list.filter((e) => e.client_id === c.id); return `<tr class="sub"><td>${esc(c.name)}</td><td class="num">${fmtHours(sumHours(l))}</td><td class="num">${fmtSEK(sumAmount(l))}</td><td></td></tr>`; }).join('') : ''}`).join('')}
        <tr class="total"><td>Totalt ${year}</td><td class="num">${fmtHours(sumHours(yearEntries))}</td><td class="num">${fmtSEK(sumAmount(yearEntries))}</td><td></td></tr>
      </tbody>
    </table>
    <p class="muted small" style="margin:0">Belopp = timmar × timpris (per projekt om satt, annars kundens). Bocka i <i>Betald</i> när fakturan är betald.</p>
  </div>

  ${(multi || state.projects.length) ? `<div class="card">
    <p class="eyebrow">Per kund och projekt</p><h2>${year}</h2>
    <table><thead><tr><th>Kund / projekt</th><th class="num">Timmar</th><th class="num">Belopp</th></tr></thead><tbody>
      ${clients.map((c) => {
        const l = yearEntries.filter((e) => e.client_id === c.id);
        const ps = projectsFor(c.id, true).filter((p) => l.some((e) => e.project_id === p.id));
        const none = l.filter((e) => !e.project_id);
        return `<tr><td>${esc(c.name)}</td><td class="num">${fmtHours(sumHours(l))}</td><td class="num">${fmtSEK(sumAmount(l))}</td></tr>` +
          ps.map((p) => { const pl = l.filter((e) => e.project_id === p.id); return `<tr class="sub"><td>${esc(p.name)}</td><td class="num">${fmtHours(sumHours(pl))}</td><td class="num">${fmtSEK(sumAmount(pl))}</td></tr>`; }).join('') +
          (ps.length && none.length ? `<tr class="sub"><td>Inget projekt</td><td class="num">${fmtHours(sumHours(none))}</td><td class="num">${fmtSEK(sumAmount(none))}</td></tr>` : '');
      }).join('')}
    </tbody></table></div>` : ''}

  <div class="card stack">
    <p class="eyebrow">Export</p>
    <div class="row wrap">
      <button class="btn" id="csvBtn">Ladda ner CSV (${year})</button>
      <button class="btn" id="jsonBtn">Säkerhetskopia (JSON)</button>
    </div>
  </div>`;

  const setYear = (y) => { ui.year = y; saveUi(); render(); };
  $('#yearSel').onchange = (e) => setYear(Number(e.target.value));
  $('#prevYear').onclick = () => setYear(year - 1);
  $('#nextYear').onclick = () => setYear(year + 1);
  $$('[data-paid]').forEach((cb) => (cb.onchange = () => { const [cid, mk] = cb.dataset.paid.split('|'); setInvoicePaid(cid, mk, cb.checked); }));
  $('#csvBtn').onclick = () => {
    const lines = [['Datum', 'Vecka', 'Kund', 'Projekt', 'Timmar', 'Timpris', 'Belopp', 'Notering', 'Rapporterad'].join(';')];
    for (const e of [...yearEntries].sort((a, b) => a.date.localeCompare(b.date))) {
      lines.push([e.date, isoWeek(parseDate(e.date)).week, clientById(e.client_id)?.name ?? '', e.project_id ? projectById(e.project_id)?.name ?? '' : '', String(e.hours).replace('.', ','), rateFor(e), String(Math.round(e.hours * rateFor(e))), (e.note ?? '').replace(/;/g, ','), e.reported_at ? e.reported_at.slice(0, 10) : ''].join(';'));
    }
    download(`tidrapport-${year}.csv`, '﻿' + lines.join('\r\n'), 'text/csv;charset=utf-8');
  };
  $('#jsonBtn').onclick = () => download(`tidrapport-backup-${todayStr()}.json`, JSON.stringify(state, null, 2), 'application/json');
}

/* --- Inställningar --- */
const cfgFormHtml = (url) => `
  <label class="field">Project URL<input id="sbUrl" placeholder="https://xxxx.supabase.co" value="${esc(url)}" autocapitalize="off" /></label>
  <label class="field">Publishable key (eller anon key)<input id="sbKey" placeholder="sb_publishable_… eller eyJ…" value="" autocapitalize="off" /></label>
  <button class="btn primary" id="sbSave">Spara och anslut</button>`;

function renderSettings(v) {
  const defaultId = clientById(ui.defaultClientId) ? ui.defaultClientId : (activeClients()[0]?.id ?? null);
  const cfg = getCfg();

  v.innerHTML = `
  <div class="card stack">
    <div><p class="eyebrow">Inställningar</p><h2>Kunder & projekt</h2></div>
    ${state.clients.length === 0 ? '<div class="empty">Inga kunder ännu.</div>' : state.clients.map((c) => `
      <div class="client-block ${c.id === defaultId ? 'default' : ''}">
        <div class="row between">
          <div class="row">
            <button class="star ${c.id === defaultId ? 'on' : ''}" data-default="${c.id}" title="Gör till standardkund">${c.id === defaultId ? '★' : '☆'}</button>
            <div><div style="font-weight:500">${esc(c.name)} ${c.active === false ? '<span class="badge">inaktiv</span>' : ''}${c.id === defaultId ? '<span class="badge link">standard</span>' : ''}</div><div class="small muted">${fmtSEK(c.hourly_rate)}/h</div></div>
          </div>
          <div class="row"><button class="btn sm" data-edit="${c.id}">Ändra</button><button class="btn sm danger" data-del="${c.id}">Ta bort</button></div>
        </div>
        ${projectsFor(c.id, true).length ? `<div class="list">${projectsFor(c.id, true).map((p) => `<div class="list-item">
            <div><div class="title small">${esc(p.name)} ${p.active === false ? '<span class="badge">inaktiv</span>' : ''}</div><div class="sub">${p.hourly_rate != null && p.hourly_rate !== '' ? fmtSEK(p.hourly_rate) + '/h' : 'kundens timpris'}</div></div>
            <div class="row"><button class="btn sm ghost" data-pedit="${p.id}">Ändra</button><button class="btn sm ghost" data-pdel="${p.id}">✕</button></div>
          </div>`).join('')}</div>` : ''}
        <button class="btn sm link" data-padd="${c.id}" style="justify-self:start">+ Lägg till projekt</button>
      </div>`).join('')}
    <button class="btn" id="cAdd">+ Lägg till kund</button>

    <details id="clientForm">
      <summary>Kund</summary>
      <div class="stack" style="margin-top:.6rem">
        <input type="hidden" id="cId" />
        <label class="field">Namn<input id="cName" placeholder="t.ex. Riksbyggen" /></label>
        <label class="field">Timpris (kr, exkl. moms)<input id="cRate" type="number" inputmode="numeric" placeholder="1260" /></label>
        <label class="toggle"><input type="checkbox" id="cActive" checked /> Aktiv</label>
        <div class="row"><button class="btn primary" id="cSave">Spara kund</button><button class="btn ghost" id="cCancel">Avbryt</button></div>
      </div>
    </details>

    <details id="projectForm">
      <summary>Projekt</summary>
      <div class="stack" style="margin-top:.6rem">
        <input type="hidden" id="pId" /><input type="hidden" id="pClient" />
        <div class="small muted" id="pClientName"></div>
        <label class="field">Projektnamn<input id="pName" placeholder="t.ex. PRISMA integration" /></label>
        <label class="field">Eget timpris (lämna tomt för kundens)<input id="pRate" type="number" inputmode="numeric" placeholder="" /></label>
        <label class="toggle"><input type="checkbox" id="pActive" checked /> Aktiv</label>
        <div class="row"><button class="btn primary" id="pSave">Spara projekt</button><button class="btn ghost" id="pCancel">Avbryt</button></div>
      </div>
    </details>
  </div>

  <div class="card stack">
    <div><p class="eyebrow">Databas</p><h2>Supabase</h2></div>
    ${!cfg ? `
      <p class="small muted" style="margin:0">Kör <code>supabase-schema.sql</code> i ditt Supabase-projekt. Project URL och nyckel hittar du via knappen <b>Connect</b> högst upp i dashboarden, eller under <i>Project Settings → API Keys</i>.</p>
      ${cfgFormHtml('')}
    ` : !session ? `
      <div class="small muted">Ansluten till <code>${esc(cfg.url.replace('https://', ''))}</code>${cfg.builtin ? ' <span class="badge">från app.js</span>' : ''}</div>
      <label class="field">E-post<input id="authEmail" type="email" autocomplete="username" autocapitalize="off" placeholder="du@melago.se" /></label>
      <label class="field">Lösenord<input id="authPass" type="password" autocomplete="current-password" placeholder="minst 6 tecken" /></label>
      <div class="row wrap">
        <button class="btn primary" id="loginBtn">Logga in</button>
        <button class="btn" id="signupBtn">Skapa konto</button>
      </div>
      <details><summary>Byt Supabase-projekt</summary><div class="stack" style="margin-top:.6rem">${cfgFormHtml(cfg.builtin ? '' : cfg.url)}${storedCfg() ? '<button class="btn ghost sm" id="sbClear">Återställ till app.js</button>' : ''}</div></details>
    ` : `
      <div class="row between">
        <div><div style="font-weight:500">${esc(session.user.email)}</div><div class="small muted">${outbox.length ? `${plural(outbox.length, 'ändring', 'ändringar')} väntar på att skickas` : 'Allt synkat'}</div></div>
        <button class="btn sm" id="logoutBtn">Logga ut</button>
      </div>
      <div class="row wrap">
        <button class="btn" id="syncNow">Synka nu</button>
        <button class="btn" id="pullBtn">Hämta från databasen</button>
        <button class="btn ghost" id="uploadBtn">Ladda upp allt lokalt</button>
      </div>
      ${lastSyncError ? `<div class="banner warn small" style="margin:0"><div class="grow"><b>Senaste synkfel:</b><br>${esc(lastSyncError)}</div></div>` : ''}
      <p class="small muted" style="margin:0">Timmarna sparas direkt i mobilen och skickas till databasen i bakgrunden – du kan registrera utan täckning och det synkas när du får nät igen.</p>
    `}
  </div>

  <div class="card stack">
    <div><p class="eyebrow">Data</p><h2>Säkerhetskopia & import</h2></div>
    <div class="row wrap">
      <button class="btn" id="backupBtn">Ladda ner säkerhetskopia</button>
      <label class="btn">Importera JSON<input type="file" id="importFile" accept="application/json" hidden /></label>
    </div>
    <div class="small muted">${plural(state.entries.length, 'tidpost', 'tidposter')} · ${plural(state.clients.length, 'kund', 'kunder')} · ${plural(state.projects.length, 'projekt', 'projekt')}</div>
    <button class="btn danger" id="wipeBtn">Rensa lokalt</button>
  </div>
  <div class="footer-note">Melago AB · <a href="${KLEER_URL}" target="_blank" rel="noopener">my.kleer.se</a></div>`;

  // Kund- och projektformulär
  const cForm = $('#clientForm'), pForm = $('#projectForm');
  const openClient = (c) => { pForm.open = false; cForm.open = true; $('#cId').value = c?.id ?? ''; $('#cName').value = c?.name ?? ''; $('#cRate').value = c?.hourly_rate ?? ''; $('#cActive').checked = c ? c.active !== false : true; cForm.scrollIntoView({ behavior: 'smooth', block: 'center' }); $('#cName').focus(); };
  const openProject = (clientId, p) => { cForm.open = false; pForm.open = true; $('#pId').value = p?.id ?? ''; $('#pClient').value = clientId; $('#pClientName').textContent = 'Kund: ' + (clientById(clientId)?.name ?? ''); $('#pName').value = p?.name ?? ''; $('#pRate').value = p?.hourly_rate ?? ''; $('#pActive').checked = p ? p.active !== false : true; pForm.scrollIntoView({ behavior: 'smooth', block: 'center' }); $('#pName').focus(); };
  $('#cAdd').onclick = () => openClient(null);
  $('#cCancel').onclick = () => (cForm.open = false);
  $('#pCancel').onclick = () => (pForm.open = false);
  $$('[data-edit]').forEach((b) => (b.onclick = () => openClient(clientById(b.dataset.edit))));
  $$('[data-padd]').forEach((b) => (b.onclick = () => openProject(b.dataset.padd, null)));
  $$('[data-pedit]').forEach((b) => (b.onclick = () => { const p = projectById(b.dataset.pedit); openProject(p.client_id, p); }));
  $$('[data-default]').forEach((b) => (b.onclick = () => { ui.defaultClientId = b.dataset.default; ui.clientId = b.dataset.default; ui.projectId = null; saveUi(); render(); toast('Standardkund: ' + clientById(b.dataset.default).name); }));
  $$('[data-del]').forEach((b) => (b.onclick = () => {
    const c = clientById(b.dataset.del);
    const n = state.entries.filter((e) => e.client_id === c.id).length;
    if (!confirm(`Ta bort ${c.name}${n ? ` och ${n} tidposter` : ''}? Kan inte ångras.`)) return;
    deleteClient(c.id); if (ui.clientId === c.id) ui.clientId = null; if (ui.defaultClientId === c.id) ui.defaultClientId = null; saveUi(); render();
  }));
  $$('[data-pdel]').forEach((b) => (b.onclick = () => {
    const p = projectById(b.dataset.pdel);
    const n = state.entries.filter((e) => e.project_id === p.id).length;
    if (!confirm(`Ta bort projektet ${p.name}${n ? ` och ${n} tidposter` : ''}? Tips: avmarkera "Aktiv" istället om du vill behålla historiken.`)) return;
    deleteProject(p.id); if (ui.projectId === p.id) ui.projectId = null; saveUi(); render();
  }));
  $('#cSave').onclick = () => {
    const name = $('#cName').value.trim(); if (!name) return toast('Ange ett namn');
    const c = { id: $('#cId').value || uid(), name, hourly_rate: Number($('#cRate').value || 0), active: $('#cActive').checked };
    upsertClient(c); if (!ui.defaultClientId) ui.defaultClientId = c.id; ui.clientId = c.id; saveUi(); render(); toast('Kund sparad');
  };
  $('#pSave').onclick = () => {
    const name = $('#pName').value.trim(); if (!name) return toast('Ange ett projektnamn');
    const rate = $('#pRate').value.trim();
    upsertProject({ id: $('#pId').value || uid(), client_id: $('#pClient').value, name, hourly_rate: rate === '' ? null : Number(rate), active: $('#pActive').checked });
    render(); toast('Projekt sparat');
  };

  // Supabase
  $('#sbSave') && ($('#sbSave').onclick = async () => {
    const url = $('#sbUrl').value.trim().replace(/\/+$/, ''), anonKey = $('#sbKey').value.trim();
    if (!url || !anonKey) return toast('Fyll i både URL och nyckel');
    localStorage.setItem(LS_CFG, JSON.stringify({ url, anonKey }));
    await initSupabase(); render(); toast('Ansluten – logga in för att synka');
  });
  $('#sbClear') && ($('#sbClear').onclick = () => { localStorage.removeItem(LS_CFG); sb = null; session = null; setSync('local'); render(); });
  const doAuth = async (kind) => {
    const email = $('#authEmail').value.trim(), password = $('#authPass').value;
    if (!email || !password) return toast('Fyll i e-post och lösenord');
    const fn = kind === 'signup' ? sb.auth.signUp({ email, password }) : sb.auth.signInWithPassword({ email, password });
    const { data, error } = await fn;
    if (error) return toast(error.message);
    if (kind === 'signup' && !data.session) return toast('Konto skapat – bekräfta via mejlet och logga sedan in');
    toast('Inloggad');
  };
  $('#loginBtn') && ($('#loginBtn').onclick = () => doAuth('login'));
  $('#signupBtn') && ($('#signupBtn').onclick = () => doAuth('signup'));
  $('#logoutBtn') && ($('#logoutBtn').onclick = async () => { await sb.auth.signOut(); });
  $('#syncNow') && ($('#syncNow').onclick = () => flush(false).then(render));
  $('#pullBtn') && ($('#pullBtn').onclick = async () => {
    if (outbox.length && !confirm(`${plural(outbox.length, 'ändring', 'ändringar')} har inte skickats än och skrivs över. Fortsätt?`)) return;
    try { await pull(); outbox = []; saveOutbox(); setSync('ok'); render(); toast('Hämtat från databasen'); }
    catch (e) { toast('Kunde inte hämta: ' + e.message); }
  });
  $('#uploadBtn') && ($('#uploadBtn').onclick = () => {
    if (!confirm(`Ladda upp ${state.entries.length} tidposter och ${state.clients.length} kunder till databasen? Rader med samma id skrivs över.`)) return;
    uploadAll(); flush(false).then(render);
  });

  // Data
  $('#backupBtn').onclick = () => download(`tidrapport-backup-${todayStr()}.json`, JSON.stringify(state, null, 2), 'application/json');
  $('#importFile').onchange = async (ev) => {
    const f = ev.target.files[0]; if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      const n = data.entries?.length ?? 0;
      if (!confirm(`Importera ${n} tidposter från ${f.name}? Kunder och projekt matchas på namn; dagar som redan finns skrivs över.`)) return;
      const res = importData(data);
      render(); toast(`Import klar: ${res.added} nya, ${res.updated} uppdaterade`);
    } catch (e) { console.error(e); toast('Kunde inte läsa filen'); }
    ev.target.value = '';
  };
  $('#wipeBtn').onclick = () => {
    if (!confirm('Rensa den lokala kopian i den här webbläsaren? Databasen i Supabase påverkas inte – nästa inloggning hämtar hem allt igen.')) return;
    localStorage.removeItem(LS_DATA); outbox = []; saveOutbox();
    state = emptyData(); seedIfEmpty(); render();
  };
}

// ---------- 5. Banner, toast, navigation ----------
function renderBanner() {
  const b = $('#banner'); const r = reminder();
  if (r.count === 0) { b.className = 'banner hidden'; return; }
  if (r.due) {
    b.className = 'banner warn';
    b.innerHTML = `<div class="grow"><strong>${r.isMonthEnd ? 'Månadsbryt – dags att rapportera' : 'Fredag – dags att rapportera'}</strong><br><span class="small">${fmtHours(r.hours)} på ${plural(r.count, 'dag', 'dagar')} väntar på att läggas in i Kleer.</span></div>
      <a class="btn sm primary" href="${KLEER_URL}" target="_blank" rel="noopener">Öppna Kleer ↗</a><button class="btn sm" data-go="report">Visa</button>`;
  } else {
    b.className = 'banner info';
    b.innerHTML = `<div class="grow small">${fmtHours(r.hours)} orapporterade sedan senaste Kleer-rapporten.</div><button class="btn sm" data-go="report">Rapportera</button>`;
  }
}

let toastTimer;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 2600); }
function download(name, content, type) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([content], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

document.addEventListener('click', (e) => {
  if (e.target.id === 'syncStatus') { ui.tab = 'settings'; saveUi(); render(); window.scrollTo(0, 0); return; }
  const go = e.target.closest('[data-go]'); if (go) { ui.tab = go.dataset.go; saveUi(); render(); window.scrollTo(0, 0); }
  const tab = e.target.closest('.tab'); if (tab) { ui.tab = tab.dataset.tab; saveUi(); render(); window.scrollTo(0, 0); }
});

// ---------- Uppstart ----------
function seedIfEmpty() {
  if (state.clients.length === 0) {
    const c = { id: uid(), ...DEFAULT_CLIENT, active: true };
    state.clients.push(c); ui.clientId = c.id; ui.defaultClientId = c.id; saveUi(); saveLocal();
  }
}

async function initSupabase() {
  const cfg = getCfg();
  if (!cfg?.url || !cfg?.anonKey || !window.supabase) { sb = null; session = null; setSync('local'); return; }
  sb = window.supabase.createClient(cfg.url, cfg.anonKey, { auth: { persistSession: true, autoRefreshToken: true } });
  const { data } = await sb.auth.getSession();
  session = data.session;
  sb.auth.onAuthStateChange((_evt, s) => {
    const wasLoggedOut = !session;
    session = s;
    render();
    // OBS: anrop mot Supabase får INTE göras direkt i den här callbacken –
    // klienten håller ett lås under den och synken skulle låsa sig.
    if (s && wasLoggedOut) setTimeout(() => syncAfterLogin().then(render), 0);
  });
  if (session) await syncAfterLogin();
}

/** Första synk efter inloggning: skicka köade ändringar, hämta sedan allt. */
async function syncAfterLogin() {
  const snapshot = JSON.parse(JSON.stringify(state));   // säkerhetskopia i minnet
  try {
    await flush();
    // Gick kön inte iväg? Hämta då INTE – det skulle skriva över osänt arbete.
    if (outbox.length) {
      toast(`${plural(outbox.length, 'ändring', 'ändringar')} kunde inte skickas – hämtar inte från databasen`);
      setSync('pending');
      return;
    }
    const before = snapshot.entries.length;
    await pull();
    // Tomt i molnet men data lokalt? Lägg tillbaka det lokala och erbjud uppladdning.
    if (state.entries.length === 0 && before > 0) {
      state = snapshot; saveLocal(); render();
      if (confirm(`Databasen är tom men du har ${before} tidposter i den här webbläsaren.\n\nOK = ladda upp dem till databasen.`)) {
        uploadAll(); await flush(false);
      }
    }
    setSync(outbox.length ? 'pending' : 'ok');
  } catch (e) {
    console.error(e);
    // Återställ det lokala om något gick fel mitt i
    state = snapshot; saveLocal();
    lastSyncError = e.message || String(e);
    toast('Kunde inte synka: ' + lastSyncError);
    setSync('pending');
  }
}

(async function main() {
  state = loadLocal();
  seedIfEmpty();
  render();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  await initSupabase();
  render();
})();
