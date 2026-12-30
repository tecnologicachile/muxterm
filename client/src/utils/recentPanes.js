/**
 * Which minimized panes to offer first. "Used" is you: opening a pane and
 * staying on it, or touching it while it is in view. Output moving on its own
 * does not count, or a process that prints all day would always be on top.
 *
 * Kept on the device and copied to the pane when it is minimized, so using a
 * pane does not save the whole layout over and over.
 */
const KEY = 'muxterm-pane-used';
const RECENT_MS = 7 * 24 * 3600 * 1000;
const SHOW = 3;

const all = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } };

export function markUsed(panelId) {
  if (!panelId) return;
  const now = Date.now();
  const kept = Object.entries(all()).filter(([, at]) => now - at < 30 * 24 * 3600 * 1000);
  try { localStorage.setItem(KEY, JSON.stringify({ ...Object.fromEntries(kept), [panelId]: now })); } catch (e) {}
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
