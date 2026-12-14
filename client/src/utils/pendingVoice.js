/**
 * Dictations that have not reached Claude yet, kept on this device.
 *
 * A recording is saved here before it is uploaded and removed once it went
 * through, so a connection that drops mid-upload (or a page that dies) does
 * not lose it. When the server is reachable again the recording is
 * transcribed and the text is shown for review: it is never sent on its own,
 * because by then the conversation may have moved on.
 *
 * Each item: { id, terminalId, brief, type, audio (ArrayBuffer), text,
 * createdAt, claimedAt }. `text` is set once transcribed; `claimedAt` marks
 * an item a window is working on (several windows may be open), and expires.
 */
const DB = 'muxterm-voice';
const STORE = 'pending';
const CLAIM_MS = 2 * 60 * 1000;

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('sin IndexedDB')); return; }
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore(STORE, { keyPath: 'id' }); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** Runs fn(store) in one transaction; resolves with what fn's request returned. */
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

/** Saves a recording, claimed by the caller. Resolves with its id, or null. */
export async function savePending({ terminalId, blob, brief }) {
  try {
    const audio = await blob.arrayBuffer();
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await run('readwrite', (s) => {
      s.put({ id, terminalId, brief: !!brief, type: blob.type || 'audio/webm', audio, text: '', createdAt: Date.now(), claimedAt: Date.now() });
    });
    return id;
  } catch (e) {
    return null;   // no storage (private mode, quota): dictation works as before
  }
}

export async function listPending() {
  try {
    const all = await run('readonly', (s, set) => { const r = s.getAll(); r.onsuccess = () => set(r.result); });
    return (all || []).sort((a, b) => a.createdAt - b.createdAt);
  } catch (e) {
    return [];
  }
}

/** Changes an item in place; claim:true takes it unless another window holds it. */
export async function updatePending(id, patch, { claim = false } = {}) {
  if (!id) return null;
  try {
    return await run('readwrite', (s, set) => {
      const r = s.get(id);
      r.onsuccess = () => {
        const it = r.result;
        if (!it) { set(null); return; }
        if (claim && it.claimedAt && Date.now() - it.claimedAt < CLAIM_MS) { set(null); return; }
        const next = { ...it, ...patch, ...(claim ? { claimedAt: Date.now() } : {}) };
        s.put(next);
        set(next);
      };
    });
  } catch (e) {
    return null;
  }
}

export const claimPending = (id) => updatePending(id, {}, { claim: true });
export const releasePending = (id) => updatePending(id, { claimedAt: 0 });

export async function removePending(id) {
  if (!id) return;
  try { await run('readwrite', (s) => { s.delete(id); }); } catch (e) {}
}

export function blobOf(item) {
  return new Blob([item.audio], { type: item.type || 'audio/webm' });
}

/**
 * Whether the server's answer settles it: no audio, too big, silence, no
 * OpenAI key. Retrying would get the same answer, so the recording goes.
 */
export const isDefinitive = (status) => status === 400 || status === 413 || status === 422;

/**
 * Whether a transcription attempt is worth keeping the recording for:
 * the server could not be reached (error, timeout) or answered with
 * something that may pass (5xx, an expired session). A user's Cancel is not.
 */
export function shouldKeep(res) {
  if (res.error) return res.error.name !== 'AbortError';
  return !res.ok && !isDefinitive(res.status);
}
