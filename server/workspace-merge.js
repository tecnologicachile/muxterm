// Several devices hold the same workspace, each with its own copy. A change
// is what differs from the copy that device last got (`base`), so a device
// that is behind cannot undo what the others did meanwhile.
//
// client/src/utils/workspaceMerge.js is this same file as an ES module;
// scripts/test-workspace-merge.js checks that they match.

// Each device's own business, or noise: saved, never a reason to tell others.
const OWN = ['_restoreKey', 'usedAt', 'lastCwd', 'chatView', 'sftpPath'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Panes as one list: minimizing is a change to a pane, not a removal.
function flat(d) {
  const seen = new Set(), out = [];
  const take = (list, min) => (list || []).forEach(p => {
    if (p && p.id && !seen.has(p.id)) { seen.add(p.id); out.push({ ...p, min }); }
  });
  take(d && d.panels, false);
  take(d && d.minimizedPanels, true);
  return out;
}

function mergeFields(b, l, r) {
  // The server alone knows where each terminal is; devices only echo it.
  const cwd = r.lastCwd === undefined ? {} : { lastCwd: r.lastCwd };
  if (!b) return { ...r, ...l, ...cwd };
  const out = { ...r };
  for (const k of new Set([...Object.keys(b), ...Object.keys(l)])) {
    if (same(l[k], b[k])) continue;
    if (l[k] === undefined) delete out[k]; else out[k] = l[k];
  }
  return Object.assign(out, cwd);
}

function mergeList(base, local, remote, gone) {
  const by = (list) => new Map((list || []).map(x => [x.id, x]));
  const B = base && by(base), L = by(local), R = by(remote);
  const keep = new Map();
  for (const [id, r] of R) {
    const l = L.get(id);
    if (l) keep.set(id, mergeFields(B && B.get(id), l, r));
    else if (!B || !B.has(id)) keep.set(id, r);          // new to this device, or unknown: stays
  }
  for (const [id, l] of L) {
    if (!R.has(id) && !(B && B.has(id)) && !(!B && gone && gone.has(id))) keep.set(id, l);
  }
  // The order is the other side's unless this device rearranged it.
  const common = (list) => (list || []).map(x => x.id).filter(id => B && B.has(id) && L.has(id));
  const moved = !B || !same(common(base), common(local));
  const ids = [...new Set((moved ? [local, remote] : [remote, local]).flatMap(list => (list || []).map(x => x.id)))];
  return ids.filter(id => keep.has(id)).map(id => keep.get(id));
}

/** `local` over `remote`, given the `base` both come from (null: unknown). */
function mergeWorkspace(base, local, remote, gone) {
  const windows = mergeList(base && base.windows, local.windows, remote.windows, gone);
  const panes = mergeList(base && flat(base), flat(local), flat(remote), gone);
  const wins = new Set(windows.map(w => w.id));
  const out = { panels: [], minimizedPanels: [], windows };
  for (const { min, ...p } of panes) {
    // Its window was closed on another device: not left out of sight.
    if (wins.size && p.windowId && !wins.has(p.windowId)) p.windowId = windows[0].id;
    (min ? out.minimizedPanels : out.panels).push(p);
  }
  return out;
}

/** What the devices share, to tell whether anything worth telling changed. */
function shared(d, except = OWN) {
  const tidy = (x) => JSON.stringify(Object.keys(x).filter(k => !except.includes(k) && x[k] !== undefined).sort().map(k => [k, x[k]]));
  return JSON.stringify([flat(d).map(tidy), ((d && d.windows) || []).map(tidy)]);
}

module.exports = { mergeWorkspace, shared, flat, OWN };
