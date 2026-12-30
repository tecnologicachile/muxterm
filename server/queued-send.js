/**
 * Messages the phone kept while it could not reach the server.
 *
 * A send that timed out may have landed, so each carries an id and the same
 * id is never typed twice. And a kept message arrives when nobody is looking:
 * it is refused unless Claude is there, at its input box, to read it. Typed
 * anywhere else it would run in a shell or answer a permission prompt.
 */
const claudeSessions = require('./claude-sessions');

const TTL_MS = 24 * 3600 * 1000;
const MAX = 2000;
const seen = new Map();   // "<user>:<id>" -> ts

const validId = (id) => typeof id === 'string' && /^[\w-]{6,64}$/.test(id);

function wasDelivered(userId, id) {
  if (!validId(id)) return false;
  const at = seen.get(`${userId}:${id}`);
  return !!at && Date.now() - at < TTL_MS;
}

function markDelivered(userId, id) {
  if (!validId(id)) return;
  seen.set(`${userId}:${id}`, Date.now());
  while (seen.size > MAX) seen.delete(seen.keys().next().value);
}

/** Why a kept message must not be typed now, or null. */
function refusal(terminalId, sessions = claudeSessions) {
  const pane = sessions.listClaudePanes().find(p => p.terminalId === terminalId);
  if (!pane) return 'Claude ya no está abierto en este terminal';
  if (sessions.readPermission(pane.tmuxSession)) return 'Claude está pidiendo un permiso; respóndelo antes de enviar';
  if (sessions.readPicker(pane.tmuxSession)) return 'Claude está esperando que respondas una pregunta';
  return null;
}

module.exports = { wasDelivered, markDelivered, refusal };
