/**
 * Claude Code transcript reader.
 *
 * Claude Code appends every session to ~/.claude/projects/<cwd-slug>/<uuid>.jsonl
 * as structured JSON lines. This module turns those lines into render-ready
 * events for the chat view, and tails a live file for new ones.
 *
 * Transcripts reach hundreds of MB, so we never read a whole file: we seek from
 * the end and drop the partial first line.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

// Bookkeeping lines the chat view has no use for (they were >60% of the file).
const NOISE_TYPES = new Set([
  'attachment', 'file-history-snapshot', 'mode', 'permission-mode',
  'last-prompt', 'atis-latch', 'summary', 'system'
]);

const MAX_TEXT = 4000;      // per rendered block of tool output
// What Claude says and what you asked are never cut: a reply that lost its
// last line ("¿Envío el mensaje…?") is worse than a long one.
const MAX_MESSAGE = 200000;
// Big tool outputs (WebFetch/Read) make lines huge, so a small window shows
// very few turns. 2 MB lands on a useful number of them.
const TAIL_BYTES = 2 * 1024 * 1024;

function clip(s, max = MAX_TEXT) {
  if (typeof s !== 'string') return { text: '', truncated: false };
  if (s.length <= max) return { text: s, truncated: false };
  return { text: s.slice(0, max), truncated: true, fullLength: s.length };
}

/** Shape a raw toolUseResult into something the UI can render directly. */
function normalizeResult(r) {
  if (r == null) return null;
  // Saying no to a tool call, or to AskUserQuestion's "chat about this",
  // comes back as a long English instruction meant for Claude.
  if (typeof r === 'string' && /^(Error: )?The user doesn't want to proceed with this tool use|^User rejected tool use/.test(r)) {
    return { type: 'declined', clarify: /wants to clarify these questions/.test(r) };
  }
  if (typeof r === 'string') return { type: 'generic', ...clip(r) };

  // AskUserQuestion answered: { questions, answers: { question: label(s) } }.
  if (r.answers && typeof r.answers === 'object' && Array.isArray(r.questions)) {
    const answers = {};
    for (const [q, a] of Object.entries(r.answers)) answers[q] = clip(String(a), 600).text;
    return { type: 'answers', answers };
  }

  if (r.structuredPatch) {
    return {
      type: 'edit',
      filePath: r.filePath,
      replaceAll: !!r.replaceAll,
      // Hunks already carry +/-/space prefixes — render as a unified diff.
      patch: (r.structuredPatch || []).map(h => ({
        oldStart: h.oldStart, oldLines: h.oldLines,
        newStart: h.newStart, newLines: h.newLines,
        lines: (h.lines || []).slice(0, 200)
      }))
    };
  }
  if (typeof r.stdout === 'string' || typeof r.stderr === 'string') {
    return {
      type: 'bash',
      stdout: clip(r.stdout || ''),
      stderr: clip(r.stderr || ''),
      interrupted: !!r.interrupted
    };
  }
  if (r.file && r.file.filePath) {
    return {
      type: 'read',
      filePath: r.file.filePath,
      numLines: r.file.numLines,
      totalLines: r.file.totalLines
    };
  }
  if (r.url) {
    return { type: 'web', url: r.url, code: r.code, bytes: r.bytes };
  }
  if (r.query) {
    return { type: 'search', query: r.query, count: r.searchCount };
  }
  if (r.commandName) {
    return { type: 'command', name: r.commandName, ok: r.success !== false };
  }
  return { type: 'generic', ...clip(JSON.stringify(r)) };
}

/**
 * Turn one JSONL line into zero or more render events.
 * Returns an array (an assistant turn holds several content blocks).
 */
function parseLine(line) {
  let o;
  try { o = JSON.parse(line); } catch (e) { return []; }
  if (!o || typeof o !== 'object') return [];
  if (o.type === 'ai-title') return [{ kind: 'title', text: o.title || o.aiTitle || '' }];
  // The end of a turn is the one system line worth keeping: it is what
  // tells "Claude is busy" from "Claude finished and is waiting for you".
  // An away_summary is only written once Claude has gone idle, so it ends a
  // turn as surely as turn_duration does.
  // Claude Code 2.1.289 stopped writing turn_duration for most turns; what
  // it writes at every Stop is stop_hook_summary. Older files carry both at
  // the same instant, which the status tracker folds into one.
  if (o.type === 'system') {
    if (o.subtype === 'turn_duration') return [{ kind: 'turn', ts: o.timestamp, uuid: o.uuid }];
    if (o.subtype === 'stop_hook_summary') return [{ kind: 'turn', ts: o.timestamp, uuid: o.uuid, reason: 'stop' }];
    if (o.subtype === 'away_summary') return [{ kind: 'turn', ts: o.timestamp, uuid: o.uuid, reason: 'away' }];
    return [];
  }
  const base = {
    uuid: o.uuid,
    ts: o.timestamp,
    sidechain: !!o.isSidechain    // subagent thread
  };

  // Until Claude takes it, a message typed while it works only exists as a
  // queue line: enqueue, then dequeue (taken when the turn ends), remove
  // (taken mid-turn, or edited away) or popAll (pulled back into the input).
  // The view keeps the list of those still waiting.
  if (o.type === 'queue-operation') {
    return [{ kind: 'queue', op: o.operation, text: typeof o.content === 'string' ? o.content : '', ts: o.timestamp }];
  }

  // What you type while Claude is working is not logged as a user line:
  // Claude Code queues it and hands it to Claude mid-turn as an attachment
  // (queued_command, commandMode "prompt"), and it never shows up again as
  // a prompt. It is still something you said. A background task finishing
  // mid-turn arrives the same way, with commandMode "task-notification".
  if (o.type === 'attachment') {
    const a = o.attachment || {};
    if (a.type !== 'queued_command') return [];
    const p = typeof a.prompt === 'string' ? a.prompt
      : Array.isArray(a.prompt) ? a.prompt.filter(b => b && b.type === 'text').map(b => b.text).join('\n') : '';
    if (!p.trim()) return [];
    if (a.commandMode === 'prompt') return [{ ...base, kind: 'prompt', midTurn: true, ...clip(p, MAX_MESSAGE) }];
    if (a.commandMode === 'task-notification') {
      const m = p.match(/<summary>([\s\S]*?)<\/summary>/);
      return [{ ...base, kind: 'note', text: clip(m ? m[1].trim() : 'Tarea en segundo plano terminada', 200).text }];
    }
    return [];
  }
  if (NOISE_TYPES.has(o.type)) return [];

  if (o.type === 'user') {
    const c = o.message && o.message.content;
    // A user line is either a real prompt or the carrier of a tool result.
    if (o.toolUseResult) {
      const toolId = Array.isArray(c)
        ? (c.find(b => b && b.type === 'tool_result') || {}).tool_use_id
        : undefined;
      const res = normalizeResult(o.toolUseResult);
      return res ? [{ ...base, kind: 'result', toolId, result: res }] : [];
    }
    // Pressing Esc lands as a user line "[Request interrupted by user…]":
    // not a prompt, and the turn is over with no turn_duration to say so.
    if (typeof c === 'string' && /^\[Request interrupted/.test(c)) return [{ ...base, kind: 'turn', reason: 'interrupted' }];
    // When the context fills up, Claude Code replaces the history with a
    // summary and logs it as a user line ("This session is being continued
    // from a previous conversation…", isCompactSummary). Nobody typed those
    // 15-30 KB and Claude was told not to react to them: a marker is all the
    // thread needs. It must not start a turn either, so it is not a prompt.
    if (o.isCompactSummary || (typeof c === 'string' && /^This session is being continued from a previous conversation/.test(c))) {
      return [{ ...base, kind: 'note', text: 'Contexto resumido: la conversación sigue desde un resumen de lo anterior' }];
    }
    // A slash command run locally (/advisor, /clear…) is logged as user
    // lines wrapped in <command-name>, <local-command-stdout> and a caveat.
    // Claude never sees them, so they start no turn; keep only the command
    // itself as a note for the thread.
    if (o.isMeta) return [];
    if (typeof c === 'string' && /^<(local-command|command-name)/.test(c)) {
      const m = c.match(/<command-name>([^<]*)<\/command-name>/);
      return m ? [{ ...base, kind: 'note', text: m[1].trim() }] : [];
    }
    // A background task that finished is reported to Claude as a user line
    // wrapped in <task-notification>. Nobody typed it: show it as a note
    // carrying the task's summary, not as a prompt.
    if (typeof c === 'string' && /^\s*<task-notification>/.test(c)) {
      const m = c.match(/<summary>([\s\S]*?)<\/summary>/);
      const what = m ? m[1].trim() : 'Tarea en segundo plano terminada';
      return [{ ...base, kind: 'note', text: clip(what, 200).text }];
    }
    // A message from another Claude session arrives as a user line: a
    // framing sentence, a <teammate-message> whose body is JSON or prose,
    // and a paragraph of harness warnings. Keep who said it and what.
    if (typeof c === 'string' && /^\s*Another Claude session sent a message:/.test(c)) {
      const m = c.match(/<teammate-message([^>]*)>([\s\S]*?)<\/teammate-message>/);
      const attrs = m ? m[1] : '';
      const attr = (k) => { const a = attrs.match(new RegExp(k + '="([^"]*)"')); return a ? a[1] : ''; };
      let from = attr('teammate_id'), summary = attr('summary'), text = m ? m[2].trim() : c;
      if (/^\s*\{/.test(text)) {
        try {
          const j = JSON.parse(text);
          from = j.from || from;
          summary = j.summary || summary;
          text = j.result || j.message || j.text || (j.type ? `(${j.type})` : text);
        } catch (e) { /* prose after all */ }
      }
      return [{ ...base, kind: 'peer', from: from || 'otra sesión', summary: clip(summary, 300).text, ...clip(String(text), MAX_MESSAGE) }];
    }
    // Reminders the harness injects for Claude's eyes only.
    if (typeof c === 'string' && /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(c)) return [];
    if (typeof c === 'string') return [{ ...base, kind: 'prompt', ...clip(c, MAX_MESSAGE) }];
    if (Array.isArray(c)) {
      const txt = c.filter(b => b && b.type === 'text').map(b => b.text).join('\n');
      if (txt) return [{ ...base, kind: 'prompt', ...clip(txt, MAX_MESSAGE) }];
    }
    return [];
  }

  if (o.type === 'assistant') {
    const blocks = (o.message && o.message.content) || [];
    const out = [];
    for (const b of blocks) {
      if (!b) continue;
      if (b.type === 'text' && b.text) out.push({ ...base, kind: 'text', ...clip(b.text, MAX_MESSAGE) });
      else if (b.type === 'thinking' && b.thinking) {
        // Newer models narrate their progress ("Pasan los tests. Ahora el
        // panel…") in a thinking block that Claude Code prints like a reply.
        // Real thinking arrives with its text blanked and seconds of duration;
        // narration keeps its text and takes a few milliseconds. Show it.
        const narration = typeof o.thinkingDurationMs === 'number' && o.thinkingDurationMs < 100;
        if (narration) out.push({ ...base, kind: 'text', narration: true, ...clip(b.thinking, MAX_MESSAGE) });
        else out.push({ ...base, kind: 'thinking', ...clip(b.thinking) });
      }
      else if (b.type === 'tool_use') {
        out.push({
          ...base, kind: 'tool', toolId: b.id, name: b.name,
          input: clipInput(b.name, b.input || {})
        });
      }
    }
    return out;
  }
  return [];
}

/** Keep the few input fields worth showing; clip anything long. */
function clipInput(name, input) {
  const pick = {};
  for (const k of ['command', 'description', 'file_path', 'path', 'pattern', 'query', 'url', 'prompt', 'subagent_type']) {
    if (typeof input[k] === 'string') pick[k] = clip(input[k], 600).text;
  }
  // Write/Edit bodies are shown via the result diff, not the raw input.
  if (name === 'Write' && typeof input.content === 'string') pick._bytes = input.content.length;

  // These block on a human answering in the TUI, so surface enough for the chat
  // view to show what is being asked while it sends you to the terminal.
  if (name === 'AskUserQuestion' && Array.isArray(input.questions) && input.questions[0]) {
    const q = input.questions[0];
    pick.question = clip(q.question || '', 400).text;
    pick.header = q.header || '';
    pick.multiSelect = !!q.multiSelect;
    pick.questionCount = input.questions.length;
    pick.options = (q.options || []).slice(0, 10).map(opt => ({
      label: clip(opt.label || '', 120).text,
      description: clip(opt.description || '', 300).text
    }));
    // All of them, for the card that stays in the thread once answered.
    pick.questions = input.questions.slice(0, 4).map(qq => ({
      question: clip(qq.question || '', 400).text,
      header: qq.header || '',
      multiSelect: !!qq.multiSelect,
      options: (qq.options || []).slice(0, 10).map(opt => clip(opt.label || '', 120).text),
      // Kept apart from `options` (plain labels, which the answered card reads)
      // for the picker in the chat view, which shows every step.
      details: (qq.options || []).slice(0, 10).map(opt => clip(opt.description || '', 300).text)
    }));
  }
  if (name === 'ExitPlanMode' && typeof input.plan === 'string') {
    pick.plan = clip(input.plan, 1200).text;
  }
  return pick;
}

// How much history the chat view gets at once. A fixed 2 MB tail held
// minutes of a busy session: most of the bytes are bookkeeping it never
// shows (file-history snapshots, hook logs, request blobs). So read back in
// chunks until there is enough to show, within a hard cap per request.
const CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const WANT_ITEMS = 300;      // messages, replies and tool calls
const WANT_PROMPTS = 30;     // or this many of your own messages

// Lines that are pure bookkeeping, recognised without parsing them: a
// file-history snapshot alone can be hundreds of KB.
const SKIP_PREFIX = /^\{"type":"(file-history-snapshot|api-request-blob|last-prompt|permission-mode|mode|atis-latch|agent-name|frame-link|cost-state|artifact-[a-z-]+)"/;

const visible = (ev) => ev.kind !== 'result' && ev.kind !== 'turn' && ev.kind !== 'title' && ev.kind !== 'queue';

/**
 * Parse the transcript backwards from byte `end` (default: its end) until
 * WANT_ITEMS visible events or WANT_PROMPTS prompts, MAX_SCAN_BYTES or the
 * start of the file. `start` is where the first parsed line begins: pass it
 * back as `end` to get the stretch before. `more` says whether there is one.
 * Asynchronous, chunk by chunk: reading 10-15 MB in one go held the event
 * loop for ~300 ms, the kind of stall that dropped RDP before.
 */
async function readBefore(file, end, { wantItems = WANT_ITEMS, wantPrompts = WANT_PROMPTS, maxBytes = MAX_SCAN_BYTES } = {}) {
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    const st = await fh.stat();
    if (end == null || end > st.size) end = st.size;
    let pos = end, start = end, carry = Buffer.alloc(0), scanned = 0, items = 0, prompts = 0;
    const rounds = [];
    while (pos > 0 && scanned < maxBytes && items < wantItems && prompts < wantPrompts) {
      const len = Math.min(CHUNK_BYTES, pos);
      pos -= len; scanned += len;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, pos);
      let data = carry.length ? Buffer.concat([buf, carry]) : buf;
      if (pos > 0) {
        // The first line may have started in the chunk before: keep it for
        // the next round.
        const nl = data.indexOf(10);
        if (nl < 0) { carry = data; continue; }
        carry = data.subarray(0, nl);
        data = data.subarray(nl + 1);
        start = pos + nl + 1;
      } else {
        carry = Buffer.alloc(0);
        start = 0;
      }
      const events = [];
      for (const line of data.toString('utf8').split('\n')) {
        if (!line.trim() || SKIP_PREFIX.test(line)) continue;
        for (const ev of parseLine(line)) {
          events.push(ev);
          if (visible(ev)) items++;
          if (ev.kind === 'prompt') prompts++;
        }
      }
      rounds.unshift(events);
      await new Promise(r => setImmediate(r));
    }
    return { events: [].concat(...rounds), size: st.size, start, more: start > 0 };
  } catch (e) {
    return { events: [], size: 0, start: 0, more: false, error: e.message };
  } finally {
    if (fh) { try { await fh.close(); } catch (e) {} }
  }
}

/** The recent end of a transcript, parsed (a promise); see readBefore. */
function readTail(file) {
  return readBefore(file, null);
}

/**
 * The last TAIL_BYTES, parsed synchronously: enough for the status tracker,
 * which only needs to know how the latest turn stands.
 */
function readTailSync(file, maxBytes = TAIL_BYTES) {
  let fd;
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    if (len <= 0) return { events: [], size: st.size };
    const buf = Buffer.alloc(len);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, len, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');   // drop the partial first line
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const events = [];
    for (const line of text.split('\n')) {
      if (line.trim() && !SKIP_PREFIX.test(line)) events.push(...parseLine(line));
    }
    return { events, size: st.size };
  } catch (e) {
    return { events: [], size: 0, error: e.message };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) {} }
  }
}

/** Claude Code's directory name for a cwd (every separator becomes a dash). */
function slugForCwd(cwd) {
  return String(cwd || '').replace(/[/.]/g, '-');
}

/**
 * Best-effort lookup when no hook has registered the session: newest .jsonl in
 * the slug dir, validated against the cwd recorded inside the file.
 */
function findTranscriptByCwd(cwd, exclude) {
  const dir = path.join(PROJECTS_DIR, slugForCwd(cwd));
  try {
    const files = fs.readdirSync(dir)
      .filter(f => f.endsWith('.jsonl'))
      // Transcripts another pane has claimed are not candidates: two Claude
      // sessions in one directory must each keep their own.
      .filter(f => !(exclude && exclude.has(path.join(dir, f))))
      .map(f => {
        const p = path.join(dir, f);
        return { p, mtime: fs.statSync(p).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return files.length ? files[0].p : null;
  } catch (e) {
    return null;
  }
}

module.exports = { parseLine, readTail, readTailSync, readBefore, slugForCwd, findTranscriptByCwd, PROJECTS_DIR, TAIL_BYTES, SKIP_PREFIX };
