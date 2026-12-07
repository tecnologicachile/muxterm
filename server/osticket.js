/**
 * osTicket's open tickets for the Tickets panel. Optional: with no URL and
 * key configured (Ajustes, admin) the panel does not show.
 *
 * The URL is an osTicket MCP over HTTP (the same one Claude Code uses). The
 * list comes from the REST plugin behind it, on the same host and with the
 * same key: queue=open&scope=work is the frontend's own work queue (open,
 * waiting on the customer, internal), without the monitoring, newsletter and
 * admin sections, sorted by last activity. Reading a ticket and closing one
 * go through the MCP.
 *
 * Without that REST endpoint it falls back to the MCP's list, which only
 * pages the whole open queue oldest first and has no department: the newest
 * pages, minus the tickets those sections name (their latest 100 each).
 */
const systemSettings = require('./system-settings');

const PAGES = 8;                 // ~200 newest open tickets, before leaving the noise out
const TTL_MS = 60 * 1000;        // one read a minute at most, and only while the panel asks
const TIMEOUT_MS = 15000;

function config() {
  const s = systemSettings.read();
  const url = String(s.osticketMcpUrl || process.env.OSTICKET_MCP_URL || '').trim();
  const key = String(s.osticketMcpKey || process.env.OSTICKET_MCP_KEY || '').trim();
  return url && key ? { url, key } : null;
}

let rpcId = 0;
async function callTool(cfg, name, args) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(cfg.url, {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'X-API-Key': cfg.key },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args || {} } })
    });
    if (!r.ok) throw new Error(`osTicket respondió ${r.status}`);
    const body = await r.text();
    // Plain JSON or a one-event SSE stream, depending on the server.
    const data = body.split('\n').find(l => l.startsWith('data:'));
    const msg = JSON.parse(data ? data.slice(5) : body);
    if (msg.error) throw new Error(msg.error.message || 'error del MCP');
    const res = msg.result || {};
    const text = (res.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    if (res.isError) throw new Error(text.slice(0, 200) || 'error del MCP');
    return text;
  } finally {
    clearTimeout(t);
  }
}

/**
 * "p54/54 (1338 total)\n12385|#999447|Subject|From|2|Assignee|2026-12-07 17:08:10"
 * Subjects can hold "|" and line breaks, so a record starts at "<id>|#<n>|"
 * and the fixed fields are taken from its end.
 */
function parsePage(text) {
  const head = String(text).match(/^p(\d+)\/(\d+)\s*\((\d+) total\)/m);
  const recs = String(text).split(/\n(?=\d+\|#\d+\|)/).filter(r => /^\d+\|#\d+\|/.test(r));
  const tickets = recs.map(r => {
    const p = r.split('|');
    if (p.length < 7) return null;
    return {
      id: Number(p[0]),
      number: p[1].replace(/^#/, '').trim(),
      subject: p.slice(2, -4).join('|').replace(/\s+/g, ' ').trim(),
      from: p[p.length - 4].replace(/\s+/g, ' ').trim(),
      assignee: p[p.length - 2].trim() === '-' ? '' : p[p.length - 2].trim(),
      updated: p[p.length - 1].trim()
    };
  }).filter(Boolean);
  return { page: head ? Number(head[1]) : null, pages: head ? Number(head[2]) : null, total: head ? Number(head[3]) : null, tickets };
}

const idsIn = (text) => new Set([...String(text).matchAll(/db_id (\d+)/g)].map(m => Number(m[1])));

let cache = null;        // { at, data }
let inflight = null;
let lastPages = null;    // the queue's page count, learnt from the last read

// The REST plugin next to the MCP: http://host/mcp -> http://host/api/http.php/rest
const restBase = (cfg) => { try { return new URL(cfg.url).origin + '/api/http.php/rest'; } catch (e) { return null; } };
const name = (v) => (v && typeof v === 'object' ? (v.name || v.title || '') : (v || ''));

async function restGet(cfg, path) {
  const base = restBase(cfg);
  if (!base) throw new Error('URL inválida');
  const r = await fetch(base + path, { headers: { 'X-API-Key': cfg.key, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (e) {}
  if (!r.ok || !j || j.error) throw new Error((j && j.error) || `REST respondió ${r.status}`);
  return j;
}

const REST_LIMIT = 200;
const REST_MAX_PAGES = 10;      // 2000 tickets: past that something is off
/**
 * The frontend's shared "seen" marks, { ticketId: last activity seen }, kept
 * by the frontend itself at /seen (same host, same key). A ticket is unread
 * when its last activity is later than that, or it was never seen: the
 * frontend's own rule (isTicketNew). Both are "YYYY-MM-DD HH:MM:SS" UTC, so
 * they compare as strings.
 */
async function getSeen(cfg) {
  try {
    const r = await fetch(new URL(cfg.url).origin + '/seen', { headers: { 'X-API-Key': cfg.key }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) return null;
    const j = await r.json();
    return j && typeof j === 'object' ? j : null;
  } catch (e) { return null; }
}

/** Seen for the whole team, as the frontend does when a ticket is opened. */
async function markSeen(dbId) {
  const cfg = config();
  if (!cfg || !cache) return;
  const t = cache.data.tickets.find(x => x.id === dbId);
  if (!t || !t.activity) return;
  try {
    await fetch(new URL(cfg.url).origin + '/seen', {
      method: 'POST',
      headers: { 'X-API-Key': cfg.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket_id: dbId, seen_at: t.activity }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    t.unread = false;
  } catch (e) { /* the mark is a convenience: the ticket still opened */ }
}

async function loadRest(cfg) {
  const q = (page) => `/tickets?queue=open&scope=work&sort_by=last_activity&sort_dir=desc&limit=${REST_LIMIT}&page=${page}`;
  const seenP = getSeen(cfg);
  const first = await restGet(cfg, q(1));
  const pages = Math.min(Number(first.pages) || 1, REST_MAX_PAGES);
  const more = [];
  for (let p = 2; p <= pages; p++) more.push(restGet(cfg, q(p)));
  const rows = [...(first.data || []), ...(await Promise.all(more)).flatMap(j => j.data || [])];
  const seenMap = await seenP;
  const seen = new Set();
  const tickets = [];
  for (const t of rows) {
    const id = Number(t.id);
    if (!id || seen.has(id)) continue;   // a ticket that moved between two pages
    seen.add(id);
    tickets.push({
      id,
      number: String(t.number || '').replace(/^#/, ''),
      subject: String(t.subject || '').replace(/\s+/g, ' ').trim(),
      from: name(t.user).replace(/\s+/g, ' ').trim(),
      assignee: name(t.assignee).trim(),
      department: name(t.department),
      status: name(t.status),
      overdue: !!Number(t.overdue),
      updated: t.last_activity_at || t.updated || t.created || '',
      activity: t.last_activity_at || '',
      unread: !!(seenMap && t.last_activity_at && (!seenMap[String(id)] || t.last_activity_at > seenMap[String(id)]))
    });
  }
  // Unread first, as the frontend shows them by default; each part keeps the
  // order by last activity.
  const ordered = [...tickets.filter(t => t.unread), ...tickets.filter(t => !t.unread)];
  return { tickets: ordered, total: Number(first.total) || tickets.length, unread: seenMap ? ordered.filter(t => t.unread).length : null,
    source: 'rest', at: new Date().toISOString() };
}

async function load(cfg) {
  try {
    return await loadRest(cfg);
  } catch (e) {
    return loadMcp(cfg);
  }
}

async function loadMcp(cfg, again = 0) {
  // The last page says how many there are; the first read has to ask page 1.
  let pages = lastPages;
  if (!pages) pages = parsePage(await callTool(cfg, 'list_tickets', { queue: 'open', page: 1 })).pages || 1;
  const want = [];
  for (let p = pages; p >= 1 && want.length < PAGES; p--) want.push(p);
  const [lists, alerts, news, admin] = await Promise.all([
    Promise.all(want.map(page => callTool(cfg, 'list_tickets', { queue: 'open', page }).then(parsePage))),
    callTool(cfg, 'monitoring_alerts', {}).catch(() => ''),
    callTool(cfg, 'section_tickets', { seccion: 'boletines' }).catch(() => ''),
    callTool(cfg, 'section_tickets', { seccion: 'administracion' }).catch(() => '')
  ]);
  // The queue grew past a page boundary since last time: read it again.
  const seen = lists[0] && lists[0].pages;
  if (seen && seen !== pages && !again) { lastPages = seen; return loadMcp(cfg, 1); }
  lastPages = pages;
  const skip = new Set([...idsIn(alerts), ...idsIn(news), ...idsIn(admin)]);
  const byId = new Map();
  for (const l of lists) for (const t of l.tickets) if (!skip.has(t.id)) byId.set(t.id, t);
  const tickets = [...byId.values()].sort((a, b) => b.id - a.id);
  return { tickets, total: tickets.length, source: 'mcp', at: new Date().toISOString() };
}

async function openTickets({ fresh = false } = {}) {
  const cfg = config();
  if (!cfg) return { configured: false };
  if (!fresh && cache && Date.now() - cache.at < TTL_MS) return { configured: true, ...cache.data };
  if (!inflight) {
    inflight = load(cfg)
      .then(data => { cache = { at: Date.now(), data }; return data; })
      .finally(() => { inflight = null; });
  }
  return { configured: true, ...(await inflight) };
}

function forget() { cache = null; lastPages = null; detailCache.clear(); }

// Ticket bodies come as the mail's HTML: plain text is what a reader needs.
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function htmlToText(html) {
  return String(html || '')
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return isFinite(n) ? String.fromCodePoint(n) : m; }
      return ENTITIES[e.toLowerCase()] != null ? ENTITIES[e.toLowerCase()] : m;
    })
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * "#999453: Subject\nStatus|…|…|Name<mail>|Assignee\nSLA:…|Created:…\n
 *  ---thread(n)---\n[2026-12-07 18:15:31] Name: <html>…"
 * Returns the header and the messages, newest first.
 */
function parseTicket(text) {
  const s = String(text);
  const head = s.match(/^#(\d+):\s*(.*)$/m);
  const lines = s.split('\n');
  const meta = (lines[1] || '').split('|');
  const created = (s.match(/Created:([^|\n]+)/) || [])[1];
  const body = s.slice(Math.max(0, s.indexOf('---thread')));
  const entries = [];
  const re = /^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\] ([^:\n]+): /gm;
  const marks = [...body.matchAll(re)];
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : body.length;
    const raw = body.slice(m.index + m[0].length, end);
    let t = htmlToText(raw);
    if (t.length > 6000) t = t.slice(0, 6000) + '…';
    entries.push({ at: m[1], who: m[2].trim(), text: t });
  });
  return {
    number: head ? head[1] : '',
    subject: head ? head[2].trim() : '',
    status: (meta[0] || '').trim(),
    from: (meta[3] || '').replace(/<[^>]*>/, '').trim(),
    assignee: (meta[4] || '').trim() === '-' ? '' : (meta[4] || '').trim(),
    created: created ? created.trim() : '',
    entries: entries.reverse()
  };
}

const detailCache = new Map();   // db_id -> { at, data }
async function ticketDetail(dbId) {
  const cfg = config();
  if (!cfg) return null;
  const c = detailCache.get(dbId);
  if (c && Date.now() - c.at < TTL_MS) return c.data;
  const data = parseTicket(await callTool(cfg, 'get_ticket', { db_id: dbId }));
  if (!data.number) throw new Error('No se encontró el ticket');
  detailCache.set(dbId, { at: Date.now(), data });
  if (detailCache.size > 50) detailCache.delete(detailCache.keys().next().value);
  return data;
}

/**
 * Close a ticket (osTicket's own "closed" status, as from its frontend).
 * It leaves the cached list at once, so the panel does not show it again
 * until osTicket says it is open.
 */
async function closeTicket(dbId) {
  const cfg = config();
  if (!cfg) return null;
  const text = await callTool(cfg, 'change_ticket_status', { db_id: dbId, status: 'closed' });
  detailCache.delete(dbId);
  if (cache) cache.data = { ...cache.data, tickets: cache.data.tickets.filter(t => t.id !== dbId) };
  return text;
}

module.exports = { config, openTickets, parsePage, forget, ticketDetail, closeTicket, markSeen, parseTicket, htmlToText };
