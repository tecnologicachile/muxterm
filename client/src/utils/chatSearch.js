/**
 * Search in the conversation view: folding and highlighting on the client.
 *
 * The search itself runs on the server over the whole transcript
 * (server/claude-search.js). This folds text the same way, so what it found
 * can be marked in what is on screen.
 */

const foldCache = new Map();
function foldChar(ch) {
  let f = foldCache.get(ch);
  if (f === undefined) {
    f = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (f.length !== ch.length) {
      const low = ch.toLowerCase();
      f = low.length === ch.length ? low : ch;
    }
    if (foldCache.size < 20000) foldCache.set(ch, f);
  }
  return f;
}

/** Lowercase without accents, keeping every position where it was. */
export function fold(s) {
  return String(s || '').replace(/[A-Z]|[^\x00-\x7f]/g, foldChar);
}

/** The words of a query, folded; a result holds every one of them. */
export function queryWords(q) {
  return fold(q).split(/\s+/).filter(Boolean).slice(0, 12);
}

/**
 * Ranges covering each occurrence of `words` in the text under `root`.
 * Works on the text nodes as rendered, so markdown marks in the source
 * (asterisks, backticks) do not get in the way.
 */
export function rangesIn(root, words) {
  if (!root || !words || !words.length || typeof document === 'undefined') return [];
  const nodes = [];
  let text = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    nodes.push({ node: n, start: text.length });
    text += n.nodeValue;
  }
  if (!nodes.length) return [];
  const folded = fold(text);
  // Which node holds character `pos`: the last one starting at or before it.
  const at = (pos) => {
    let lo = 0, hi = nodes.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (nodes[mid].start <= pos) lo = mid; else hi = mid - 1;
    }
    return nodes[lo];
  };
  const out = [];
  for (const w of words) {
    let i = folded.indexOf(w);
    while (i >= 0 && out.length < 500) {
      const a = at(i), b = at(i + w.length - 1);
      try {
        const r = document.createRange();
        r.setStart(a.node, i - a.start);
        r.setEnd(b.node, i + w.length - b.start);
        out.push(r);
      } catch (e) {}
      i = folded.indexOf(w, i + w.length);
    }
  }
  return out;
}

/** Whether the browser can mark text without touching the DOM. */
export const canHighlight = () => typeof CSS !== 'undefined' && !!CSS.highlights && typeof window.Highlight === 'function';

/** Mark `ranges` under the highlight `name` (styled with ::highlight(name)). */
export function setHighlight(name, ranges) {
  if (!canHighlight()) return;
  try {
    if (ranges && ranges.length) CSS.highlights.set(name, new window.Highlight(...ranges));
    else CSS.highlights.delete(name);
  } catch (e) {}
}

/** "Tú · 14 nov, 10:32" for a result. */
export function hitLabel(hit) {
  if (!hit) return '';
  const who = hit.kind === 'prompt' ? 'Tú' : 'Claude';
  if (!hit.ts) return who;
  const d = new Date(hit.ts);
  if (isNaN(d)) return who;
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const time = d.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' });
  return `${who} · ${sameDay ? 'hoy' : d.toLocaleDateString('es-CL', { day: 'numeric', month: 'short' })}, ${time}`;
}
