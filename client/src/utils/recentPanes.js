/**
 * Which panes to offer first. "Used" is you: opening a pane and
 * staying on it, or touching it while it is in view. Output moving on its own
 * does not count, or a process that prints all day would always be on top.
 *
 * Kept on the device and copied to the pane when it is minimized, so using a
 * pane does not save the whole layout over and over. Devices tell each other
 * through `panes-used`, apart from the layout.
 */
const KEY = 'muxterm-pane-used';
const RECENT_MS = 7 * 24 * 3600 * 1000;
const SHOW = 3;
const SHOW_ANY = 5;

const all = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } };

export function markUsed(panelId) {
  if (!panelId) return null;
  const mark = { [panelId]: Date.now() };
  learnUsed(mark);
  return mark;
}

/** Everything this device knows, to tell the others. */
export const allUsed = all;

/** Takes in uses from here or from another device: the latest one counts. */
export function learnUsed(marks) {
  if (!marks || typeof marks !== 'object') return;
  const now = Date.now();
  const out = all();
  for (const [id, at] of Object.entries(marks)) if (at > (out[id] || 0)) out[id] = at;
  for (const id of Object.keys(out)) if (now - out[id] > 30 * 24 * 3600 * 1000) delete out[id];
  try { localStorage.setItem(KEY, JSON.stringify(out)); } catch (e) {}
}

/** The latest use known: this device's, or the one the pane carries. */
export const usedAt = (panel) => Math.max(panel.usedAt || 0, all()[panel.id] || 0);

/**
 * Splits the minimized panes: `recent` go on top (the ones that need you
 * first, then the last ones used), `rest` stay in their window, latest first.
 */
export function splitMinimized(minimized, needsYou, now = Date.now()) {
  // Without a known use, the last one minimized counts as the latest.
  const list = minimized.map((p, i) => ({ p, i, at: usedAt(p), needs: !!needsYou(p) }))
    .sort((a, b) => b.at - a.at || b.i - a.i);
  const needs = list.filter(x => x.needs);
  const used = list.filter(x => !x.needs && x.at && now - x.at < RECENT_MS);
  const top = [...needs, ...used.slice(0, Math.max(0, SHOW - needs.length))];
  const ids = new Set(top.map(x => x.p.id));
  return { recent: top.map(x => ({ ...x.p, usedAt: x.at })), rest: list.filter(x => !ids.has(x.p.id)).map(x => x.p) };
}

/**
 * The last panes used, open or minimized, without the one in view. Minimized
 * ones that need you go first, but never take the place of the recent ones.
 */
export function recentPanes(panels, minimized, activeId, needsYou, now = Date.now()) {
  const known = all();
  const list = [...panels.map(p => ({ p, min: false })), ...minimized.map(p => ({ p, min: true }))]
    .filter(x => x.p.id !== activeId)
    .map(x => ({ ...x, at: Math.max(x.p.usedAt || 0, known[x.p.id] || 0) }))
    .sort((a, b) => b.at - a.at);
  const needs = list.filter(x => x.min && needsYou(x.p)).slice(0, SHOW);
  const used = list.filter(x => !needs.includes(x) && x.at && now - x.at < RECENT_MS).slice(0, SHOW_ANY);
  return [...needs, ...used].map(x => ({ panel: { ...x.p, usedAt: x.at }, minimized: x.min }));
}
