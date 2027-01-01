// The saved workspace, kept the same on every device of a user.
const crypto = require('crypto');
const { mergeWorkspace, shared, flat } = require('./workspace-merge');

const KEEP = 200;                             // versions a device may still be on
const boot = crypto.randomBytes(4).toString('hex');
const users = new Map();                      // userId -> { n, rev, sig, past: Map(rev -> layout), gone: Set }

function stateOf(userId) {
  let u = users.get(userId);
  if (!u) users.set(userId, u = { n: 0, rev: null, sig: null, past: new Map(), gone: new Set() });
  return u;
}

/**
 * Names this content: the version it already has, or a new one. What a device
 * keeps to itself counts here, so its later changes are told from its old ones.
 */
function version(u, layout) {
  const sig = shared(layout, ['lastCwd']);
  if (sig !== u.sig) {
    u.rev = `${boot}-${++u.n}`;
    u.sig = sig;
    while (u.past.size >= KEEP) u.past.delete(u.past.keys().next().value);
    u.past.set(u.rev, layout);
  }
  return u.rev;
}

module.exports = function workspaceSync(io, socket, database, logger) {
  const userId = socket.userId;
  const room = `workspace:${userId}`;
  socket.join(room);
  // Clients from before this say nothing about what they have: all that is
  // known is what this same connection sent or asked for.
  let oldBase = null;

  const read = () => {
    const ws = database.getWorkspaceLayout(userId);
    if (!ws) return { panels: [], activePanel: null, minimizedPanels: [] };
    return { ...ws, _rev: version(stateOf(userId), ws) };
  };

  socket.emit('workspace', read());
  socket.on('get-workspace', () => {
    const ws = read();
    oldBase = ws;
    socket.emit('workspace', ws);
  });

  socket.on('update-workspace', (data, ack) => {
    try {
      const { _seen, _rev, ...sent } = data;
      const u = stateOf(userId);
      const now = database.getWorkspaceLayout(userId);
      if (now) version(u, now);
      const base = _seen ? u.past.get(_seen) || null : oldBase;
      const merged = now ? { ...sent, ...mergeWorkspace(base, sent, now, u.gone) } : sent;
      if (now) {
        const left = new Set([...flat(merged), ...(merged.windows || [])].map(x => x.id));
        for (const x of [...flat(now), ...(now.windows || [])]) if (!left.has(x.id)) u.gone.add(x.id);
      }
      database.saveWorkspaceLayout(userId, merged);
      const rev = version(u, merged);
      if (!_seen) oldBase = sent;
      if (!now || shared(merged) !== shared(now)) socket.to(room).emit('workspace-sync', { ...merged, _rev: rev });
      if (typeof ack === 'function') ack({ rev, layout: shared(merged) === shared(sent) ? null : merged });
    } catch (error) {
      logger.error('Failed to update workspace:', error);
    }
  });
};
