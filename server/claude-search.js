/**
 * Searching a whole Claude transcript from the conversation view.
 *
 * The view only holds a stretch of the conversation, and transcripts run to
 * more than a gigabyte, nearly all of it tool output. What anyone searches
 * for is in their own messages and Claude's replies: in the largest
 * transcript on hand that is 14,500 entries and under 6 MB of text. So each
 * transcript gets an index of just those, built once, extended with what was
 * appended since on every search, and searched in memory in milliseconds.
 */
const fs = require('fs');
const { parseLine, SKIP_PREFIX } = require('./claude-transcript');

const CHUNK_BYTES = 1024 * 1024;
const MAX_FILES = 8;
const MAX_INDEX_CHARS = 40 * 1000 * 1000;   // all indexes together, text and folded copy
const MAX_HITS = 500;

// The bulk of a transcript is tool output and bookkeeping, recognised on the
// raw bytes of the line's start so it is never decoded or parsed. The test
// says what to skip, not what to keep: the entry's own "type" can sit after
// a long message, and a message typed while Claude works is stored as an
// attachment, so looking for user and assistant entries lost replies.
const HEAD_BYTES = 4096;
const TOOL_RESULT = Buffer.from('"type":"tool_result"');
const TOOL_USE = Buffer.from('"type":"tool_use"');
const TEXT = Buffer.from('"type":"text"');
const THINKING = Buffer.from('"type":"thinking"');
const ATTACHMENT = Buffer.from('"attachment":{');
const QUEUED = Buffer.from('"type":"queued_command"');
// Entries that never carry anything said, when their type comes first.
const NEVER = /^\{"type":"(api-request|api-request-shape|bridge-session|pr-link|session-owner|tools-used|file-history-delta|queue-operation)"/;

function candidate(line) {
  const head = line.subarray(0, HEAD_BYTES);
  if (head.indexOf(TOOL_RESULT) >= 0) return false;
  // A tool call on its own (Claude Code logs one content block per line).
  if (head.indexOf(TOOL_USE) >= 0 && head.indexOf(TEXT) < 0 && head.indexOf(THINKING) < 0) return false;
  // Attachments other than a message typed while Claude works.
  if (head.indexOf(ATTACHMENT) >= 0 && head.indexOf(QUEUED) < 0) return false;
  const start = head.subarray(0, 64).toString('latin1');
  return !SKIP_PREFIX.test(start) && !NEVER.test(start);
}

/**
 * Lowercase without accents, character for character, so a position in the
 * folded text is the same position in the original: "conexion" finds
 * "Conexión". A character whose folded form would change length is kept.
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
function fold(s) {
  return String(s || '').replace(/[A-Z]|[^\x00-\x7f]/g, foldChar);
}

/** The words of a query, folded; every one has to appear. */
function queryWords(q) {
  return fold(q).split(/\s+/).filter(Boolean).slice(0, 12);
}

const indexes = new Map();   // file -> index
let generation = 0;

function newIndex(file) {
  return { file, gen: ++generation, offset: 0, skipping: false, items: [], chars: 0, building: null, used: Date.now() };
}

function indexLine(idx, line, off) {
  if (!line.length || !candidate(line)) return;
  let evs;
  try { evs = parseLine(line.toString('utf8')); } catch (e) { return; }
  for (const ev of evs) {
    if ((ev.kind !== 'prompt' && ev.kind !== 'text') || !ev.text) continue;
    idx.items.push({ off, uuid: ev.uuid, kind: ev.kind, ts: ev.ts, narration: !!ev.narration, text: ev.text, norm: fold(ev.text) });
    idx.chars += ev.text.length * 2;
  }
}

/**
 * Read what was appended since the index last looked, complete lines only.
 * A chunk at a time with a yield in between: a long synchronous read is
 * what used to stall the event loop enough to drop remote desktops.
 */
async function extend(idx) {
  let fh;
  try {
    fh = await fs.promises.open(idx.file, 'r');
    const { size } = await fh.stat();
    if (size < idx.offset) {
      // Rewritten from the start: positions handed out before mean nothing.
      Object.assign(idx, newIndex(idx.file), { building: idx.building });
    }
    let pos = idx.offset;
    let carry = Buffer.alloc(0);
    // Inside a long line already known to be tool output: drop bytes up to
    // its end instead of carrying (and copying) it chunk after chunk.
    let skipping = !!idx.skipping;
    while (pos < size) {
      const len = Math.min(CHUNK_BYTES, size - pos);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      let data = buf.subarray(0, bytesRead);
      let s = 0, nl;
      if (skipping) {
        nl = data.indexOf(10);
        if (nl < 0) { idx.offset = pos; continue; }
        skipping = false;
        s = nl + 1;
      }
      if (carry.length) { data = Buffer.concat([carry, data.subarray(s)]); s = 0; }
      const base = pos - data.length;
      let slice = Date.now();
      while ((nl = data.indexOf(10, s)) >= 0) {
        indexLine(idx, data.subarray(s, nl), base + s);
        s = nl + 1;
        // A chunk dense with replies parses for a while: let the rest of
        // the server in now and then, not only between chunks.
        if (Date.now() - slice > 15) { await new Promise(r => setImmediate(r)); slice = Date.now(); }
      }
      carry = data.subarray(s);
      if (carry.length >= HEAD_BYTES && !candidate(carry)) {
        skipping = true;
        carry = Buffer.alloc(0);
        idx.offset = pos;
      } else {
        idx.offset = pos - carry.length;
      }
      idx.skipping = skipping;
      await new Promise(r => setImmediate(r));
    }
  } finally {
    if (fh) { try { await fh.close(); } catch (e) {} }
  }
}

/** Drop the least recently used indexes beyond the limits, never `keep`. */
function evict(keep) {
  let total = 0;
  for (const idx of indexes.values()) total += idx.chars;
  const byAge = [...indexes.values()].filter(i => i !== keep && !i.building).sort((a, b) => a.used - b.used);
  while ((indexes.size > MAX_FILES || total > MAX_INDEX_CHARS) && byAge.length) {
    const old = byAge.shift();
    indexes.delete(old.file);
    total -= old.chars;
  }
}

/** The index of `file`, brought up to date. One build at a time per file. */
async function indexFor(file) {
  let idx = indexes.get(file);
  if (!idx) { idx = newIndex(file); indexes.set(file, idx); }
  idx.used = Date.now();
  while (idx.building) await idx.building;
  idx.building = extend(idx).finally(() => { idx.building = null; });
  await idx.building;
  evict(idx);
  return idx;
}

/**
 * Entries holding every word of `q`, newest first, at most MAX_HITS. `pos`
 * is the entry's place in the index, for context(); `gen` changes when the
 * index is rebuilt and old positions stop being valid.
 */
async function search(file, q) {
  const idx = await indexFor(file);
  const words = queryWords(q);
  const hits = [];
  let count = 0;
  if (words.length) {
    for (let i = idx.items.length - 1; i >= 0; i--) {
      const it = idx.items[i];
      if (!words.every(w => it.norm.includes(w))) continue;
      count++;
      if (hits.length < MAX_HITS) hits.push({ pos: i, uuid: it.uuid, kind: it.kind, ts: it.ts });
    }
  }
  return { file, gen: idx.gen, entries: idx.items.length, count, hits, words };
}

/**
 * The messages and replies around entry `pos`: what the view shows for a
 * result further back than what it has loaded.
 */
async function context(file, gen, pos, before = 12, after = 12) {
  const idx = await indexFor(file);
  if (idx.gen !== gen || !(pos >= 0) || pos >= idx.items.length) return null;
  const from = Math.max(0, pos - Math.max(0, Math.min(200, before)));
  const to = Math.min(idx.items.length, pos + 1 + Math.max(0, Math.min(200, after)));
  const items = idx.items.slice(from, to).map((it, k) => ({
    pos: from + k, uuid: it.uuid, kind: it.kind, ts: it.ts, narration: it.narration, text: it.text
  }));
  return { file, gen, from, to, entries: idx.items.length, items };
}

module.exports = { search, context, fold, queryWords, candidate, _indexes: indexes };
