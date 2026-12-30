/**
 * What this device remembers so muxterm opens at once: who is signed in, the
 * workspace, which terminals run Claude, and the recent stretch of each
 * conversation. Only to paint the screen until the server answers; the
 * server's version always replaces it.
 *
 * Its own database: kept dictations live in `muxterm-voice` (pendingVoice)
 * and a schema change there would break them.
 *
 * Signing out wipes everything. An expired session keeps it (nothing is shown
 * without a session), and signing in as someone else wipes it.
 */
const K_USER = 'muxterm-cache-user';
const K_WORKSPACE = 'muxterm-cache-workspace';
const K_CLAUDE = 'muxterm-cache-claude';
const K_OUTBOX = 'muxterm-outbox';
const DB = 'muxterm-cache';
const STORE = 'threads';
const KEEP_EVENTS = 150;
const KEEP_THREADS = 40;
const KEEP_MS = 30 * 24 * 3600 * 1000;

const read = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };

/** The user of the stored session, or null when there is none or it expired. */
export function cachedUser() {
  try {
    const token = localStorage.getItem('token');
    const user = read(K_USER);
    if (!token || !user) return null;
    const body = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (body.id !== user.id || !(body.exp * 1000 > Date.now())) return null;
    return user;
  } catch (e) {
    return null;
  }
}

/** Remembers the verified user; another one's leftovers go first. */
export function rememberUser(user) {
  if (!user) return;
  const prev = read(K_USER);
  if (prev && prev.id !== user.id) wipeCache();
  write(K_USER, { id: user.id, username: user.username, is_admin: user.is_admin });
}

export function wipeCache() {
  for (const k of [K_USER, K_WORKSPACE, K_CLAUDE, K_OUTBOX, 'muxterm-pane-used']) { try { localStorage.removeItem(k); } catch (e) {} }
  wiped++;
  run('readwrite', (s) => { s.clear(); }).catch(() => {});
}
// A save already on its way when the wipe happens must not bring data back.
let wiped = 0;

// Only what paints the list: a pane may also carry credentials (SFTP) or a
// startup command, which have no business in the browser's storage.
const slim = ({ id, terminalId, name, windowId, type, chatView, usedAt }) => ({ id, terminalId, name, windowId, type, chatView, usedAt });
export const saveWorkspace = ({ panels, minimizedPanels, activePanel, windows, activeWindowId, lastActiveByWindow }) => write(K_WORKSPACE, {
  panels: panels.map(slim), minimizedPanels: (minimizedPanels || []).map(slim), activePanel, windows, activeWindowId, lastActiveByWindow
});
/** The last workspace, without panes that never got a terminal. */
export function cachedWorkspace() {
  const d = cachedUser() && read(K_WORKSPACE);
  if (!d || !Array.isArray(d.panels)) return null;
  const panels = d.panels.filter(p => p && p.id && (p.terminalId || (p.type && p.type !== 'local' && p.type !== 'ssh')));
  return panels.length ? { ...d, panels } : null;
}

export const saveClaudeTerminals = (ids) => write(K_CLAUDE, ids);
export const cachedClaudeTerminals = () => { const a = read(K_CLAUDE); return Array.isArray(a) ? a : []; };

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('sin IndexedDB')); return; }
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore(STORE, { keyPath: 'terminalId' }); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function run(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    let out;
    fn(t.objectStore(STORE), (v) => { out = v; });
    t.oncomplete = () => { db.close(); resolve(out); };
    t.onerror = () => { db.close(); reject(t.error); };
    t.onabort = () => { db.close(); reject(t.error); };
  });
}

let pruned = false;
/** Keeps the end of a conversation. */
export async function saveThread(terminalId, { events, title }) {
  if (!terminalId || !events || !events.length || !read(K_USER)) return;
  const at = wiped;
  try {
    await run('readwrite', (s) => {
      if (at !== wiped) return;
      s.put({ terminalId, events: events.slice(-KEEP_EVENTS), title: title || '', savedAt: Date.now() });
      if (pruned) return;
      pruned = true;
      const r = s.getAll();
      r.onsuccess = () => {
        const all = r.result.sort((a, b) => b.savedAt - a.savedAt);
        all.forEach((t, i) => { if (i >= KEEP_THREADS || Date.now() - t.savedAt > KEEP_MS) s.delete(t.terminalId); });
      };
    });
  } catch (e) { /* no storage: opens as before */ }
}

export async function loadThread(terminalId) {
  if (!cachedUser()) return null;
  try {
    return await run('readonly', (s, set) => { const r = s.get(terminalId); r.onsuccess = () => set(r.result || null); });
  } catch (e) {
    return null;
  }
}

/* ---- messages written while the server was out of reach ---- */

const listeners = new Set();
export const outboxAll = () => { const a = read(K_OUTBOX); return Array.isArray(a) ? a : []; };
export const outboxFor = (terminalId) => outboxAll().filter(m => m.terminalId === terminalId);
export function onOutbox(fn) {
  const onStorage = (e) => { if (e.key === K_OUTBOX) fn(); };
  listeners.add(fn);
  window.addEventListener('storage', onStorage);
  return () => { listeners.delete(fn); window.removeEventListener('storage', onStorage); };
}
const setOutbox = (list) => { write(K_OUTBOX, list); listeners.forEach(fn => fn()); };
export const outboxAdd = (m) => {
  setOutbox([...outboxAll(), m]);
  return outboxAll().some(x => x.id === m.id);   // false: no storage, keep the draft
};
export const outboxUpdate = (id, patch) => setOutbox(outboxAll().map(m => (m.id === id ? { ...m, ...patch } : m)));
export const outboxRemove = (id) => setOutbox(outboxAll().filter(m => m.id !== id));

export const newMessageId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * Hands a message to the server. `queued` asks it to refuse unless Claude is
 * there to read it. Resolves { ok } | { reached:true, status, message } when
 * the server said no | { reached:false } when it could not be asked, which
 * does not prove the message did not arrive: retry with the same id.
 */
export async function postMessage({ id, terminalId, text, queued = false, check = false }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch('/api/claude/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${localStorage.getItem('token') || ''}`, 'Content-Type': 'application/json' },
      // A check never carries the text: a server that does not know about
      // checks (an older one) would type it.
      body: JSON.stringify(check ? { terminalId, clientId: id, check: true } : { terminalId, text, clientId: id, ...(queued ? { queued: true } : {}) }),
      signal: ctl.signal
    });
    const d = await r.json().catch(() => null);
    if (r.ok && d && d.status === 'ok') return { ok: true, reached: true, delivered: !!d.delivered };
    // A proxy's error page is not muxterm answering.
    if (!d) return { reached: false };
    return { reached: true, status: r.status, message: d.message || d.error || 'No se pudo enviar' };
  } catch (e) {
    return { reached: false };
  } finally {
    clearTimeout(timer);
  }
}
