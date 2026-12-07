/**
 * osTicket's open tickets for the Tickets panel, read through an osTicket MCP
 * server over HTTP (the same one Claude Code uses). Optional: with no URL and
 * key configured (Ajustes, admin) the panel does not show.
 *
 * The MCP lists the open queue 25 a page, oldest first, and that queue also
 * holds monitoring alerts, newsletters and the admin section (bills from
 * suppliers). The panel wants what has just arrived, so it reads the last
 * pages and leaves out the tickets those sections name. They only name their
 * latest 100 each, which covers the newest pages: the ones read here.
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

async function load(cfg, again = 0) {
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
  if (seen && seen !== pages && !again) { lastPages = seen; return load(cfg, 1); }
  lastPages = pages;
  const skip = new Set([...idsIn(alerts), ...idsIn(news), ...idsIn(admin)]);
  const byId = new Map();
  for (const l of lists) for (const t of l.tickets) if (!skip.has(t.id)) byId.set(t.id, t);
  const tickets = [...byId.values()].sort((a, b) => b.id - a.id);
  return { tickets, total: lists[0] ? lists[0].total : tickets.length, left: skip.size, at: new Date().toISOString() };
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

function forget() { cache = null; lastPages = null; }

module.exports = { config, openTickets, parsePage, forget };
