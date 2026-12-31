import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo, memo } from 'react';
import { Box, Typography, IconButton, TextField, CircularProgress } from '@mui/material';
import { eventFiles, carriesFiles, uploadFiles } from '../utils/pasteFiles';
import { loadThread, saveThread, outboxFor, onOutbox, outboxAdd, outboxUpdate, outboxRemove, newMessageId, postMessage } from '../utils/localCache';
import { pathCandidates, resolvePaths, openPath } from '../utils/filePaths';
import {
  ExpandMore as ExpandMoreIcon,
  ChevronRight as ChevronRightIcon,
  ViewList as ListIcon,
  Terminal as TerminalIcon,
  Edit as EditIcon,
  Description as FileIcon,
  Language as WebIcon,
  Search as SearchIcon,
  Build as ToolIcon,
  Send as SendIcon,
  Mic as MicIcon,
  Stop as StopIcon,
  VolumeUp as VolumeUpIcon,
  PlayArrow as PlayArrowIcon,
  Pause as PauseIcon,
  Replay10 as Replay10Icon,
  Undo as UndoIcon,
  ConfirmationNumber as TicketIcon,
  MenuBook as ReadIcon,
  ChevronLeft as PrevIcon,
  Forward10 as Forward10Icon,
  ContentCopy as CopyIcon,
  Check as CheckIcon,
  KeyboardArrowUp as ArrowUpIcon,
  KeyboardArrowDown as ArrowDownIcon,
  Close as CloseIcon,
  RecordVoiceOver as VoiceModeIcon,
  RateReview as ReviewIcon,
  Schedule as ClockIcon
} from '@mui/icons-material';

// Touch devices have no hover, so the copy buttons stay visible there.
const TOUCH = typeof navigator !== 'undefined' &&
  /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch (e) {}
  // Older WebViews and plain http: a hidden textarea and execCommand.
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (e) { return false; }
}

/** One small copy button that turns into a check for a moment once it copied. */
function CopyButton({ text, title = 'Copiar', sx }) {
  const [done, setDone] = useState(false);
  return (
    <IconButton
      size="small"
      className="copy-btn"
      title={done ? 'Copiado' : title}
      onClick={async (e) => {
        e.stopPropagation();
        if (await copyText(text)) { setDone(true); setTimeout(() => setDone(false), 1200); }
      }}
      sx={{ padding: '2px', color: done ? '#00aa55' : '#666', '&:hover': { color: done ? '#00aa55' : '#ddd' }, ...sx }}
    >
      {done ? <CheckIcon sx={{ fontSize: 13 }} /> : <CopyIcon sx={{ fontSize: 13 }} />}
    </IconButton>
  );
}
import { useSocket } from '../utils/SocketContext';
import { toSpeech, speak, stopSpeaking, speechSupported, silentLoopUri, fetchSpeechUrl, speechChunks, repliesToRead } from '../utils/speech';
import { fold, queryWords, rangesIn, setHighlight, hitLabel } from '../utils/chatSearch';
import { VoiceTickets } from './TicketView';

/**
 * Rich view of the Claude Code session running in a terminal.
 *
 * Reads the structured transcript the server tails (no terminal scraping), so
 * it can show real diffs and collapsible tool calls. Read-only: input still
 * goes through the terminal.
 */

/* ---------- tiny markdown renderer (builds React nodes, never raw HTML) ---------- */

// A file Claude mentions ("Armé el PDF: /tmp/…/Factura 1344.pdf") opens with a
// click. Whether "Chile.pdf. Tiene 4 páginas" ends at .pdf is the server's
// call (which reading is a file), so the links appear once it answers.
function PathText({ text }) {
  const [found, setFound] = useState(null);
  useEffect(() => {
    let alive = true;
    resolvePaths(text).then(f => { if (alive) setFound(f); }, () => {});
    return () => { alive = false; };
  }, [text]);
  if (!found || !found.length) return text;
  const out = [];
  let last = 0;
  found.forEach((f, i) => {
    if (f.start > last) out.push(text.slice(last, f.start));
    out.push(<a key={i} href="#" title="Abrir archivo" onClick={(e) => { e.preventDefault(); openPath(f.path); }}
      style={{ color: '#4da6ff', wordBreak: 'break-all', cursor: 'pointer' }}>{f.path}</a>);
    last = f.end;
  });
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}

const linkifyPaths = (text, key) => (pathCandidates(text).length ? <PathText key={key} text={text} /> : text);

// Addresses inside code stay clickable: Claude often fences a link it wants
// you to open (a login URL, a dashboard), and the terminal makes those
// clickable too. Everything else in the code is left as plain text.
function linkifyCode(text, keyBase) {
  const out = [];
  const re = /https?:\/\/[^\s<>"'`]+/g;
  let last = 0, m, i = 0;
  while ((m = re.exec(text)) !== null) {
    const url = m[0].replace(/[.,;:!?)\]]+$/, '');
    if (m.index > last) out.push(linkifyPaths(text.slice(last, m.index), `${keyBase}-p${i}`));
    out.push(<a key={`${keyBase}-u${i++}`} href={url} target="_blank" rel="noreferrer" style={{ color: '#4da6ff', wordBreak: 'break-all' }}>{url}</a>);
    last = m.index + url.length;
    re.lastIndex = last;
  }
  if (!out.length) return linkifyPaths(text, `${keyBase}-p`);
  if (last < text.length) out.push(linkifyPaths(text.slice(last), `${keyBase}-pz`));
  return out;
}

function inline(text, keyBase) {
  // Code first so emphasis inside a span of code is left alone.
  const out = [];
  // A bare https:// address is a link too: the terminal makes those
  // clickable, and a reply that cites a page should not lose that here.
  const re = /(`[^`]+`|\[[^\]]+\]\([^)\s]+\)|https?:\/\/[^\s<>"'`\]\)]+|\*\*\*[^*]+\*\*\*|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*)/g;
  let last = 0, m, i = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(linkifyPaths(text.slice(last, m.index), `${keyBase}-t${i}`));
    const t = m[0];
    const k = `${keyBase}-i${i++}`;
    if (t.startsWith('`')) {
      out.push(<code key={k} style={{ background: '#222', padding: '1px 4px', borderRadius: 3, fontFamily: '"Fira Code", monospace', fontSize: '0.92em', color: '#7ddc7d' }}>{linkifyCode(t.slice(1, -1), k)}</code>);
    } else if (/^https?:\/\//.test(t)) {
      // Trailing punctuation belongs to the sentence, not the address.
      const mm = t.match(/^(.*?)([.,;:!?]*)$/);
      out.push(<a key={k} href={mm[1]} target="_blank" rel="noreferrer" style={{ color: '#4da6ff', wordBreak: 'break-all' }}>{mm[1]}</a>);
      if (mm[2]) out.push(mm[2]);
    } else if (t.startsWith('[')) {
      const cut = t.indexOf('](');
      const label = t.slice(1, cut), href = t.slice(cut + 2, -1);
      out.push(<a key={k} href={href} target="_blank" rel="noreferrer" style={{ color: '#4da6ff' }}>{label}</a>);
    // Emphasis can hold a link, code or a path ("**https://…/mcp**"): its
    // text goes through inline() again instead of being shown as is.
    } else if (t.startsWith('***')) {
      out.push(<strong key={k}><em>{inline(t.slice(3, -3), k)}</em></strong>);
    } else if (t.startsWith('**')) {
      out.push(<strong key={k}>{inline(t.slice(2, -2), k)}</strong>);
    } else if (t.startsWith('~~')) {
      out.push(<span key={k} style={{ textDecoration: 'line-through', opacity: 0.7 }}>{inline(t.slice(2, -2), k)}</span>);
    } else {
      out.push(<em key={k}>{inline(t.slice(1, -1), k)}</em>);
    }
    last = m.index + t.length;
  }
  if (last < text.length) out.push(linkifyPaths(text.slice(last), `${keyBase}-tz`));
  return out;
}

// The browser default scrollbar is light and breaks the dark UI, and muxterm
// styles them per component rather than globally.
const darkScroll = {
  scrollbarWidth: 'auto',
  scrollbarColor: '#3a3a3a transparent',
  '&::-webkit-scrollbar': { width: '12px', height: '12px' },
  '&::-webkit-scrollbar-track': { backgroundColor: 'transparent' },
  '&::-webkit-scrollbar-thumb': {
    backgroundColor: '#3a3a3a', borderRadius: '6px',
    '&:hover': { backgroundColor: '#4d4d4d' }
  },
  '&::-webkit-scrollbar-corner': { backgroundColor: 'transparent' }
};

const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
const isTableSep = (l) => /^\s*\|[\s:|-]+\|\s*$/.test(l);
const splitRow = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());

// Claude Code wraps what you paste in <pasted_content id="…">…</pasted_content>
// (sometimes with the slash escaped) and that wrapper lands in the transcript.
// How many items the thread keeps. History arrives in stretches of ~300
// and "Cargar anteriores" adds more, so this only guards a tab left open
// for days.
const MAX_THREAD = 4000;
const evKey = (e) => `${e.uuid}|${e.kind}|${e.toolId || ''}`;

/**
 * Fold transcript events into `next` (mutated and returned): results join
 * their tool call, turns leave only interruptions, repeats are skipped (a
 * reconnect re-sends the backlog). A result whose call is not in the thread
 * waits in `orphans`, for when "Cargar anteriores" brings the call in.
 */
function foldEvents(next, incoming, orphans, onTitle) {
  const seen = new Set();
  const uuids = new Set();
  const toolAt = new Map();
  next.forEach((e, i) => {
    if (e.uuid) { seen.add(evKey(e)); uuids.add(e.uuid); }
    if (e.kind === 'tool' && e.toolId) toolAt.set(e.toolId, i);
  });
  for (const ev of incoming) {
    if (ev.kind === 'queue') continue;  // foldQueue's business
    if (ev.kind === 'title') { if (onTitle) onTitle(ev.text); continue; }
    if (ev.kind === 'turn') {           // bookkeeping for the status tracker…
      // …except an interruption, which is worth a line in the thread.
      if (ev.reason === 'interrupted' && !(ev.uuid && uuids.has(ev.uuid))) {
        next.push({ ...ev, kind: 'note', text: 'Interrumpido' });
        if (ev.uuid) uuids.add(ev.uuid);
      }
      continue;
    }
    if (ev.kind === 'result') {
      const i = toolAt.get(ev.toolId);
      if (i !== undefined) next[i] = { ...next[i], result: ev.result };
      else if (orphans && ev.toolId) orphans.set(ev.toolId, ev.result);
      continue;
    }
    if (ev.uuid && seen.has(evKey(ev))) continue;
    let item = ev;
    if (ev.kind === 'tool' && ev.toolId) {
      if (orphans && orphans.has(ev.toolId)) { item = { ...ev, result: orphans.get(ev.toolId) }; orphans.delete(ev.toolId); }
      toolAt.set(ev.toolId, next.length);
    }
    next.push(item);
    if (ev.uuid) { seen.add(evKey(ev)); uuids.add(ev.uuid); }
  }
  return next;
}

// Background tasks, other sessions and agents queue messages too: not yours.
const NOT_TYPED = /^\s*(<(task-notification|cross-session-message|agent-message|observed_from_primary_session)\b|\[Cross-session )/;

/**
 * Messages waiting in Claude's queue, from the transcript's queue lines.
 * The log is not perfectly paired (Claude closed with something queued
 * leaves it there for good), so a new turn wipes the list: by the time a
 * turn starts, Claude has taken everything that was waiting.
 */
function foldQueue(pending, incoming) {
  let q = pending;
  for (const ev of incoming) {
    if (ev.sidechain) continue;
    if (ev.kind === 'queue') {
      // Every enqueue goes in, shown or not: dequeue takes the first one.
      if (ev.op === 'enqueue') q = [...q, { text: ev.text || '', ts: ev.ts }];
      else if (ev.op === 'dequeue') q = q.slice(1);
      else if (ev.op === 'remove') { const i = q.findIndex(e => e.text === ev.text); if (i >= 0) q = [...q.slice(0, i), ...q.slice(i + 1)]; }
      else if (ev.op === 'popAll') q = [];
    } else if (ev.kind === 'prompt' && !ev.midTurn && q.length) q = [];
  }
  return q;
}
const shownQueue = (q) => q.filter(e => e.text.trim() && !NOT_TYPED.test(e.text));

// Split a prompt into typed and pasted parts so the tags never show.
function splitPasted(text) {
  const src = String(text || '');
  const re = /<\\?pasted_content[^>]*>([\s\S]*?)<\\?\/?\\?pasted_content[^>]*>/g;
  const parts = [];
  let last = 0, m;
  while ((m = re.exec(src))) {
    if (m.index > last) parts.push({ text: src.slice(last, m.index) });
    parts.push({ text: m[1].trim(), pasted: true });
    last = m.index + m[0].length;
  }
  if (last < src.length) parts.push({ text: src.slice(last) });
  return parts.filter(p => p.text.trim());
}

// Claude Code's line above its input box, in Spanish: while working only the
// elapsed time is useful ("1m 52s"); once done, "Worked for 1m 31s · done
// 12:09 a. m. · 1 shell still running" reads "Trabajó 1m 31s · terminó
// 12:09 a. m. · 1 shell sigue corriendo". Parts it does not know stay as they are.
function activityEs(text, working) {
  if (!text) return '';
  if (working) {
    const m = text.match(/\(((?:\d+[hm]\s*)*\d+s)/);
    return m ? m[1] : '';
  }
  const plural = (n, one, many) => (n === '1' ? one : many);
  return text.split(' · ').map(part => part
    .replace(/^[A-Z][a-z]+ for (.+)$/, 'Trabajó $1')
    .replace(/^done (.+)$/, 'terminó $1')
    .replace(/^(\d+) shells? still running$/, (m, n) => `${n} ${plural(n, 'shell sigue', 'shells siguen')} corriendo`)
    .replace(/^(\d+) (?:agents?|tasks?) still running$/, (m, n) => `${n} ${plural(n, 'agente sigue', 'agentes siguen')} corriendo`)
  ).join(' · ');
}

function MiniMarkdown({ text }) {
  const nodes = [];
  const lines = String(text || '').split('\n');
  let i = 0, key = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith('```')) {                       // fenced code
      const lang = line.slice(3).trim();
      const body = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) body.push(lines[i++]);
      i++;
      const code = body.join('\n');
      nodes.push(
        <Box key={`k${key++}`} sx={{ position: 'relative', m: '6px 0', '&:hover .copy-btn': { opacity: 1 } }}>
          <Box component="pre" sx={{
            m: 0, p: 1, backgroundColor: '#0d0d0d', border: '1px solid #262626',
            borderRadius: 1, overflow: 'auto', fontSize: '12px', lineHeight: 1.5,
            fontFamily: '"Fira Code", monospace', color: '#d4d4d4', ...darkScroll
          }}>
            {lang && <Box component="span" sx={{ color: '#666', fontSize: '10px', display: 'block', mb: 0.5 }}>{lang}</Box>}
            {linkifyCode(code, `c${key}`)}
          </Box>
          <CopyButton text={code} title="Copiar código" sx={{
            position: 'absolute', top: 4, right: 4, opacity: TOUCH ? 1 : 0, transition: 'opacity 0.1s',
            backgroundColor: 'rgba(13,13,13,0.85)', '&:hover': { backgroundColor: 'rgba(13,13,13,0.85)', color: '#ddd' }
          }} />
        </Box>
      );
      continue;
    }

    // Table: a row of pipes followed by the |---|---| separator.
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) rows.push(splitRow(lines[i++]));
      nodes.push(
        <Box key={`k${key++}`} sx={{ overflowX: 'auto', my: 0.75, ...darkScroll }}>
          <Box component="table" sx={{ borderCollapse: 'collapse', fontSize: '12px', width: '100%' }}>
            <thead>
              <tr>{head.map((c, ci) => (
                <Box component="th" key={ci} sx={{
                  border: '1px solid #2e2e2e', px: 1, py: 0.5, textAlign: 'left',
                  color: '#eee', backgroundColor: '#161616', fontWeight: 700, whiteSpace: 'nowrap'
                }}>{inline(c, `th${key}-${ci}`)}</Box>
              ))}</tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>{r.map((c, ci) => (
                  <Box component="td" key={ci} sx={{
                    border: '1px solid #2e2e2e', px: 1, py: 0.5, color: '#ccc', verticalAlign: 'top'
                  }}>{inline(c, `td${key}-${ri}-${ci}`)}</Box>
                ))}</tr>
              ))}
            </tbody>
          </Box>
        </Box>
      );
      continue;
    }

    // Blockquote — how drafts and previews are usually shown.
    if (/^\s*>\s?/.test(line)) {
      const body = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        body.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      nodes.push(
        <Box key={`k${key++}`} sx={{
          borderLeft: '3px solid #555', pl: 1.25, my: 0.75, py: 0.5,
          backgroundColor: 'rgba(255,255,255,0.03)', borderRadius: '0 3px 3px 0'
        }}>
          <MiniMarkdown text={body.join('\n')} />
        </Box>
      );
      continue;
    }

    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {    // horizontal rule
      nodes.push(<Box key={`k${key++}`} sx={{ borderTop: '1px solid #2e2e2e', my: 1 }} />);
      i++; continue;
    }

    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const size = Math.max(11, 16 - h[1].length);
      nodes.push(<Typography key={`k${key++}`} sx={{ fontWeight: 700, fontSize: `${size}px`, mt: 1, mb: 0.5, color: '#eee' }}>{inline(h[2], `h${key}`)}</Typography>);
      i++; continue;
    }

    const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (li) {
      const depth = Math.min(3, Math.floor(li[1].replace(/\t/g, '  ').length / 2));
      nodes.push(
        <Box key={`k${key++}`} sx={{ display: 'flex', gap: 1, pl: 1 + depth * 1.5 }}>
          <Box sx={{ color: '#666', flexShrink: 0 }}>{/^\d/.test(li[2]) ? li[2] : '•'}</Box>
          <Box sx={{ flex: 1, minWidth: 0 }}>{inline(li[3], `l${key}`)}</Box>
        </Box>
      );
      i++; continue;
    }

    if (!line.trim()) { nodes.push(<Box key={`k${key++}`} sx={{ height: 6 }} />); i++; continue; }
    nodes.push(<Box key={`k${key++}`} sx={{ whiteSpace: 'pre-wrap' }}>{inline(line, `p${key}`)}</Box>);
    i++;
  }
  return <Box sx={{ fontSize: '13px', lineHeight: 1.6, color: '#ddd' }}>{nodes}</Box>;
}

/* ---------- result renderers ---------- */

function Diff({ patch, filePath }) {
  return (
    <Box sx={{ mt: 0.5 }}>
      <Box sx={{ fontSize: '11px', color: '#888', fontFamily: 'monospace', mb: 0.5 }}>{filePath}</Box>
      {(patch || []).map((h, hi) => (
        <Box key={hi} sx={{
          border: '1px solid #262626', borderRadius: 1, overflow: 'auto',
          backgroundColor: '#0d0d0d', mb: 0.5, ...darkScroll
        }}>
          <Box sx={{ fontSize: '10px', color: '#666', px: 1, py: 0.3, borderBottom: '1px solid #222', fontFamily: 'monospace' }}>
            @@ -{h.oldStart},{h.oldLines} +{h.newStart},{h.newLines} @@
          </Box>
          {(h.lines || []).map((l, li) => {
            const add = l.startsWith('+'), del = l.startsWith('-');
            return (
              <Box key={li} sx={{
                fontFamily: '"Fira Code", monospace', fontSize: '11.5px', lineHeight: 1.5,
                whiteSpace: 'pre', px: 1,
                color: add ? '#7ddc7d' : del ? '#ff8080' : '#9a9a9a',
                backgroundColor: add ? 'rgba(46,160,67,0.12)' : del ? 'rgba(248,81,73,0.12)' : 'transparent'
              }}>{l}</Box>
            );
          })}
        </Box>
      ))}
    </Box>
  );
}

function Mono({ text, color = '#bbb', truncated, fullLength }) {
  if (!text) return null;
  return (
    <Box sx={{
      fontFamily: '"Fira Code", monospace', fontSize: '11.5px', lineHeight: 1.5,
      whiteSpace: 'pre-wrap', wordBreak: 'break-word', color,
      backgroundColor: '#0d0d0d', border: '1px solid #222', borderRadius: 1,
      p: 1, mt: 0.5, maxHeight: 320, overflow: 'auto', ...darkScroll
    }}>
      {text}
      {truncated && <Box sx={{ color: '#666', mt: 0.5 }}>… recortado ({fullLength} caracteres)</Box>}
    </Box>
  );
}

function Result({ result }) {
  if (!result) return null;
  switch (result.type) {
    case 'edit':
      return <Diff patch={result.patch} filePath={result.filePath} />;
    case 'bash':
      return (
        <>
          <Mono text={result.stdout && result.stdout.text} truncated={result.stdout && result.stdout.truncated} fullLength={result.stdout && result.stdout.fullLength} />
          <Mono text={result.stderr && result.stderr.text} color="#ff8080" truncated={result.stderr && result.stderr.truncated} />
          {result.interrupted && <Box sx={{ color: '#ffa726', fontSize: '11px', mt: 0.5 }}>interrumpido</Box>}
        </>
      );
    case 'read':
      return <Box sx={{ fontSize: '11px', color: '#888', mt: 0.5, fontFamily: 'monospace' }}>{result.filePath} · {result.numLines} de {result.totalLines} líneas</Box>;
    case 'web':
      return <Box sx={{ fontSize: '11px', color: '#888', mt: 0.5 }}>{result.url} · HTTP {result.code}</Box>;
    case 'search':
      return <Box sx={{ fontSize: '11px', color: '#888', mt: 0.5 }}>“{result.query}” · {result.count} resultados</Box>;
    case 'command':
      return <Box sx={{ fontSize: '11px', color: result.ok ? '#7ddc7d' : '#ff8080', mt: 0.5 }}>{result.name}</Box>;
    case 'declined':
      return <Box sx={{ fontSize: '11px', color: '#ffa726', mt: 0.5 }}>Rechazado: no se ejecutó</Box>;
    default:
      return <Mono text={result.text} truncated={result.truncated} fullLength={result.fullLength} />;
  }
}

// Tools that stop and wait for a human answer in the TUI. The chat view cannot
// drive their arrow-key pickers, so it says so instead of looking stuck.
const WAITING_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode']);

const TOOL_ICON = {
  Bash: TerminalIcon, Edit: EditIcon, Write: EditIcon, Read: FileIcon,
  WebFetch: WebIcon, WebSearch: SearchIcon, Grep: SearchIcon, Glob: SearchIcon
};

// What another Claude session sent yours. Usually a long report your
// session has already digested: closed by default, the gist on one line.
function PeerCard({ ev }) {
  const [open, setOpen] = useState(false);
  const gist = ev.summary || String(ev.text || '').replace(/\s+/g, ' ').slice(0, 160);
  return (
    <Box sx={{ mb: 1, mt: 1.5, borderLeft: '3px solid #3b82c4', pl: 1.25, backgroundColor: 'rgba(59,130,196,0.07)', py: 0.75, borderRadius: '0 4px 4px 0' }}>
      <Box onClick={() => setOpen(o => !o)} sx={{ cursor: 'pointer', '&:hover': { opacity: 0.85 } }}>
        <Box sx={{ fontSize: '9px', color: '#6a9ac4', textTransform: 'uppercase', letterSpacing: '1px', mb: 0.25, display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <Box component="span" sx={{ fontSize: '9px', width: 10, display: 'inline-block' }}>{open ? '▾' : '▸'}</Box>
          Mensaje de otra sesión · {ev.from}
        </Box>
        {!open && <Box sx={{ fontSize: '12px', color: '#9fb8d0', pl: '18px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{gist}</Box>}
      </Box>
      {open && (
        <Box sx={{ pl: '18px', mt: 0.5 }}>
          {ev.summary && <Box sx={{ fontSize: '12px', color: '#8ab4d8', mb: 0.5 }}>{ev.summary}</Box>}
          <MiniMarkdown text={ev.text} />
        </Box>
      )}
    </Box>
  );
}

// What Claude asked with AskUserQuestion and what you chose. The terminal
// keeps a one-line trace of it; here it stays readable in the thread.
function QuestionCard({ ev }) {
  const input = ev.input || {};
  const questions = input.questions || (input.question ? [{ question: input.question, header: input.header, options: (input.options || []).map(o => o.label || o) }] : []);
  const r = ev.result;
  const answers = (r && r.type === 'answers' && r.answers) || {};
  let status = null;
  if (!r) status = 'Esperando tu respuesta';
  else if (r.type === 'declined') status = r.clarify ? 'Sin elegir: pediste aclararlo en el chat' : 'Rechazaste la pregunta';
  return (
    <Box sx={{ borderLeft: '3px solid #ffa726', pl: 1.25, py: 0.75, mb: 0.75, backgroundColor: 'rgba(255,167,38,0.05)', borderRadius: '0 4px 4px 0' }}>
      <Box sx={{ fontSize: '9px', color: '#c98a2a', textTransform: 'uppercase', letterSpacing: '1px', mb: 0.5 }}>
        Pregunta de Claude{questions.length > 1 ? ` · ${questions.length} partes` : ''}
      </Box>
      {questions.map((q, qi) => {
        const ans = answers[q.question];
        const chosen = new Set(ans ? (q.options || []).filter(o => ans === o || ans.split(', ').includes(o)) : []);
        const typed = ans && !chosen.size ? ans : '';
        return (
          <Box key={qi} sx={{ mb: qi < questions.length - 1 ? 1 : 0 }}>
            <Box sx={{ fontSize: '12px', color: '#ddd', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {q.header && <Box component="span" sx={{ color: '#ffa726', mr: 0.75 }}>{q.header}:</Box>}
              {q.question}
            </Box>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 0.5 }}>
              {(q.options || []).map((o, oi) => (
                <Box key={oi} sx={{
                  fontSize: '11px', borderRadius: 1, px: 0.75, py: '1px',
                  border: `1px solid ${chosen.has(o) ? '#ffa726' : '#333'}`,
                  color: chosen.has(o) ? '#ffcc80' : '#777',
                  backgroundColor: chosen.has(o) ? 'rgba(255,167,38,0.15)' : 'transparent'
                }}>{chosen.has(o) ? '✓ ' : ''}{o}</Box>
              ))}
            </Box>
            {typed && <Box sx={{ fontSize: '11.5px', color: '#ffcc80', mt: 0.5 }}>Respondiste: {typed}</Box>}
          </Box>
        );
      })}
      {status && <Box sx={{ fontSize: '11px', color: '#c98a2a', mt: 0.5, fontStyle: 'italic' }}>{status}</Box>}
    </Box>
  );
}

function ToolCard({ ev }) {
  // Edits are the payload — open them by default, keep noisier tools collapsed.
  const [open, setOpen] = useState(ev.result && ev.result.type === 'edit');
  const Icon = TOOL_ICON[ev.name] || ToolIcon;
  const subtitle = ev.input && (ev.input.command || ev.input.file_path || ev.input.path || ev.input.query || ev.input.url || ev.input.pattern || ev.input.description || '');
  return (
    <Box sx={{ border: '1px solid #262626', borderRadius: 1, mb: 0.75, backgroundColor: '#141414' }}>
      <Box onClick={() => setOpen(o => !o)} sx={{
        display: 'flex', alignItems: 'center', gap: 0.75, px: 1, py: 0.6, cursor: 'pointer',
        '&:hover': { backgroundColor: 'rgba(255,255,255,0.04)' }
      }}>
        {open ? <ExpandMoreIcon sx={{ fontSize: 15, color: '#666' }} /> : <ChevronRightIcon sx={{ fontSize: 15, color: '#666' }} />}
        <Icon sx={{ fontSize: 14, color: '#00aa55' }} />
        <Box sx={{ fontSize: '12px', color: '#ccc', fontWeight: 600 }}>{ev.name}</Box>
        <Box sx={{
          fontSize: '11px', color: '#777', fontFamily: '"Fira Code", monospace',
          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flex: 1
        }}>{subtitle}</Box>
        {!ev.result && <Box sx={{ fontSize: '10px', color: '#ffa726' }}>corriendo…</Box>}
      </Box>
      {open && (
        <Box sx={{ px: 1, pb: 1 }}>
          {ev.input && ev.input.command && <Mono text={ev.input.command} color="#7ddc7d" />}
          <Result result={ev.result} />
        </Box>
      )}
    </Box>
  );
}

/**
 * Its own component on purpose: the draft lives here, so typing re-renders this
 * box alone instead of the whole conversation on every keystroke.
 */
export function Composer({ terminalId, waiting, onSent, isActive, recording, onVoiceToggle, suggestion, suggestionFromAi, working, activity, onInterrupt, offline, onQueue, edit }) {
  const [draft, setDraft] = useState('');
  // A kept message brought back to the box to change it.
  useEffect(() => { if (edit && edit.text) setDraft(d => (d.trim() ? `${edit.text} ${d}` : edit.text)); }, [edit]);
  // A suggestion put away with × stays away until another one comes.
  const [sugHidden, setSugHidden] = useState('');
  useEffect(() => { if (!suggestion) setSugHidden(''); }, [suggestion]);
  const sugShown = suggestion && suggestion !== sugHidden ? suggestion : '';
  const useSuggestion = () => {
    if (!sugShown) return;
    setDraft(suggestion);
    setTimeout(() => { try { inputRef.current?.focus(); } catch (e) {} }, 0);
  };
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const inputRef = useRef(null);
  const [uploading, setUploading] = useState(0);

  // A pasted or dropped file (a screenshot, a PDF) goes up to the server and
  // its path lands in the draft, which is how Claude Code takes it.
  const attachFiles = async (files) => {
    setSendError('');
    setUploading(files.length);
    try {
      const paths = await uploadFiles(terminalId, files);
      setDraft(d => (d && !/\s$/.test(d) ? d + ' ' : d) + paths);
      setTimeout(() => { try { inputRef.current?.focus(); } catch (e) {} }, 0);
    } catch (e) {
      setSendError(e.message);
    }
    setUploading(0);
  };

  // Focusing here when the panel is selected saves a click before typing.
  // Desktop only: on a phone it would pop the on-screen keyboard every time
  // you switch panels.
  useEffect(() => {
    if (!isActive || waiting) return;
    const smallScreen = typeof window !== 'undefined' && window.innerWidth <= 768;
    const touchUA = typeof navigator !== 'undefined' &&
      /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
    if (touchUA && smallScreen) return;
    const t = setTimeout(() => { try { inputRef.current?.focus(); } catch (e) {} }, 60);
    return () => clearTimeout(t);
  }, [isActive, waiting]);

  const send = async (given) => {
    const text = (typeof given === 'string' ? given : draft).trim();
    if (!text || sending || waiting) return;
    setSendError('');
    const done = () => { if (typeof given !== 'string') setDraft(''); if (onSent) onSent(); };
    // Out of reach, or not caught up yet: it is kept and goes out by itself
    // once the conversation is up to date.
    const id = newMessageId();
    const keep = () => {
      if (onQueue && onQueue(id, text)) done();
      else setSendError('Error de red al enviar');
    };
    if (offline) { keep(); return; }
    setSending(true);
    const r = await postMessage({ id, terminalId, text });
    setSending(false);
    if (r.ok) done();
    else if (r.reached) setSendError(r.message);
    else keep();
  };

  return (
    <Box
      sx={{ flexShrink: 0, borderTop: '1px solid #222', p: 1, backgroundColor: '#111' }}
      onDragOver={(e) => { if (carriesFiles(e.dataTransfer)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } }}
      onDrop={(e) => {
        const files = eventFiles(e.dataTransfer);
        if (!files.length) return;
        e.preventDefault();
        attachFiles(files);
      }}
    >
      {uploading > 0 && <Box sx={{ color: '#9f9', fontSize: '11px', mb: 0.5 }}>{uploading > 1 ? `Subiendo ${uploading} archivos…` : 'Subiendo archivo…'}</Box>}
      {sendError && <Box sx={{ color: '#ff8080', fontSize: '11px', mb: 0.5 }}>{sendError}</Box>}
      {sugShown && !draft && !waiting && (
        // The same suggestion Claude Code shows dimmed in the terminal (or,
        // when it shows none, OpenAI's). Tab or a click puts it in the box to
        // edit; the button at the end sends it as it is, in one step.
        <Box
          onClick={useSuggestion}
          title={suggestionFromAi ? 'Sugerencia de OpenAI (Claude Code no sugirió nada) · Tab para editarla' : 'Sugerencia de Claude Code · Tab para editarla'}
          sx={{
            mb: 0.75, px: 1, py: 0.5, borderRadius: 1, cursor: 'pointer', fontSize: '12px',
            color: '#9a9a9a', backgroundColor: 'rgba(255,255,255,0.04)', border: '1px dashed #3a3a3a',
            display: 'flex', alignItems: 'center', gap: 0.75,
            '&:hover': { color: '#ddd', borderColor: '#555' }
          }}
        >
          <Box component="span" sx={{ fontSize: '9px', color: '#666', border: '1px solid #444', borderRadius: '3px', px: '4px', flexShrink: 0 }}>Tab</Box>
          {suggestionFromAi && <Box component="span" sx={{ fontSize: '9px', color: '#8ab4f8', border: '1px solid #3d5a80', borderRadius: '3px', px: '4px', flexShrink: 0 }}>OpenAI</Box>}
          <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{suggestion}</Box>
          <Box
            component="button"
            onClick={(e) => { e.stopPropagation(); send(suggestion); }}
            disabled={sending}
            title="Enviar la sugerencia tal cual"
            sx={{
              flexShrink: 0, fontSize: '11px', px: 1, py: '2px', borderRadius: '3px', cursor: 'pointer',
              color: '#0a0', backgroundColor: 'rgba(0,170,85,0.12)', border: '1px solid #2e6b45', fontFamily: 'inherit',
              '&:hover': { backgroundColor: 'rgba(0,170,85,0.25)', color: '#9f9' }, '&:disabled': { opacity: 0.5, cursor: 'default' }
            }}
          >Enviar ▶</Box>
          <Box
            component="button"
            onClick={(e) => { e.stopPropagation(); setSugHidden(suggestion); }}
            title="Descartar la sugerencia"
            aria-label="Descartar la sugerencia"
            sx={{
              flexShrink: 0, fontSize: '13px', lineHeight: 1, px: '6px', py: '3px', borderRadius: '3px', cursor: 'pointer',
              color: '#888', backgroundColor: 'transparent', border: '1px solid #3a3a3a', fontFamily: 'inherit',
              '&:hover': { color: '#ddd', borderColor: '#666' }
            }}
          >×</Box>
        </Box>
      )}
      {working && (
        // Its own strip, in words and away from the mic: a red square next
        // to the recorder's red square got pressed for the wrong one.
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.75, fontSize: '12px', color: '#9a9a9a' }}>
          <CircularProgress size={12} sx={{ color: '#ffa726' }} />
          <Box component="span" sx={{ flex: 1 }}>Claude está trabajando…{activityEs(activity, true) ? ` ${activityEs(activity, true)}` : ''}</Box>
          <Box
            component="button"
            onClick={onInterrupt}
            title="Detener a Claude, como Esc en el terminal"
            sx={{
              fontSize: '11px', px: 1, py: '2px', borderRadius: '3px', cursor: 'pointer', fontFamily: 'inherit',
              color: '#ffa726', backgroundColor: 'rgba(255,167,38,0.10)', border: '1px solid #8a5a14',
              '&:hover': { backgroundColor: 'rgba(255,167,38,0.22)', color: '#ffc46b' }
            }}
          >Detener (Esc)</Box>
        </Box>
      )}
      <Box sx={{ display: 'flex', gap: 0.75, alignItems: 'flex-end' }}>
        <TextField
          multiline maxRows={6} fullWidth size="small"
          placeholder={waiting ? 'Responde primero en el terminal…' : 'Escribe un prompt… (Enter envía, Shift+Enter nueva línea, Ctrl+V pega imágenes)'}
          value={draft}
          inputRef={inputRef}
          disabled={sending || !!waiting}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={(e) => {
            const files = eventFiles(e.clipboardData);
            if (!files.length) return;
            e.preventDefault();
            attachFiles(files);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
            // Esc stops Claude mid-answer, as it does in the terminal.
            if (e.key === 'Escape' && working) { e.preventDefault(); onInterrupt(); }
            if (e.key === 'Tab' && !e.shiftKey && sugShown && !draft) { e.preventDefault(); useSuggestion(); }
          }}
          InputProps={{ sx: { color: '#ddd', fontSize: '13px', backgroundColor: '#0d0d0d' } }}
        />
        {onVoiceToggle && !recording && (
          <IconButton
            onClick={() => onVoiceToggle(true)}
            disabled={!!waiting}
            sx={{ color: '#888', '&:hover': { color: '#00ff00' } }}
            title="Mensaje de voz"
          >
            <MicIcon sx={{ fontSize: 20 }} />
          </IconButton>
        )}
        {onVoiceToggle && recording && (
          <>
            {/* Stopping is a tap you already make, so it carries the choice:
                straight through, or via the review dialog. */}
            {/* The native recorder cannot hand the text back for review, so
                inside the app the only stop is "stop and send". */}
            {!inNativeApp() && (
              <IconButton
                onClick={() => onVoiceToggle(false)}
                sx={{ color: '#888', '&:hover': { color: '#ddd' } }}
                title="Detener y revisar antes de enviar"
              >
                <EditIcon sx={{ fontSize: 18 }} />
              </IconButton>
            )}
            <IconButton
              onClick={() => onVoiceToggle(true)}
              sx={{
                color: '#ff3b3b', backgroundColor: 'rgba(255,59,59,0.12)',
                '&:hover': { color: '#ff6b6b' }
              }}
              title="Detener y enviar directo"
            >
              <StopIcon sx={{ fontSize: 20 }} />
            </IconButton>
          </>
        )}
        <IconButton
          onClick={send}
          disabled={sending || !!waiting || !draft.trim()}
          sx={{ color: draft.trim() ? '#00ff00' : '#555' }}
          title="Enviar a Claude"
        >
          {sending ? <CircularProgress size={18} sx={{ color: '#00ff00' }} /> : <SendIcon sx={{ fontSize: 18 }} />}
        </IconButton>
      </Box>
      {draft.includes('\n') && (
        <Box sx={{ color: '#777', fontSize: '10px', mt: 0.5 }}>
          Los saltos de línea se envían como espacios (la TUI de Claude enviaría el prompt en el primero).
        </Box>
      )}
    </Box>
  );
}

const authToken = () => { try { return localStorage.getItem('token') || ''; } catch (e) { return ''; } };

// A phone: touch and a small screen. Its tab is frozen with the screen off.
const onPhone = () => typeof window !== 'undefined' && window.innerWidth <= 768 &&
  typeof navigator !== 'undefined' && /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

// Reading speed: one for the device, every conversation follows it. The
// browser speeds the audio up without raising the pitch, and the audio is
// the same (cached, paid once) at any speed.
const SPEEDS = [0.9, 1, 1.15, 1.3, 1.5];
const readSpeed = () => {
  try { const r = parseFloat(localStorage.getItem('muxterm-voicespeed')); return SPEEDS.includes(r) ? r : 1; } catch (e) { return 1; }
};
const speedLabel = (r) => `${String(r).replace('.', ',')}×`;

// The audio of the last pieces read, kept by their text and shared by every
// conversation on the page: listening again (Escuchar, or Atrás into the
// piece before) plays it from here instead of paying OpenAI for it twice.
// The oldest goes when a seventeenth comes in.
const SPEECH_KEEP = 16;
const speechCache = new Map();   // text -> Promise<object URL>, oldest first
const speechAudio = (text) => {
  let p = speechCache.get(text);
  if (p) { speechCache.delete(text); speechCache.set(text, p); return p; }
  p = fetchSpeechUrl(text, authToken());
  speechCache.set(text, p);
  // A failure is not kept (the next try asks again), and a piece dropped by
  // "stop" must not raise unhandled.
  p.catch(() => { if (speechCache.get(text) === p) speechCache.delete(text); });
  while (speechCache.size > SPEECH_KEEP) {
    const [oldText, old] = speechCache.entries().next().value;
    speechCache.delete(oldText);
    old.then((u) => { try { URL.revokeObjectURL(u); } catch (e) {} }, () => {});
  }
  return p;
};

// A queued piece of a reply starts its download once, the first time it is
// needed: while the piece before it plays, so the next one is ready at the end.
// Always through the cache, never a URL kept on the item: one evicted while
// the piece waited in the queue is revoked, and would play as silence.
const fetchFor = (item) => speechAudio(item.text);

// Inside the companion app the native service owns the media session, the
// keep-alive and the headset button; the page must not compete for them.
const inNativeApp = () => typeof window !== 'undefined' && !!window.muxtermNative;

/**
 * A message or reply in the search reader: what is around a result further
 * back than the thread has loaded. Same look as in the thread, with when it
 * was said, since there is nothing around it to place it in time.
 */
const ReaderItem = memo(function ReaderItem({ it, focus }) {
  const mark = focus ? { outline: '1px solid rgba(255,196,0,0.55)', outlineOffset: '3px', borderRadius: '3px' } : {};
  const when = <Box sx={{ fontSize: '9px', color: '#5a6a62', letterSpacing: '0.5px', mb: 0.25 }}>{hitLabel(it)}</Box>;
  if (it.kind === 'prompt') {
    return (
      <Box data-pos={it.pos} sx={{ mb: 1, mt: 1.5, borderLeft: '3px solid #00aa55', pl: 1.25, backgroundColor: 'rgba(0,170,85,0.06)', py: 0.75, borderRadius: '0 4px 4px 0', ...mark }}>
        {when}
        {splitPasted(it.text).map((part, j) => part.pasted ? (
          <Box key={j} sx={{ my: 0.5, pl: 1, borderLeft: '2px solid #3a5a48', color: '#b5b5b5', fontSize: '12px' }}>
            <Box sx={{ fontSize: '9px', color: '#6a8a78', textTransform: 'uppercase', letterSpacing: '1px', mb: 0.25 }}>Texto pegado</Box>
            <MiniMarkdown text={part.text} />
          </Box>
        ) : <MiniMarkdown key={j} text={part.text} />)}
      </Box>
    );
  }
  return (
    <Box data-pos={it.pos} sx={{ mb: 1, ...(it.narration ? { color: '#9a9a9a', fontSize: '12px' } : {}), ...mark }}>
      {when}
      <MiniMarkdown text={it.text} />
    </Box>
  );
});

/* ---------- modo voz ---------- */
// For when the phone is not being looked at (driving): the same voice
// controls as the header and the composer, as big as the screen allows.
// Nothing to read: the reply is heard, the state is a word in large type
// and every action is confirmed by a tone (and a buzz where there is one).
// "Detener a Claude" sits up top, away from the thumb, so it is not hit by
// mistake. Nothing here behaves differently from the small controls.
function buzz() { try { if (navigator.vibrate) navigator.vibrate(25); } catch (e) { /* none */ } }

function BigButton({ onClick, disabled, color, bg, border, children, title, sx }) {
  return (
    <Box
      component="button"
      type="button"
      title={title}
      disabled={disabled}
      onClick={(e) => { buzz(); onClick(e); }}
      sx={{
        flex: 1, minWidth: 0, minHeight: 0, borderRadius: '18px', cursor: 'pointer', fontFamily: 'inherit',
        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 1.5,
        fontSize: '22px', fontWeight: 600, color, backgroundColor: bg, border: `3px solid ${border}`,
        WebkitTapHighlightColor: 'transparent', userSelect: 'none', touchAction: 'manipulation',
        '&:active': { filter: 'brightness(1.4)' },
        '&:disabled': { opacity: 0.3, cursor: 'default' },
        ...sx
      }}
    >{children}</Box>
  );
}

const PICK_STATE = {
  waiting: { text: 'Espera tu respuesta', color: '#ffcc66' },
  busy: { text: 'Trabajando', color: '#ffa726' },
  idle: { text: 'Lista', color: '#8a8a8a' }
};

/**
 * Modo voz's list of conversations: the phone's own list of panes, at a size
 * that can be hit at a glance. Grouped by window, the one you are on marked,
 * and scrolled to it on opening.
 */
function ConversationPicker({ targets, onPick, onClose }) {
  const hereRef = useRef(null);
  useEffect(() => { try { hereRef.current && hereRef.current.scrollIntoView({ block: 'center' }); } catch (e) {} }, []);
  let lastWin = null;
  return (
    <Box sx={{ position: 'absolute', inset: 0, zIndex: 5, backgroundColor: '#060606', display: 'flex', flexDirection: 'column',
      p: 1.5, gap: 1.5, paddingBottom: 'calc(12px + env(safe-area-inset-bottom, 0px))' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexShrink: 0 }}>
        <Box sx={{ flex: 1, color: '#ddd', fontSize: '22px', fontWeight: 700 }}>Ir a…</Box>
        <Box component="button" type="button" onClick={() => { buzz(); onClose(); }} title="Volver sin cambiar"
          sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 0.75, px: 2, height: 56, borderRadius: '14px',
            color: '#ddd', backgroundColor: '#141414', border: '2px solid #333', fontSize: '19px', fontWeight: 600,
            fontFamily: 'inherit', cursor: 'pointer' }}>
          <CloseIcon sx={{ fontSize: 26 }} /> Cerrar
        </Box>
      </Box>
      <Box sx={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 1.25,
        WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain' }}>
        {targets.map(t => {
          const st = PICK_STATE[t.state] || PICK_STATE.idle;
          const head = t.windowName && t.windowId !== lastWin;
          lastWin = t.windowId;
          return (
            <React.Fragment key={t.id}>
              {head && (
                <Box sx={{ color: '#6a6', fontSize: '14px', fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase',
                  pt: 1, px: 0.5 }}>{t.windowName}</Box>
              )}
              <Box component="button" type="button" ref={t.here ? hereRef : undefined}
                // Not on to the pane around this view: it selects itself on a
                // click, which put the old pane back in the same render (and,
                // in another window, fell to that window's first pane).
                onClick={(e) => { e.stopPropagation(); buzz(); onPick(t.id); }}
                sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 1.5, minHeight: 76, px: 2, py: 1,
                  borderRadius: '16px', textAlign: 'left', cursor: 'pointer', fontFamily: 'inherit',
                  color: '#eee', backgroundColor: t.here ? 'rgba(0,230,118,0.10)' : '#141414',
                  border: `3px solid ${t.here ? '#00aa55' : '#2a2a2a'}`,
                  WebkitTapHighlightColor: 'transparent', touchAction: 'manipulation',
                  '&:active': { filter: 'brightness(1.4)' } }}>
                <Box sx={{ width: 16, height: 16, borderRadius: '50%', backgroundColor: st.color, flexShrink: 0 }} />
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Box sx={{ fontSize: '23px', fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.name}</Box>
                  <Box sx={{ fontSize: '16px', color: st.color }}>{t.here ? `Aquí · ${st.text}` : st.text}</Box>
                </Box>
              </Box>
            </React.Fragment>
          );
        })}
      </Box>
    </Box>
  );
}

/**
 * Modo voz's reader: Claude's replies in large type, one at a time, the
 * latest first. Same formatting as the conversation, scaled up. It follows
 * new replies while you are on the latest; Anterior goes back.
 */
function ReplyReader({ replies, onClose, speaking, paused, onPause }) {
  const [at, setAt] = useState(null);           // null: the latest
  const n = replies.length;
  const idx = at == null || at >= n ? n - 1 : at;
  const bodyRef = useRef(null);
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0; }, [idx]);
  // Three buttons (with Pausa) do not fit side by side: the icon over the word.
  const navSx = speaking && n > 1
    ? { flexDirection: 'column', gap: 0, px: 0.5, fontSize: '15px', lineHeight: 1.1, [SHORT]: { flexDirection: 'row', gap: 0.5, fontSize: '17px' } }
    : { fontSize: '18px', gap: 0.5, px: 0.5 };
  const go = (d) => {
    const next = Math.max(0, Math.min(n - 1, idx + d));
    setAt(next >= n - 1 ? null : next);
  };
  return (
    <Box sx={{ position: 'absolute', inset: 0, zIndex: 5, backgroundColor: '#060606', display: 'flex', flexDirection: 'column',
      p: 1.5, gap: 1.25, paddingBottom: 'calc(12px + env(safe-area-inset-bottom, 0px))' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexShrink: 0 }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Box sx={{ color: '#ddd', fontSize: '20px', fontWeight: 700 }}>Respuesta de Claude</Box>
          {n > 1 && <Box sx={{ color: '#888', fontSize: '14px' }}>{idx === n - 1 ? 'La última' : `${n - 1 - idx} antes de la última`}</Box>}
        </Box>
        <Box component="button" type="button" onClick={(e) => { e.stopPropagation(); buzz(); onClose(); }} title="Volver a los botones"
          sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 0.75, px: 2, height: 56, borderRadius: '14px',
            color: '#ddd', backgroundColor: '#141414', border: '2px solid #333', fontSize: '19px', fontWeight: 600,
            fontFamily: 'inherit', cursor: 'pointer' }}>
          <CloseIcon sx={{ fontSize: 26 }} /> Cerrar
        </Box>
      </Box>
      <Box ref={bodyRef} sx={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain',
        px: 0.5, color: '#eee' }}>
        {n ? (
          // The conversation's own formatting at 1.7 times: 13 px text reads at 22.
          <Box sx={{ zoom: 1.7 }}>
            <MiniMarkdown text={replies[idx]} />
          </Box>
        ) : (
          <Box sx={{ color: '#888', fontSize: '20px', pt: 2 }}>Todavía no hay respuestas de Claude en esta conversación.</Box>
        )}
      </Box>
      {(n > 1 || speaking) && (
        <Box sx={{ display: 'flex', gap: 1.25, flexShrink: 0, height: 'clamp(56px, 9vh, 72px)', [SHORT]: { height: 50 } }}>
          {n > 1 && (
            <BigButton onClick={() => go(-1)} disabled={idx === 0} color="#ddd" bg="#141414" border="#333"
              title="La respuesta anterior" sx={navSx}>
              <PrevIcon sx={{ fontSize: 32 }} /> Anterior
            </BigButton>
          )}
          {speaking && (
            <BigButton onClick={onPause} color={paused ? '#ffcc66' : '#00e676'} bg={paused ? 'rgba(255,204,102,0.12)' : 'rgba(0,230,118,0.12)'}
              border={paused ? '#8a6a20' : '#00aa55'} title={paused ? 'Seguir leyendo en voz alta' : 'Pausar la lectura en voz alta'}
              sx={navSx}>
              {paused ? <><PlayArrowIcon sx={{ fontSize: 32 }} /> Seguir</> : <><PauseIcon sx={{ fontSize: 30 }} /> Pausa</>}
            </BigButton>
          )}
          {n > 1 && (
            <BigButton onClick={() => go(1)} disabled={idx === n - 1} color="#ddd" bg="#141414" border="#333"
              title="La respuesta siguiente" sx={navSx}>
              {speaking ? <><ChevronRightIcon sx={{ fontSize: 32 }} /> Siguiente</> : <>Siguiente <ChevronRightIcon sx={{ fontSize: 32 }} /></>}
            </BigButton>
          )}
        </Box>
      )}
    </Box>
  );
}

// A phone on a dashboard mount lies on its side: short and wide. Then the
// buttons go in a column on the left and the mic takes the right half.
const SHORT = '@media (orientation: landscape) and (max-height: 520px)';

export function VoiceMode({ title, active, recording, onVoiceToggle, waiting, working, activity, onInterrupt,
  speaking, paused, onPlay, onPause, onStop, onSeek, autoSpeak, onToggleAuto, link, speechError, onExit, pick,
  suggestion, suggestionFromAi, onSendSuggestion, onDismissSuggestion, sendingSuggestion, rate, onCycleRate, replies, tickets }) {
  const [picking, setPicking] = useState(false);
  const [reading, setReading] = useState(false);
  const [ticketing, setTicketing] = useState(false);
  // Recording needs its Enviar buttons on screen.
  useEffect(() => { if (recording) { setPicking(false); setReading(false); setTicketing(false); } }, [recording]);
  const elapsed = working ? activityEs(activity, true) : '';
  const status = link === 'down' ? { text: 'Sin conexión', color: '#ffa726' }
    : recording ? { text: 'Grabando', color: '#ff5a5a' }
    : waiting ? { text: 'Claude espera una respuesta en pantalla', color: '#ffcc66' }
    : paused ? { text: 'En pausa', color: '#ffcc66' }
    : speaking ? { text: 'Leyendo', color: '#00e676' }
    : working ? { text: `Trabajando${elapsed ? ` · ${elapsed}` : ''}`, color: '#ffa726' }
    : { text: 'Listo', color: '#8a8a8a' };
  // Three buttons in a row do not fit a phone held upright with the icon
  // beside the word: then the icon goes on top. On its side they are a column.
  const tight = speaking
    ? { flexDirection: 'column', gap: 0.25, fontSize: '19px', px: 0.5, [SHORT]: { flexDirection: 'row', gap: 1.5, fontSize: '22px', '& .MuiSvgIcon-root': { fontSize: '34px' } } }
    : {};

  // A phone on the dashboard must not go dark between one press and the
  // next: keep the screen on while this is open. The browser drops the lock
  // whenever the page is hidden, so it is taken again on coming back.
  // Only the panel in view: the others stay mounted, hidden, on a phone.
  useEffect(() => {
    if (!active) return undefined;
    let lock = null;
    let gone = false;
    const take = async () => {
      if (!navigator.wakeLock || document.visibilityState !== 'visible') return;
      try {
        const l = await navigator.wakeLock.request('screen');
        if (gone) l.release().catch(() => {}); else lock = l;
      } catch (e) { /* refused (battery saver, no support): the screen just sleeps */ }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') take(); };
    take();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      gone = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (lock) lock.release().catch(() => {});
    };
  }, [active]);

  // Ten seconds back or ahead, in a row of their own: five buttons do not fit
  // the row above. Upright it goes under that row; on its side the left
  // column is already full, so it goes over the mic.
  // Three in the row with the speed: the arrow over the word; on its side
  // (a short row) the arrows alone, which already show the 10.
  const seekSx = { flexDirection: 'column', gap: 0, px: 0.5, fontSize: '15px', lineHeight: 1.1,
    [SHORT]: { flexDirection: 'row', '& .mx-seek-word': { display: 'none' } } };
  const seekRow = (side) => speaking && onSeek && (
    <Box sx={{ display: side ? 'none' : 'flex', gap: 1.5, flexShrink: 0, height: 'clamp(56px, 9vh, 76px)',
      [SHORT]: { display: side ? 'flex' : 'none', height: 52 } }}>
      <BigButton onClick={() => onSeek(-10)} color="#ddd" bg="#141414" border="#333"
        title="Retroceder 10 segundos" sx={seekSx}>
        <Replay10Icon sx={{ fontSize: 30 }} /> <Box component="span" className="mx-seek-word">Atrás</Box>
      </BigButton>
      {/* Each press, the next speed; after the fastest, the slowest. */}
      {onCycleRate && (
        <BigButton onClick={onCycleRate} color={rate === 1 ? '#ddd' : '#00e676'} bg="#141414" border={rate === 1 ? '#333' : '#00aa55'}
          title="Velocidad de lectura: cada toque la cambia" sx={{ flex: 0.8, flexDirection: 'column', gap: 0, px: 0.5, lineHeight: 1.05 }}>
          <Box component="span" sx={{ fontSize: '12px', fontWeight: 500, opacity: 0.75 }}>Velocidad</Box>
          <Box component="span" sx={{ fontSize: '21px', fontWeight: 700 }}>{speedLabel(rate)}</Box>
        </BigButton>
      )}
      <BigButton onClick={() => onSeek(10)} color="#ddd" bg="#141414" border="#333"
        title="Adelantar 10 segundos" sx={seekSx}>
        <Forward10Icon sx={{ fontSize: 30 }} /> <Box component="span" className="mx-seek-word">Adelante</Box>
      </BigButton>
    </Box>
  );

  // Claude Code's suggested next prompt, large, with one button that sends
  // it as it is. Only while nothing else is going on: not recording, not
  // reading (that row is taken), Claude neither working nor asking. Upright
  // it goes under the buttons; on its side, over the mic.
  const showSuggestion = !!suggestion && !!onSendSuggestion && !recording && !speaking && !waiting && !working;
  // The card comes in where the top of the mic was, often as the hand goes
  // to it: its button only takes a press once it has been there a moment.
  const [sugArmed, setSugArmed] = useState(false);
  useEffect(() => {
    setSugArmed(false);
    if (!showSuggestion) return undefined;
    const t = setTimeout(() => setSugArmed(true), 700);
    return () => clearTimeout(t);
  }, [showSuggestion, suggestion]);
  const suggestionCard = (side) => showSuggestion && (
    <Box sx={{ display: side ? 'none' : 'flex', flexDirection: 'column', gap: 1, flexShrink: 0, p: 1.25, borderRadius: '18px',
      backgroundColor: '#0d0d0d', border: '2px dashed #3a3a3a', [SHORT]: { display: side ? 'flex' : 'none', p: 1, gap: 0.75 } }}>
      <Box sx={{ minWidth: 0 }}>
        <Box sx={{ color: suggestionFromAi ? '#8ab4f8' : '#888', fontSize: '14px', fontWeight: 700 }}>{suggestionFromAi ? 'Sugerencia de OpenAI' : 'Claude sugiere'}</Box>
        <Box sx={{ color: '#ddd', fontSize: '19px', lineHeight: 1.25, overflow: 'hidden', display: '-webkit-box',
          WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', wordBreak: 'break-word', [SHORT]: { fontSize: '17px', WebkitLineClamp: 1 } }}>
          «{suggestion}»
        </Box>
      </Box>
      <Box sx={{ display: 'flex', gap: 1, height: 54, flexShrink: 0, [SHORT]: { height: 46 } }}>
        {onDismissSuggestion && (
          <BigButton onClick={() => onDismissSuggestion(suggestion)} disabled={!!sendingSuggestion || !sugArmed} color="#bbb"
            bg="rgba(255,255,255,0.04)" border="#444" title="Descartar la sugerencia" sx={{ fontSize: '19px', flex: '0 0 38%' }}>
            Descartar
          </BigButton>
        )}
        <BigButton onClick={() => onSendSuggestion(suggestion)} disabled={!!sendingSuggestion || !sugArmed} color="#00e676"
          bg="rgba(0,230,118,0.12)" border="#00aa55" title="Enviar la sugerencia tal cual" sx={{ fontSize: '20px', gap: 1 }}>
          <SendIcon sx={{ fontSize: 28 }} /> {sendingSuggestion ? 'Enviando…' : 'Enviar'}
        </BigButton>
      </Box>
    </Box>
  );

  return (
    <Box sx={{
      position: 'absolute', inset: 0, zIndex: 20, backgroundColor: '#060606',
      display: 'flex', flexDirection: 'column', p: 1.5, gap: 1.5,
      paddingBottom: 'calc(12px + env(safe-area-inset-bottom, 0px))'
    }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, flexShrink: 0 }}>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Box sx={{ color: '#00aa55', fontSize: '12px', fontWeight: 700, letterSpacing: '0.05em' }}>MODO VOZ</Box>
          <Box sx={{ color: '#bbb', fontSize: '17px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</Box>
        </Box>
        {working && (
          <Box component="button" type="button" onClick={() => { buzz(); onInterrupt(); }} title="Detener a Claude, como Esc en el terminal"
            sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 0.5, px: 1.25, height: 44, borderRadius: '10px',
              color: '#ffa726', backgroundColor: 'rgba(255,167,38,0.10)', border: '1px solid #8a5a14', fontSize: '14px', fontFamily: 'inherit', cursor: 'pointer' }}>
            <StopIcon sx={{ fontSize: 20 }} /> Detener<Box component="span" sx={{ '@media (max-width: 420px)': { display: 'none' } }}>&nbsp;a Claude</Box>
          </Box>
        )}
        {tickets && (
          <Box component="button" type="button" onClick={(e) => { e.stopPropagation(); buzz(); setTicketing(true); }}
            disabled={recording} title={tickets.fresh ? `Tickets abiertos: ${tickets.fresh} nuevo${tickets.fresh > 1 ? 's' : ''}` : 'Tickets abiertos de osTicket, en letra grande'}
            sx={{ flexShrink: 0, position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', width: 44, height: 44, borderRadius: '10px',
              color: '#8ab4f8', backgroundColor: tickets.fresh ? 'rgba(138,180,248,0.15)' : '#141414', border: `1px solid ${tickets.fresh ? '#8ab4f8' : '#444'}`,
              cursor: 'pointer', '&:disabled': { opacity: 0.3 } }}>
            <TicketIcon sx={{ fontSize: 22 }} />
            {tickets.fresh > 0 && (
              <Box component="span" sx={{ position: 'absolute', top: -6, right: -6, minWidth: 20, height: 20, px: '5px', borderRadius: 10,
                backgroundColor: '#8ab4f8', color: '#000', fontSize: 12, fontWeight: 700, lineHeight: '20px', textAlign: 'center' }}>{tickets.fresh}</Box>
            )}
          </Box>
        )}
        {replies && (
          <Box component="button" type="button" onClick={(e) => { e.stopPropagation(); buzz(); setReading(true); }}
            disabled={recording} title="Leer las respuestas de Claude en letra grande"
            sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 0.5, px: 1.25, height: 44, borderRadius: '10px',
              color: '#ddd', backgroundColor: '#141414', border: '1px solid #444', fontSize: '15px', fontWeight: 600, fontFamily: 'inherit',
              cursor: 'pointer', '&:disabled': { opacity: 0.3 } }}>
            <ReadIcon sx={{ fontSize: 22 }} /><Box component="span" sx={working ? { '@media (max-width: 420px)': { display: 'none' } } : undefined}>Leer</Box>
          </Box>
        )}
        <Box component="button" type="button" onClick={onExit} title="Volver a la conversación"
          sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 0.5, px: 1.25, height: 44, borderRadius: '10px',
            color: '#aaa', backgroundColor: '#141414', border: '1px solid #333', fontSize: '14px', fontFamily: 'inherit', cursor: 'pointer' }}>
          <CloseIcon sx={{ fontSize: 20 }} /> Salir
        </Box>
      </Box>

      <Box sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 1.5, [SHORT]: { flexDirection: 'row' } }}>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, flexShrink: 0, [SHORT]: { width: '46%', minHeight: 0 } }}>
      {pick && (
        <Box sx={{ display: 'flex', gap: 1.5, flexShrink: 0, height: 'clamp(56px, 9vh, 76px)', [SHORT]: { height: 52 } }}>
          <BigButton onClick={() => setPicking(true)} disabled={recording} color="#ddd" bg="#141414" border="#333"
            title="Ir a otra conversación"
            sx={pick.back ? { fontSize: '18px', gap: 0.75, px: 0.5 } : { fontSize: '20px', gap: 1 }}>
            <ListIcon sx={{ fontSize: pick.back ? 28 : 34 }} /> {pick.back ? 'Lista' : 'Conversaciones'}
          </BigButton>
          {/* The one you were on before: one press there, another back here. */}
          {pick.back && (
            <BigButton
              // Not on to the pane around this view, which selects itself on
              // a click and would undo the switch (as the list's rows do).
              onClick={(e) => { e.stopPropagation(); pick.go(pick.back.id); }} disabled={recording} color="#ddd" bg="#141414" border="#333"
              title={`Volver a ${pick.back.name}`} sx={{ flex: 1.6, gap: 0.75, px: 1, justifyContent: 'flex-start' }}>
              <UndoIcon sx={{ fontSize: 30, flexShrink: 0 }} />
              <Box component="span" sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0, lineHeight: 1.1 }}>
                <Box component="span" sx={{ fontSize: '13px', fontWeight: 500, opacity: 0.75 }}>Volver a</Box>
                <Box component="span" sx={{ fontSize: '18px', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {pick.back.name}
                </Box>
              </Box>
            </BigButton>
          )}
        </Box>
      )}
      <Box sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 1.5, py: 0.5,
        color: status.color, fontSize: '28px', fontWeight: 700, textAlign: 'center', [SHORT]: { fontSize: '22px', py: 0 } }}>
        {(working || link === 'down') && !recording && !speaking && <CircularProgress size={26} sx={{ color: status.color, flexShrink: 0 }} />}
        {recording && <Box sx={{ width: 20, height: 20, borderRadius: '50%', backgroundColor: '#ff3b3b', flexShrink: 0,
          animation: 'mxVoicePulse 1.2s ease-in-out infinite', '@keyframes mxVoicePulse': { '50%': { opacity: 0.2 } } }} />}
        <Box component="span" sx={{ minWidth: 0 }}>{status.text}</Box>
      </Box>
      {speechError && <Box sx={{ flexShrink: 0, color: '#ff8080', fontSize: '15px', textAlign: 'center' }}>{speechError}</Box>}

      <Box sx={{ display: 'flex', gap: 1.5, flexShrink: 0, height: 'clamp(84px, 16vh, 130px)',
        [SHORT]: { flex: 1, height: 'auto', minHeight: 0, flexDirection: 'column' } }}>
        {/* While a reply is read: pause it (and carry on from the same word)
            or drop it. Idle: read the last reply. */}
        {speaking ? (
          <>
            <BigButton onClick={onPause} color={paused ? '#ffcc66' : '#00e676'} bg={paused ? 'rgba(255,204,102,0.12)' : 'rgba(0,230,118,0.12)'}
              border={paused ? '#8a6a20' : '#00aa55'} title={paused ? 'Seguir leyendo desde donde quedó' : 'Pausar la lectura'} sx={tight}>
              {paused ? <><PlayArrowIcon sx={{ fontSize: 46 }} /> Seguir</> : <><PauseIcon sx={{ fontSize: 42 }} /> Pausa</>}
            </BigButton>
            <BigButton onClick={onStop} color="#ddd" bg="#141414" border="#333" title="Dejar de leer esta respuesta" sx={tight}>
              <StopIcon sx={{ fontSize: 40 }} /> Callar
            </BigButton>
          </>
        ) : (
          <BigButton onClick={onPlay} color="#ddd" bg="#141414" border="#333" title="Escuchar la última respuesta">
            <PlayArrowIcon sx={{ fontSize: 46 }} /> Escuchar
          </BigButton>
        )}
        <BigButton onClick={onToggleAuto} color={autoSpeak ? '#00e676' : '#888'} bg={autoSpeak ? 'rgba(0,230,118,0.12)' : '#141414'}
          border={autoSpeak ? '#00aa55' : '#333'} title="Leer cada respuesta en cuanto llega" sx={tight}>
          <VolumeUpIcon sx={{ fontSize: 36 }} />
          <Box component="span" sx={{ display: 'flex', flexDirection: 'column', alignItems: speaking ? 'center' : 'flex-start', lineHeight: 1.1,
            [SHORT]: { alignItems: 'flex-start' } }}>
            <Box component="span" sx={{ fontSize: '14px', fontWeight: 500, opacity: 0.8 }}>Automático</Box>
            <Box component="span">{autoSpeak ? 'Sí' : 'No'}</Box>
          </Box>
        </BigButton>
      </Box>
      {seekRow(false)}
      {suggestionCard(false)}

      </Box>

      {/* The rest of the screen is the mic: the one button pressed most. */}
      <Box sx={{ flex: 1, minHeight: 140, display: 'flex', flexDirection: 'column', gap: 1.5, [SHORT]: { minHeight: 0 } }}>
      {seekRow(true)}
      {suggestionCard(true)}
      {!recording ? (
        <BigButton onClick={() => onVoiceToggle(true)} disabled={!onVoiceToggle || !!waiting}
          color="#fff" bg="#0c3a20" border="#00aa55" title="Dictar un mensaje">
          <MicIcon sx={{ fontSize: 72 }} /> <Box component="span" sx={{ fontSize: '30px' }}>Hablar</Box>
        </BigButton>
      ) : (
        <>
          {/* Per message: "breve" adds a line asking Claude for a short reply. */}
          <Box sx={{ flex: 3, minHeight: 0, display: 'flex', gap: 1.5 }}>
            <BigButton onClick={() => onVoiceToggle(true)} color="#fff" bg="#5a1010" border="#ff3b3b"
              title="Detener y enviar" sx={{ flexDirection: 'column', gap: 0.5 }}>
              <SendIcon sx={{ fontSize: 52 }} /> <Box component="span" sx={{ fontSize: '28px' }}>Enviar</Box>
            </BigButton>
            <BigButton onClick={() => onVoiceToggle(true, { brief: true })} color="#fff" bg="#3a2806" border="#ffb300"
              title="Detener y enviar pidiendo una respuesta breve" sx={{ flexDirection: 'column', gap: 0.5, px: 0.5 }}>
              <SendIcon sx={{ fontSize: 52, color: '#ffcc66' }} />
              <Box component="span" sx={{ fontSize: '28px', lineHeight: 1.05 }}>Enviar breve</Box>
              <Box component="span" sx={{ fontSize: '14px', fontWeight: 500, color: '#ffcc66', lineHeight: 1.1, textAlign: 'center' }}>pide respuesta corta</Box>
            </BigButton>
          </Box>
          {/* The native recorder cannot hand the text back for review. */}
          {!inNativeApp() && (
            <BigButton onClick={() => onVoiceToggle(false)} color="#aaa" bg="#141414" border="#333"
              title="Detener y revisar el texto antes de enviarlo" sx={{ flex: 1, fontSize: '17px' }}>
              <ReviewIcon sx={{ fontSize: 26 }} /> Revisar antes de enviar
            </BigButton>
          )}
        </>
      )}
      </Box>
      </Box>
      {ticketing && tickets && (
        <VoiceTickets onClose={() => setTicketing(false)} terminalId={tickets.terminalId} blocked={!!waiting}
          seenBefore={tickets.seen} onSeen={tickets.onSeen} />
      )}
      {reading && replies && (
        <ReplyReader replies={replies} onClose={() => setReading(false)} speaking={speaking} paused={paused} onPause={onPause} />
      )}
      {picking && pick && (
        <ConversationPicker targets={pick.targets} onClose={() => setPicking(false)}
          onPick={(id) => { setPicking(false); pick.go(id); }} />
      )}
    </Box>
  );
}

// A message kept longer than this is not sent without asking.
const ASK_AFTER_MS = 10 * 60 * 1000;
/** The last thing Claude said, to tell whether the conversation moved on. */
function lastReply(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === 'text' && !e.narration && !e.sidechain && e.uuid) return e.uuid;
  }
  return '';
}

function OutboxButton({ main, disabled, onClick, children }) {
  return (
    <Box component="button" type="button" disabled={disabled} onClick={onClick} sx={{
      cursor: 'pointer', fontFamily: 'inherit', fontSize: '11.5px', padding: '4px 12px', borderRadius: 1,
      border: `1px solid ${main ? '#00aa55' : '#555'}`, color: main ? '#9f9' : '#aaa',
      background: main ? 'rgba(0,170,85,0.15)' : 'transparent', '&:disabled': { opacity: 0.5, cursor: 'default' }
    }}>{children}</Box>
  );
}

/* ---------- main view ---------- */

export default function ClaudeChatView({ terminalId, panelId, panelName, voiceNav, isActive, onNeedsTerminal, recording, onVoiceToggle }) {
  const { socket } = useSocket();
  const [events, setEvents] = useState([]);
  const [error, setError] = useState('');
  const [title, setTitle] = useState('');
  const scrollRef = useRef(null);
  const stickRef = useRef(true);
  const fileRef = useRef(null);
  // Where the loaded stretch of the transcript begins ({ file, start, more }).
  const olderRef = useRef(null);
  const [olderInfo, setOlderInfo] = useState(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  const [olderError, setOlderError] = useState('');
  const anchorRef = useRef(null);
  const orphansRef = useRef(new Map());
  const [speaking, setSpeaking] = useState(false);
  // Paused mid-reply: the piece keeps its place and the rest of the queue
  // waits behind it; `speaking` stays true until it is read or dropped.
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  // The piece is being read by the browser's own voice (the server's failed):
  // pause and resume go to that, not to the audio element.
  const fallbackRef = useRef(false);
  const [speechError, setSpeechError] = useState('');
  const [claudeSuggestion, setSuggestion] = useState('');
  // When Claude Code suggests nothing, the server may have asked OpenAI for
  // a reply (from Claude's last message and your recent ones here). Claude
  // Code's own always wins.
  const [aiSuggestion, setAiSuggestion] = useState('');
  const suggestion = claudeSuggestion || aiSuggestion;
  const suggestionFromAi = !claudeSuggestion && !!aiSuggestion;
  // Counts the replies that arrive live (not a history): the suggestion is
  // read out once after one, never for one already on screen on opening.
  const [replyTick, setReplyTick] = useState(0);
  const sugOwedRef = useRef(false);
  const [sugSending, setSugSending] = useState(false);
  const [sugSent, setSugSent] = useState('');
  // Put away from the voice card: hidden until another suggestion comes.
  const [sugDismissed, setSugDismissed] = useState('');
  // A tool permission prompt read off the terminal screen, answered from here
  // by sending its number to the pane.
  const [permission, setPermission] = useState(null);
  // Where a question picker stands on screen: which step shows, where the
  // cursor is, what is ticked, and whether it reached the final review.
  const [picker, setPicker] = useState(null);
  // Claude Code's own status line (model, context used…), read off the pane.
  const [statusLine, setStatusLine] = useState(null);
  // Claude Code busy with a prompt (spinner line on screen). Esc or the stop
  // button sends it Escape, which is how the terminal interrupts it.
  const [working, setWorking] = useState(false);
  // The link to the server as the thread sees it: 'ok', 'sync' (waiting for a
  // fresh history) or 'down' (disconnected for a while, or the history is slow
  // to come). 'quiet' is a link just lost, before there is anything to say.
  const [link, setLink] = useState('ok');
  const linkReadyRef = useRef(() => {});
  // Messages you typed that Claude has not taken yet (the "❯" lines under
  // its spinner in the terminal).
  const pendingRef = useRef([]);
  const [queued, setQueued] = useState([]);
  const [activity, setActivity] = useState('');
  const interrupt = () => {
    if (!socket) return;
    socket.emit('send-keys', { terminalId, keys: '\x1b' });
    setWorking(false);
  };
  const answerPermission = (n) => {
    if (!socket) return;
    socket.emit('send-keys', { terminalId, keys: String(n) });
    setPermission(null);
  };
  // Answering a picker from here does what your fingers would: Down to the
  // option, Space to tick (multi-select), Enter to confirm. Then the tool's
  // result shows up in the transcript and the banner goes; if it does not,
  // the terminal gets to sort it out.
  const [picked, setPicked] = useState(new Set());
  // What you write as your own answer to the step showing.
  const [otherText, setOtherText] = useState('');
  const [answering, setAnswering] = useState(false);
  const [answerFailed, setAnswerFailed] = useState(false);
  // While keys go out the screen changes under them; a reading taken halfway
  // must not end the wait. Whatever the screen shows once they are all sent
  // does.
  const sendingRef = useRef(false);
  const pickerKeyRef = useRef('');
  const sendSeq = async (keys) => {
    sendingRef.current = true;
    const before = pickerKeyRef.current;
    try {
      for (const k of keys) {
        socket.emit('send-keys', { terminalId, keys: k });
        await new Promise(r => setTimeout(r, 70));
      }
    } finally { sendingRef.current = false; }
    // The next reading after this ends the wait (effect below). If the final
    // screen was already read while keys were still going out, no reading
    // will differ from it: settle on it after a moment.
    setTimeout(() => {
      if (!sendingRef.current && pickerKeyRef.current !== before) { setAnswering(false); setAnswerFailed(false); }
    }, 1500);
  };
  const moveKeys = (from, to) => {
    const k = [];
    for (let i = from; i < to; i++) k.push('\x1b[B');
    for (let i = from; i > to; i--) k.push('\x1b[A');
    return k;
  };
  // One step of the picker, starting from where its cursor is on screen. A
  // single choice is Enter on it, which also moves the picker on to the next
  // step. In a multi-select Enter ticks like Space does, so tick only what
  // differs from the screen, then Enter on the row under "Type something":
  // Next, or Submit when it is the only question.
  // A written answer goes on the "Type something" row, right under the
  // options: typing there replaces its label (and ticks it in a multi-select).
  const answerStep = async ({ q, indexes, from, ticked, text }) => {
    const typed = String(text || '').replace(/\s+/g, ' ').trim();
    if (!socket || (!indexes.length && !typed)) return;
    setAnswering(true); setAnswerFailed(false);
    const n = q.options.length;
    const seq = [];
    let pos = from;
    if (!q.multiSelect) {
      if (typed) seq.push(...moveKeys(pos, n), typed, '\r');
      else seq.push(...moveKeys(pos, indexes[0]), '\r');
    } else {
      const want = new Set(indexes);
      const have = new Set(ticked);
      const flip = [...new Set([...want, ...have])].filter(i => want.has(i) !== have.has(i)).sort((a, b) => a - b);
      for (const i of flip) { seq.push(...moveKeys(pos, i), ' '); pos = i; }
      if (typed) { seq.push(...moveKeys(pos, n), typed); pos = n; }
      seq.push(...moveKeys(pos, n + 1), '\r');
    }
    await sendSeq(seq);
  };
  // "Chat about this", the last row: closes the picker without answering and
  // Claude asks what you want to talk over. It sits under "Type something",
  // and in a multi-select under the Next/Submit row as well.
  const chatAbout = async ({ q, from }) => {
    if (!socket) return;
    setAnswering(true); setAnswerFailed(false);
    await sendSeq([...moveKeys(from, q.options.length + (q.multiSelect ? 2 : 1)), '\r']);
  };
  // The review after the last step: "1. Submit answers" sends them all.
  const submitReview = async (from) => {
    if (!socket) return;
    setAnswering(true); setAnswerFailed(false);
    await sendSeq([...moveKeys(from || 0, 0), '\r']);
  };

  // Remembered per device: you want this on the phone with headphones, not
  // necessarily on the desktop.
  const [autoSpeak, setAutoSpeak] = useState(() => {
    try { return localStorage.getItem('muxterm-autospeak') === '1'; } catch (e) { return false; }
  });
  const spokenRef = useRef(new Set());
  // The first history after opening is never read aloud; a later one (the
  // socket came back) reads what arrived while it was down.
  const primedRef = useRef(false);
  const audioRef = useRef(null);
  // Pieces waiting to be read: { text, url } with url a promise once fetched.
  const queueRef = useRef([]);
  const playingRef = useRef(false);
  // Bumped by "stop": a piece still downloading or playing for an older
  // generation must not carry on afterwards.
  const genRef = useRef(0);
  // The pieces of this reading already heard, and the one playing: Atrás
  // past the start of a piece goes back into the one before it.
  const playedRef = useRef([]);
  const currentItemRef = useRef(null);
  const rewindRef = useRef(false);
  // Ends the piece playing now, so "stop" does not leave it waiting forever.
  const finishRef = useRef(null);
  const silentUri = useMemo(() => { try { return silentLoopUri(); } catch (e) { return ''; } }, []);

  const enqueueSpeechRef = useRef(() => {});
  const [voiceMode, setVoiceMode] = useState(() => {
    try { return localStorage.getItem('muxterm-voicemode') === '1'; } catch (e) { return false; }
  });
  // One switch for the whole device: every conversation on screen follows
  // it, and the ones opened later read it on mounting.
  const setVoice = (on) => {
    try { localStorage.setItem('muxterm-voicemode', on ? '1' : '0'); } catch (e) {}
    setVoiceMode(on);
    try { window.dispatchEvent(new CustomEvent('muxterm-voicemode', { detail: on })); } catch (e) {}
  };
  useEffect(() => {
    const onChange = (e) => setVoiceMode(!!e.detail);
    window.addEventListener('muxterm-voicemode', onChange);
    return () => window.removeEventListener('muxterm-voicemode', onChange);
  }, []);
  const autoSpeakRef = useRef(autoSpeak);
  useEffect(() => { autoSpeakRef.current = autoSpeak; }, [autoSpeak]);

  const [rate, setRate] = useState(readSpeed);
  const rateRef = useRef(rate);
  const cycleRate = () => {
    const next = SPEEDS[(SPEEDS.indexOf(rateRef.current) + 1) % SPEEDS.length];
    try { localStorage.setItem('muxterm-voicespeed', String(next)); } catch (e) {}
    try { window.dispatchEvent(new CustomEvent('muxterm-voicespeed', { detail: next })); } catch (e) {}
  };
  useEffect(() => {
    const onChange = (e) => setRate(SPEEDS.includes(e.detail) ? e.detail : 1);
    window.addEventListener('muxterm-voicespeed', onChange);
    return () => window.removeEventListener('muxterm-voicespeed', onChange);
  }, []);
  // At once, on what is playing too. The default carries it over a new
  // source: loading one resets the rate to the default.
  useEffect(() => {
    rateRef.current = rate;
    const a = audioRef.current;
    if (a) { try { a.defaultPlaybackRate = rate; a.playbackRate = rate; } catch (e) {} }
  }, [rate]);

  // ---- opening from this device's copy ----
  // `cachedRef`: what is on screen is the copy, replaced whole by the first
  // history (merging would hide a gap). `freshRef`: the thread is up to date.
  const cachedRef = useRef(false);
  const freshRef = useRef(false);
  // …and that is what is on screen: only then can the outbox tell whether
  // the conversation moved on.
  const shownRef = useRef(false);
  const threadRef = useRef([]);
  const titleRef = useRef('');
  threadRef.current = events;
  titleRef.current = title;
  useEffect(() => {
    let alive = true;
    loadThread(terminalId).then(t => {
      if (!alive || freshRef.current || !t || !t.events.length) return;
      setEvents(prev => {
        if (prev.length || freshRef.current) return prev;
        cachedRef.current = true;
        return t.events;
      });
      if (t.title) setTitle(prev => prev || t.title);
    });
    return () => { alive = false; };
  }, [terminalId]);
  const keepThread = useCallback(() => {
    if (freshRef.current && threadRef.current.length) saveThread(terminalId, { events: threadRef.current, title: titleRef.current });
  }, [terminalId]);
  useEffect(() => {
    if (!events.length || cachedRef.current) return;
    const t = setTimeout(keepThread, 1500);
    return () => clearTimeout(t);
  }, [events, title, keepThread]);
  useEffect(() => {
    const h = () => { if (document.visibilityState === 'hidden') keepThread(); };
    document.addEventListener('visibilitychange', h);
    return () => document.removeEventListener('visibilitychange', h);
  }, [keepThread]);

  // ---- messages written without connection ----
  const [outbox, setOutbox] = useState(() => outboxFor(terminalId));
  const [editing, setEditing] = useState(null);
  useEffect(() => { const load = () => setOutbox(outboxFor(terminalId)); load(); return onOutbox(load); }, [terminalId]);
  const queueMessage = (id, text) => outboxAdd({ id, terminalId, text, createdAt: Date.now(), after: lastReply(threadRef.current), state: 'waiting' });
  const flushingRef = useRef(false);
  const flushOutbox = useCallback(async () => {
    if (flushingRef.current || !freshRef.current || !shownRef.current) return;
    if (!outboxFor(terminalId).some(m => m.state === 'waiting')) return;
    flushingRef.current = true;
    try {
      // Whether each may still go on its own is settled before the first one
      // does: Claude's answer to it must not hold the ones behind.
      const go = [];
      for (const m of outboxFor(terminalId).filter(x => x.state === 'waiting')) {
        // Timed out earlier, but it may have landed.
        const c = await postMessage({ id: m.id, terminalId, check: true });
        if (!c.ok) return;
        if (c.delivered) { outboxRemove(m.id); continue; }
        if (!m.cleared) {
          const why = Date.now() - m.createdAt > ASK_AFTER_MS ? 'Lo escribiste hace un rato.'
            : lastReply(threadRef.current) !== m.after ? 'Claude respondió algo más después de que lo escribiste.' : '';
          if (why) { outboxUpdate(m.id, { state: 'review', why }); continue; }
          outboxUpdate(m.id, { cleared: true });
        }
        go.push(m);
      }
      for (const m of go) {
        if (!freshRef.current) return;
        if (!outboxFor(terminalId).some(x => x.id === m.id && x.state === 'waiting')) continue;   // put away meanwhile
        const r = await postMessage({ id: m.id, terminalId, text: m.text, queued: true });
        if (!r.reached) return;
        if (!r.ok) { outboxUpdate(m.id, { state: 'review', why: `${r.message}.` }); continue; }
        outboxRemove(m.id);
        stickRef.current = true;
        // The server presses Enter a moment after typing: the next text must
        // not land on the same line.
        await new Promise(res => setTimeout(res, 2500));
      }
    } finally { flushingRef.current = false; }
  }, [terminalId]);
  const flushOutboxRef = useRef(flushOutbox);
  flushOutboxRef.current = flushOutbox;
  useEffect(() => {
    if (!freshRef.current || cachedRef.current) return;
    shownRef.current = true;
    flushOutboxRef.current();
  }, [events, error]);
  const hasWaiting = outbox.some(m => m.state === 'waiting');
  useEffect(() => {
    if (!hasWaiting) return;
    const t = setInterval(() => flushOutboxRef.current(), 5000);
    return () => clearInterval(t);
  }, [hasWaiting]);
  const [reviewSending, setReviewSending] = useState('');
  const sendReviewed = async (m) => {
    if (reviewSending) return;
    setReviewSending(m.id);
    const r = await postMessage({ id: m.id, terminalId, text: m.text, queued: true });
    setReviewSending('');
    if (r.ok) { outboxRemove(m.id); stickRef.current = true; }
    else outboxUpdate(m.id, { why: r.reached ? `${r.message}.` : 'Sigue sin conexión; inténtalo de nuevo.' });
  };

  const merge = useCallback((incoming) => {
    setEvents(prev => foldEvents(prev.slice(), incoming, orphansRef.current, setTitle).slice(-MAX_THREAD));
  }, []);

  // "Cargar anteriores": the server answers with the stretch of the
  // transcript before `start`, which goes in front of what is shown while
  // the view stays on what you were reading.
  const loadOlder = useCallback(() => {
    const o = olderRef.current;
    if (!socket || !o || !o.more || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true); setOlderError('');
    let done = false;
    const finish = () => { done = true; loadingOlderRef.current = false; setLoadingOlder(false); };
    const timer = setTimeout(() => { if (!done) { finish(); setOlderError('El servidor no respondió; inténtalo de nuevo.'); } }, 20000);
    socket.emit('claude-older', { terminalId, file: o.file, before: o.start }, (res) => {
      if (done) return;
      clearTimeout(timer); finish();
      if (!res || res.error) {
        setOlderError(res && res.error === 'stale' ? 'La sesión cambió de archivo; ya estás viendo la nueva.' : 'No se pudo cargar lo anterior.');
        return;
      }
      if (res.file !== fileRef.current) return;
      const el = scrollRef.current;
      if (el) anchorRef.current = { height: el.scrollHeight, top: el.scrollTop };
      setEvents(prev => {
        const older = foldEvents([], res.events, orphansRef.current, null);
        const have = new Set(prev.filter(e => e.uuid).map(evKey));
        return [...older.filter(e => !(e.uuid && have.has(evKey(e)))), ...prev];
      });
      olderRef.current = { file: res.file, start: res.start, more: res.more };
      setOlderInfo(olderRef.current);
    });
  }, [socket, terminalId]);

  // ---- Search in the whole conversation ----
  // The server searches the transcript, not the stretch loaded here. A
  // result already in the thread is scrolled to and marked; one further back
  // opens in the reader, fed from the server's index, so the live thread is
  // never stretched (and trimmed) to reach it.
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState(null);       // { file, gen, count, hits, words }
  const [searching, setSearching] = useState(false);
  const [searchNote, setSearchNote] = useState('');
  const [hitAt, setHitAt] = useState(0);
  const [reader, setReader] = useState(null);     // { file, gen, from, to, items, focus, words }
  const [readerBusy, setReaderBusy] = useState(false);
  const searchSeqRef = useRef(0);
  const ctxSeqRef = useRef(0);
  const searchInputRef = useRef(null);
  const readerRef = useRef(null);
  const readerScrollRef = useRef(null);           // 'focus', or { height, top } after "Ver anteriores"
  const pendingHitRef = useRef(null);
  const markedRef = useRef(null);                 // { hit, words } marked in the thread now
  const [hitTick, setHitTick] = useState(0);
  const eventsRef = useRef(events);
  useEffect(() => { eventsRef.current = events; }, [events]);
  // One highlight name per view: two panels in modo conversación each mark their own.
  const hlName = useMemo(() => `chs${Math.random().toString(36).slice(2, 8)}`, []);

  const ask = useCallback((name, payload, ms = 30000) => new Promise((resolve) => {
    if (!socket) return resolve({ error: 'offline' });
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; resolve({ error: 'timeout' }); } }, ms);
    socket.emit(name, payload, (res) => {
      if (done) return;
      done = true; clearTimeout(t);
      resolve(res || { error: 'empty' });
    });
  }), [socket]);

  const showHit = useCallback(async (f, i) => {
    const hit = f && f.hits[i];
    if (!hit) return;
    setHitAt(i);
    setSearchNote('');
    const seq = ++ctxSeqRef.current;
    if (eventsRef.current.some(e => e.uuid === hit.uuid && e.kind === hit.kind)) {
      setReader(null);
      pendingHitRef.current = { hit, words: f.words };
      setHitTick(t => t + 1);
      return;
    }
    setReaderBusy(true);
    const res = await ask('claude-search-context', { terminalId, file: f.file, gen: f.gen, pos: hit.pos });
    if (seq !== ctxSeqRef.current) return;
    setReaderBusy(false);
    if (res.error) {
      setSearchNote(res.error === 'stale' ? 'La conversación cambió desde la búsqueda; búscalo de nuevo.' : 'No se pudo abrir ese punto de la conversación.');
      return;
    }
    readerScrollRef.current = 'focus';
    markedRef.current = null;
    setReader({ ...res, focus: hit.pos, words: f.words });
  }, [ask, terminalId]);

  const runSearch = useCallback(async (q) => {
    const seq = ++searchSeqRef.current;
    if (!queryWords(q).length) {
      ctxSeqRef.current++; markedRef.current = null;
      setFound(null); setSearching(false); setSearchNote(''); setReader(null); setReaderBusy(false);
      setHighlight(hlName, []);
      return;
    }
    setSearching(true); setSearchNote('');
    // The first search in a long conversation builds the server's index:
    // seconds on a transcript of a gigabyte.
    const res = await ask('claude-search', { terminalId, q }, 60000);
    if (seq !== searchSeqRef.current) return;
    setSearching(false);
    if (res.error) {
      setFound(null);
      setSearchNote(res.error === 'timeout' ? 'El servidor no respondió; inténtalo de nuevo.' : 'No se pudo buscar en esta conversación.');
      return;
    }
    setFound(res);
    if (res.hits.length) showHit(res, 0);
    else { ctxSeqRef.current++; markedRef.current = null; setReader(null); setReaderBusy(false); setHighlight(hlName, []); }
  }, [ask, terminalId, hlName, showHit]);

  const foundRef = useRef(null);
  useEffect(() => { foundRef.current = found; }, [found]);
  useEffect(() => {
    if (!searchOpen) return;
    const t = setTimeout(() => {
      // Enter already ran this very search: running it again would take
      // the result you moved to back to the newest.
      const f = foundRef.current;
      if (f && f.words && f.words.join(' ') === queryWords(query).join(' ')) return;
      runSearch(query);
    }, 400);
    return () => clearTimeout(t);
  }, [query, searchOpen, runSearch]);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    setTimeout(() => { try { searchInputRef.current && searchInputRef.current.focus(); searchInputRef.current.select(); } catch (e) {} }, 0);
    // Start building the index while the query is being typed.
    if (socket && terminalId) socket.emit('claude-search', { terminalId, q: '' }, () => {});
  }, [socket, terminalId]);

  const closeSearch = useCallback(() => {
    searchSeqRef.current++; ctxSeqRef.current++; markedRef.current = null;
    setSearchOpen(false); setQuery(''); setFound(null); setSearching(false);
    setSearchNote(''); setReader(null); setReaderBusy(false);
    setHighlight(hlName, []);
  }, [hlName]);

  // Another terminal is another conversation.
  useEffect(() => { closeSearch(); }, [terminalId, closeSearch]);
  useEffect(() => () => setHighlight(hlName, []), [hlName]);

  const stepHit = (d) => {
    if (!found || !found.hits.length) return;
    const i = hitAt + d;
    if (i < 0 || i >= found.hits.length) return;
    showHit(found, i);
  };

  const onSearchKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSearch(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      // Typed and not searched yet: search now rather than wait out the pause.
      if (!found || !found.words || found.words.join(' ') !== queryWords(query).join(' ')) { runSearch(query); return; }
      stepHit(e.shiftKey ? -1 : 1);
    }
  };

  // A result in the thread: bring it into view and mark the words in it.
  useLayoutEffect(() => {
    const p = pendingHitRef.current;
    const root = scrollRef.current;
    if (!p || reader || !root) return;
    pendingHitRef.current = null;
    let nodes = [];
    try { nodes = [...root.querySelectorAll(`[data-ev="${CSS.escape(p.hit.uuid)}"]`)]; } catch (e) {}
    if (!nodes.length) return;
    const node = nodes.find(n => p.words.every(w => fold(n.textContent).includes(w))) || nodes[0];
    node.scrollIntoView({ block: 'center' });
    stickRef.current = false;
    markedRef.current = p;
    setHighlight(hlName, rangesIn(node, p.words));
    try {
      node.animate([{ boxShadow: '0 0 0 2px rgba(255,196,0,0.7)' }, { boxShadow: '0 0 0 2px rgba(255,196,0,0)' }], { duration: 1800, easing: 'ease-out' });
    } catch (e) {}
  }, [hitTick, reader, hlName]);

  // Nodes are keyed by position, so "Cargar anteriores" or a new event can
  // put other text where the marked one was: find it again, or unmark.
  useLayoutEffect(() => {
    const m = markedRef.current;
    const root = scrollRef.current;
    if (!m || reader || !root) return;
    let nodes = [];
    try { nodes = [...root.querySelectorAll(`[data-ev="${CSS.escape(m.hit.uuid)}"]`)]; } catch (e) {}
    const node = nodes.find(n => m.words.every(w => fold(n.textContent).includes(w))) || nodes[0];
    if (node) setHighlight(hlName, rangesIn(node, m.words));
    else { markedRef.current = null; setHighlight(hlName, []); }
  }, [events, reader, hlName]);

  // The reader: open on the result, keep the place when more goes in above,
  // and mark the words in everything it shows.
  useLayoutEffect(() => {
    const el = readerRef.current;
    if (!reader || !el) return;
    const want = readerScrollRef.current;
    readerScrollRef.current = null;
    if (want === 'focus') {
      const f = el.querySelector(`[data-pos="${reader.focus}"]`);
      if (f) f.scrollIntoView({ block: 'center' });
    } else if (want && typeof want === 'object') {
      el.scrollTop = want.top + (el.scrollHeight - want.height);
    }
    setHighlight(hlName, rangesIn(el, reader.words));
  }, [reader, hlName]);

  const extendReader = async (dir) => {
    if (!reader || readerBusy) return;
    const seq = ++ctxSeqRef.current;
    setReaderBusy(true);
    const res = await ask('claude-search-context', dir < 0
      ? { terminalId, file: reader.file, gen: reader.gen, pos: reader.from, before: 20, after: 0 }
      : { terminalId, file: reader.file, gen: reader.gen, pos: reader.to - 1, before: 0, after: 20 });
    if (seq !== ctxSeqRef.current) return;
    setReaderBusy(false);
    if (res.error) { setSearchNote('No se pudo cargar más; busca de nuevo.'); return; }
    const el = readerRef.current;
    if (dir < 0 && el) readerScrollRef.current = { height: el.scrollHeight, top: el.scrollTop };
    setReader(r => {
      if (!r) return r;
      const have = new Set(r.items.map(it => it.pos));
      const more = res.items.filter(it => !have.has(it.pos));
      const items = dir < 0 ? [...more, ...r.items] : [...r.items, ...more];
      return { ...r, items, from: Math.min(r.from, res.from), to: Math.max(r.to, res.to), entries: res.entries };
    });
  };

  // Keep what you were reading in place when older items go in above it.
  useLayoutEffect(() => {
    const a = anchorRef.current, el = scrollRef.current;
    if (!a || !el) return;
    anchorRef.current = null;
    el.scrollTop = a.top + (el.scrollHeight - a.height);
  }, [events]);

  useEffect(() => {
    if (!socket || !terminalId) return;
    primedRef.current = false;
    const onEvents = (payload) => {
      if (!payload || payload.terminalId !== terminalId) return;
      if (payload.backlog || payload.error) linkReadyRef.current();
      if (payload.error) {
        // No session to follow: the copy is of one that ended.
        if (cachedRef.current) { cachedRef.current = false; setEvents([]); }
        freshRef.current = true; shownRef.current = true;
        setError(payload.error); return;
      }
      setError('');
      // Before the history below moves fileRef on to a new transcript.
      const sameFile = !!(payload.file && fileRef.current === payload.file);
      if (typeof payload.suggestion === 'string') setSuggestion(payload.suggestion);
      if ('aiSuggestion' in payload) setAiSuggestion(payload.aiSuggestion || '');
      if ('permission' in payload) setPermission(payload.permission || null);
      if ('picker' in payload) setPicker(payload.picker || null);
      if ('status' in payload) setStatusLine(payload.status || null);
      if ('working' in payload) setWorking(!!payload.working);
      if ('activity' in payload) setActivity(payload.activity || '');
      // A reconnect re-sends the whole backlog. Clearing it made the
      // conversation blank and redraw, which is the flicker you see on coming
      // back to the tab. The merge dedupes by uuid, so only wipe when the
      // transcript itself changed (a /clear starts a new file).
      if (payload.backlog) {
        if (cachedRef.current || (payload.file && fileRef.current && payload.file !== fileRef.current)) setEvents([]);
        cachedRef.current = false;
        freshRef.current = true;
        shownRef.current = false;   // until it is painted (effect above)
        if (payload.file) fileRef.current = payload.file;
        if (payload.file) {
          // A reconnect re-sends only the recent stretch: keep the older
          // start if "Cargar anteriores" already went further back.
          const o = olderRef.current;
          const same = o && o.file === payload.file;
          if (!same) orphansRef.current = new Map();
          const got = typeof payload.start === 'number' ? payload.start : 0;
          const start = same ? Math.min(o.start, got) : got;
          olderRef.current = { file: payload.file, start, more: start > 0 };
          setOlderInfo(olderRef.current);
          setOlderError('');
        }
      }
      const incoming = payload.events || [];
      // The history rebuilds the queue from scratch; what follows updates it.
      if (payload.backlog || incoming.length) {
        const q = foldQueue(payload.backlog ? [] : pendingRef.current, incoming);
        if (q !== pendingRef.current) {
          const before = shownQueue(pendingRef.current), after = shownQueue(q);
          pendingRef.current = q;
          if (before.length !== after.length || before.some((e, i) => e.text !== after[i].text)) setQueued(after);
        }
      }
      // Every reply is marked as heard whether or not AUTO is on, so turning
      // it on later never reads old ones.
      const fresh = [];
      for (const ev of incoming) {
        if (ev.kind !== 'text' || !ev.text) continue;
        const k = (ev.uuid || '') + ':' + ev.text.length;
        if (spokenRef.current.has(k)) continue;
        spokenRef.current.add(k);
        if (!ev.narration) fresh.push(ev);
      }
      const toRead = repliesToRead(fresh, { backlog: !!payload.backlog, primed: primedRef.current, sameFile });
      if (payload.backlog) primedRef.current = true;
      if (toRead.length) { sugOwedRef.current = true; setReplyTick(n => n + 1); }
      // No visibility check: reading with the screen off is the point, and
      // the audio element is what makes it possible.
      if (autoSpeakRef.current) {
        for (const ev of toRead) {
          const t = toSpeech(ev.text);
          if (t) enqueueSpeechRef.current(t);
        }
      }
      merge(incoming);
    };
    // The server drops the watch when the socket disconnects (a suspended
    // phone does that constantly), and socket.io reuses the same object on
    // reconnect, so nothing here would re-run. Re-subscribe on every connect
    // or the view goes quiet without saying so.
    // Until a fresh history arrives the thread on screen may be behind, and
    // it has to say so: it looked current while it was seconds stale.
    // Shown only past 400 ms: a history that lands at once needs no notice,
    // and dimming for it would flicker.
    // A phone cuts the link each time you leave the app and has it back in a
    // second or two: that is an update, not an outage. `lostAt` is since when
    // you have been looking at a lost link; only past OUTAGE_MS is it said.
    const OUTAGE_MS = 5000;
    let showTimer = null, slowTimer = null, lostAt = 0;
    const clearTimers = () => { clearTimeout(showTimer); clearTimeout(slowTimer); };
    const syncing = (slowMs = 8000) => {
      clearTimers();
      showTimer = setTimeout(() => setLink(l => (l === 'ok' || l === 'quiet' ? 'sync' : l)), 400);
      // Not while hidden: it would be the first thing seen on coming back.
      slowTimer = setTimeout(() => { if (document.visibilityState !== 'hidden') setLink('down'); }, slowMs);
    };
    const subscribe = () => { freshRef.current = false; shownRef.current = false; syncing(); if (socket.connected) socket.emit('claude-watch', { terminalId }); };
    const onDown = () => { keepThread(); freshRef.current = false; shownRef.current = false;
      if (!lostAt) lostAt = Date.now();
      // Set at once, though not shown: the composer queues from here on.
      setLink(l => (l === 'ok' ? 'quiet' : l));
      syncing(Math.max(0, lostAt + OUTAGE_MS - Date.now()));
    };
    // Back from the screen off, the socket can be dead without knowing it yet,
    // and a live one that is already watching gets no new history. Asking
    // again (unwatch, then watch) brings one either way, and the notice stays
    // up until it lands.
    let hiddenAt = 0;
    const onVisible = () => {
      if (document.visibilityState === 'hidden') { hiddenAt = tickAt = Date.now(); slept = false; return; }
      noteTick();
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      // The wait counts from now, not from when it was lost behind your back.
      if (!socket.connected) {
        lostAt = Date.now();
        setLink(l => (l === 'down' ? 'sync' : l));
        syncing(OUTAGE_MS);
        return;   // the reconnection asks for the history
      }
      // A desktop tab is not frozen in the background; only a phone needs it.
      if (away < 5000 || !onPhone()) return;
      const again = () => {
        socket.emit('claude-unwatch', { terminalId });
        // The composer queues until the history lands, and has to know.
        setLink(l => (l === 'ok' ? 'quiet' : l));
        subscribe();
      };
      // It never stopped listening (the Android app keeps it awake): nothing
      // was missed, and half a megabyte of history again would only show a
      // notice. A question any server answers proves the link; no answer, ask.
      if (!slept && freshRef.current && Date.now() - heardAt < 30000) {
        socket.timeout(4000).emit('claude-older', {}, (err) => { if (err && live && socket.connected) again(); });
        return;
      }
      again();
    };
    // A frozen or throttled page misses its ticks.
    let live = true, slept = false, tickAt = Date.now();
    const noteTick = () => { const now = Date.now(); if (now - tickAt > 15000) slept = true; tickAt = now; };
    const ticker = setInterval(noteTick, 5000);
    linkReadyRef.current = () => { clearTimers(); lostAt = 0; setLink('ok'); };
    socket.on('claude-events', onEvents);
    // The server pings every 25 s.
    let heardAt = socket.connected ? Date.now() : 0;
    const onConnect = () => { heardAt = Date.now(); subscribe(); };
    const onPing = () => { heardAt = Date.now(); };
    socket.on('connect', onConnect);
    socket.io.on('ping', onPing);
    socket.on('disconnect', onDown);
    document.addEventListener('visibilitychange', onVisible);
    subscribe();
    return () => {
      live = false;
      clearInterval(ticker);
      clearTimers();
      socket.off('claude-events', onEvents);
      socket.off('connect', onConnect);
      socket.io.off('ping', onPing);
      socket.off('disconnect', onDown);
      document.removeEventListener('visibilitychange', onVisible);
      socket.emit('claude-unwatch', { terminalId });
    };
  }, [socket, terminalId, merge]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [events, queued]);

  // Between replies the element loops near-silence, so the tab keeps a live
  // media session and Android does not freeze it with the screen off. Never
  // while a reply plays: swapping the source then is what cut replies short.
  const keepAlive = useCallback(() => {
    if (inNativeApp()) return;   // the app's service already holds it
    const a = audioRef.current;
    if (!a || !autoSpeakRef.current || !silentUri || playingRef.current) return;
    try {
      a.loop = true;
      a.volume = 0.05;
      if (a.src !== silentUri) a.src = silentUri;
      a.play().catch(() => {});
    } catch (e) {}
  }, [silentUri]);

  const playNext = useCallback(async () => {
    const a = audioRef.current;
    if (!a || playingRef.current) return;
    const item = queueRef.current.shift();
    if (!item) { keepAlive(); return; }
    currentItemRef.current = item;

    const gen = genRef.current;
    playingRef.current = true;
    setSpeaking(true);
    let url = null;
    try {
      url = await fetchFor(item);
      if (gen !== genRef.current) return;          // stopped while it downloaded
      // The next piece downloads while this one plays: no silence between them.
      if (queueRef.current[0]) fetchFor(queueRef.current[0]);
      a.loop = false;
      a.volume = 1;
      try { a.preservesPitch = true; a.defaultPlaybackRate = rateRef.current; } catch (e) {}
      a.src = url;
      try { a.playbackRate = rateRef.current; } catch (e) {}
      // Come back to from the piece after it (Atrás): start that far from its end.
      if (item.fromEnd) {
        const back = item.fromEnd;
        // Only this piece: if it fails before loading, the next must not be moved.
        const place = () => { try { if (a.src === url && isFinite(a.duration)) a.currentTime = Math.max(0, a.duration - back); } catch (e) {} };
        if (a.readyState >= 1) place(); else a.addEventListener('loadedmetadata', place, { once: true });
      }
      if ('mediaSession' in navigator) {
        try {
          navigator.mediaSession.metadata = new window.MediaMetadata({
            title: 'Respuesta de Claude', artist: 'muxterm'
          });
        } catch (e) {}
      }
      // Paused while it downloaded: it waits loaded, at the start.
      if (!pausedRef.current) {
        // A pause while play() is still starting rejects it (AbortError):
        // that is the pause, not a failure to fall back from.
        try { await a.play(); } catch (err) { if (!pausedRef.current) throw err; }
      }
      await new Promise((resolve) => {
        let retry = null;
        // Android pauses us for a notification sound or a call. That used to
        // empty the whole queue; now the piece carries on once it has passed,
        // and if it cannot, the next one plays. A pause you asked for stays.
        const onPause = () => {
          if (a.ended || pausedRef.current) return;
          clearTimeout(retry);
          retry = setTimeout(() => {
            if (gen !== genRef.current || !a.paused || a.ended || pausedRef.current) return;
            a.play().catch(() => { if (!pausedRef.current) done(); });
          }, 2500);
        };
        const done = () => {
          clearTimeout(retry);
          a.removeEventListener('pause', onPause);
          a.onended = null;
          a.onerror = null;
          finishRef.current = null;
          resolve();
        };
        a.addEventListener('pause', onPause);
        a.onended = done;
        a.onerror = done;
        finishRef.current = done;
      });
      if (gen === genRef.current) {
        if (rewindRef.current) rewindRef.current = false;
        else playedRef.current = [...playedRef.current.slice(-15), item];
      }
    } catch (e) {
      if (gen !== genRef.current) return;
      // Falling back to the browser voice only helps while the screen is on,
      // which is exactly when it is still allowed to speak.
      if (document.visibilityState === 'visible' && speechSupported()) {
        fallbackRef.current = true;
        try { audioRef.current.pause(); } catch (err) {}
        await new Promise((resolve) => {
          speak(item.text, { onEnd: resolve, onError: resolve, rate: rateRef.current });
          if (pausedRef.current) setTimeout(() => { try { window.speechSynthesis.pause(); } catch (err) {} }, 0);
        });
        fallbackRef.current = false;
      } else {
        setSpeechError(((e && e.message) || 'No se pudo reproducir la voz')
          + (e && (e.network || e.final) ? '' : '. Revisa en Ajustes de Android → Texto a voz que haya una voz instalada'));
        setTimeout(() => setSpeechError(''), 6000);
      }
    } finally {
      if (gen === genRef.current) { playingRef.current = false; setSpeaking(false); }
    }
    if (gen !== genRef.current) return;
    if (queueRef.current.length) playNext(); else keepAlive();
  }, [keepAlive]);

  const enqueueSpeech = useCallback((text) => {
    if (!text) return;
    // Long replies go in pieces: the server reads at most 4000 characters, and
    // anything past that used to be dropped mid-sentence.
    for (const piece of speechChunks(text)) queueRef.current.push({ text: piece, url: null });
    // Arriving while another plays: start downloading now, not when it ends.
    if (playingRef.current && queueRef.current[0]) fetchFor(queueRef.current[0]);
    playNext();
  }, [playNext]);

  // Stops the reading and drops what was waiting. `idle` leaves the element
  // quiet instead of going back to the near-silent loop (AUTO switched off).
  const stopAll = useCallback((idle) => {
    genRef.current += 1;
    queueRef.current = [];
    playedRef.current = [];
    rewindRef.current = false;
    stopSpeaking();
    const a = audioRef.current;
    if (a) { try { a.pause(); } catch (e) {} }
    if (finishRef.current) finishRef.current();
    playingRef.current = false;
    pausedRef.current = false;
    fallbackRef.current = false;
    setPaused(false);
    setSpeaking(false);
    if (idle !== true) keepAlive();
  }, [keepAlive]);

  // Pause and carry on from the same point. New replies that arrive in the
  // meantime wait in the queue behind the paused one.
  const pauseReading = useCallback(() => {
    if (!playingRef.current || pausedRef.current) return;
    pausedRef.current = true;
    setPaused(true);
    const a = audioRef.current;
    if (fallbackRef.current) { try { window.speechSynthesis.pause(); } catch (e) {} }
    else if (a) { try { a.pause(); } catch (e) {} }
    try { navigator.mediaSession.playbackState = 'paused'; } catch (e) {}
  }, []);

  const resumeReading = useCallback(() => {
    if (!pausedRef.current) return;
    pausedRef.current = false;
    setPaused(false);
    const a = audioRef.current;
    if (fallbackRef.current) { try { window.speechSynthesis.resume(); } catch (e) {} }
    else if (a && a.src && a.paused && !a.ended) {
      a.play().catch(() => { if (!pausedRef.current && finishRef.current) finishRef.current(); });
    }
    try { navigator.mediaSession.playbackState = 'playing'; } catch (e) {}
  }, []);

  const togglePause = () => { if (pausedRef.current) resumeReading(); else pauseReading(); };

  // Ten seconds back or ahead in the piece being read; a pause stays a pause.
  // Back stops at the start of the piece (the ones before it are gone). Ahead
  // past its end goes on to the next piece, or ends the reading after the
  // last. Only once the piece is in the element (finishRef): while it
  // downloads the element still holds the one before. The browser voice,
  // the fallback, cannot seek.
  const seekBy = useCallback((secs) => {
    const a = audioRef.current;
    if (!a || !finishRef.current || fallbackRef.current) return;
    const d = a.duration;
    const t = (a.currentTime || 0) + secs;
    // Back past the start: the piece before, that far from its end, then
    // this one again from the start. Both come from the cache.
    if (secs < 0 && t < 0 && playedRef.current.length && currentItemRef.current) {
      const prev = playedRef.current[playedRef.current.length - 1];
      playedRef.current = playedRef.current.slice(0, -1);
      queueRef.current.unshift({ text: prev.text, url: null, fromEnd: -t }, { text: currentItemRef.current.text, url: null });
      rewindRef.current = true;
      finishRef.current();
      return;
    }
    if (secs > 0 && isFinite(d) && t >= d - 0.25) {
      if (queueRef.current.length) finishRef.current(); else stopAll();
      return;
    }
    try { a.currentTime = Math.max(0, isFinite(d) ? Math.min(t, d) : t); } catch (e) {}
  }, [stopAll]);

  // The phone's media controls (notification, lock screen) pause and resume
  // the reading like the buttons here; stop drops it.
  useEffect(() => {
    if (!autoSpeak || !('mediaSession' in navigator) || inNativeApp()) return;
    const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch (e) {} };
    set('pause', () => pauseReading());
    set('play', () => {
      if (pausedRef.current) { resumeReading(); return; }
      const a = audioRef.current;
      if (a && a.paused) a.play().catch(() => {});
    });
    set('stop', () => stopAll());
    set('seekbackward', (d) => seekBy(-((d && d.seekOffset) || 10)));
    set('seekforward', (d) => seekBy((d && d.seekOffset) || 10));
    return () => { set('pause', null); set('play', null); set('stop', null); set('seekbackward', null); set('seekforward', null); };
  }, [autoSpeak, stopAll, pauseReading, resumeReading, seekBy]);

  const speakLast = () => {
    if (autoSpeakRef.current) keepAlive();   // this tap is a gesture: use it
    if (speaking) { stopAll(); return; }
    const last = [...events].reverse().find(e => e.kind === 'text' && e.text && !e.narration);
    if (!last) return;
    const t = toSpeech(last.text);
    if (!t) return;
    setSpeechError('');
    enqueueSpeech(t);
  };

  const toggleAutoSpeak = () => {
    const next = !autoSpeakRef.current;
    try { localStorage.setItem('muxterm-autospeak', next ? '1' : '0'); } catch (e) {}
    autoSpeakRef.current = next;
    if (next) {
      // Start the audio inside the click: autoplay rules can block a play()
      // that only happens later from an effect.
      keepAlive();
    } else {
      stopAll(true);
      try { navigator.mediaSession.playbackState = 'none'; } catch (e) {}
    }
    setAutoSpeak(next);
  };

  useEffect(() => { enqueueSpeechRef.current = enqueueSpeech; }, [enqueueSpeech]);

  // Landed here from Anterior/Siguiente: say where you are, since the screen
  // is not being read. Runs on mounting too (another window mounts fresh).
  useEffect(() => {
    const arrive = window.__muxtermVoiceArrive;
    if (!isActive || !arrive || arrive.panelId !== panelId || Date.now() - arrive.at > 20000) return;
    window.__muxtermVoiceArrive = null;
    stopAll();
    enqueueSpeech(arrive.text);
  }, [isActive, panelId, stopAll, enqueueSpeech]);

  // What modo voz's reader shows: Claude's replies, the same ones read aloud.
  const replyTexts = useMemo(() => events.filter(e => e.kind === 'text' && e.text && !e.narration).slice(-40).map(e => e.text), [events]);

  const voicePick = voiceNav && voiceNav.targets.length > 1
    ? { targets: voiceNav.targets, back: voiceNav.back && voiceNav.back.id !== panelId ? voiceNav.back : null,
      go: (id) => { if (id === panelId) return; stopAll(); voiceNav.goTo(id); } }
    : null;

  // Hand the native service what it needs to dictate into this conversation:
  // the auth token and which terminal this view is on. The last mounted view
  // wins, which on a phone is the one you are looking at.
  useEffect(() => {
    // Follows the panel you are looking at, not the last one to mount: with
    // two panels in modo conversación the dictation went to the other one.
    if (!inNativeApp() || !terminalId || !isActive) return;
    try { window.muxtermNative.setContext(authToken(), terminalId, window.location.origin); } catch (e) {}
  }, [terminalId, isActive]);

  useEffect(() => {
    if (autoSpeak) keepAlive();
    else { const a = audioRef.current; if (a) { try { a.pause(); } catch (e) {} } }
  }, [autoSpeak, keepAlive]);

  // Starting to dictate stops the reading: talking over a reply is how you
  // interrupt it, and it must not end up in the recording.
  useEffect(() => { if (recording) stopAll(); }, [recording, stopAll]);

  useEffect(() => () => {
    genRef.current += 1;
    stopSpeaking();
    const a = audioRef.current;
    if (a) { try { a.pause(); } catch (e) {} }
    if (finishRef.current) finishRef.current();
  }, []);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
  };

  // Built once per batch of events so typing in the composer never rebuilds
  // hundreds of styled nodes.
  const messageNodes = useMemo(() => events.map((ev, i) => {
          const pad = ev.sidechain ? { borderLeft: '2px solid #444', pl: 1, ml: 0.5 } : {};
          if (ev.kind === 'prompt') {
            return (
              <Box key={`e${i}`} data-ev={ev.uuid} sx={{ ...pad, mb: 1, mt: 1.5, borderLeft: '3px solid #00aa55', pl: 1.25, backgroundColor: 'rgba(0,170,85,0.06)', py: 0.75, borderRadius: '0 4px 4px 0' }}>
                {ev.midTurn && <Box sx={{ fontSize: '9px', color: '#6a8a78', textTransform: 'uppercase', letterSpacing: '1px', mb: 0.25 }}>Mientras trabajaba</Box>}
                {splitPasted(ev.text).map((part, j) => part.pasted ? (
                  <Box key={j} sx={{ my: 0.5, pl: 1, borderLeft: '2px solid #3a5a48', color: '#b5b5b5', fontSize: '12px' }}>
                    <Box sx={{ fontSize: '9px', color: '#6a8a78', textTransform: 'uppercase', letterSpacing: '1px', mb: 0.25 }}>Texto pegado</Box>
                    <MiniMarkdown text={part.text} />
                  </Box>
                ) : <MiniMarkdown key={j} text={part.text} />)}
              </Box>
            );
          }
          if (ev.kind === 'text') {
            return (
              <Box key={`e${i}`} data-ev={ev.uuid} sx={{ ...pad, mb: 1, '&:hover .copy-btn': { opacity: 1 }, ...(ev.narration ? { color: '#9a9a9a', fontSize: '12px' } : {}) }}>
                <MiniMarkdown text={ev.text} />
                <Box sx={{ display: 'flex', justifyContent: 'flex-start', mt: '-2px' }}>
                  <CopyButton text={ev.text} title="Copiar respuesta" sx={{ opacity: TOUCH ? 0.6 : 0, transition: 'opacity 0.1s' }} />
                </Box>
              </Box>
            );
          }
          if (ev.kind === 'tool') {
            if (ev.name === 'AskUserQuestion') return <Box key={`e${i}`} sx={pad}><QuestionCard ev={ev} /></Box>;
            return <Box key={`e${i}`} sx={pad}><ToolCard ev={ev} /></Box>;
          }
          if (ev.kind === 'note') {
            return <Box key={`e${i}`} sx={{ ...pad, my: 0.75, fontSize: '10px', color: '#666', letterSpacing: '0.5px' }}>— {ev.text} —</Box>;
          }
          if (ev.kind === 'peer') {
            return <Box key={`e${i}`} sx={pad}><PeerCard ev={ev} /></Box>;
          }
          return null;
  }), [events]);

  // Claude is blocked if the newest blocking tool call has no result yet.
  let waiting = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind !== 'tool') continue;
    if (WAITING_TOOLS.has(e.name) && !e.result) waiting = e;
    break;
  }
  // (Declared after `waiting` exists: referencing it earlier crashed the
  // whole page at load with a temporal-dead-zone error.)
  useEffect(() => {
    if (!answering) return;
    if (!waiting) { setAnswering(false); setPicked(new Set()); return; }
    const t = setTimeout(() => { setAnswering(false); setAnswerFailed(true); }, 5000);
    return () => clearTimeout(t);
  }, [answering, waiting]);

  // The questions of a pending AskUserQuestion, and which one the terminal is
  // on: the step whose text is showing under the tab row. Ticking a box
  // already marks its tab done, so "first tab not done" would be wrong.
  const qs = (() => {
    const inp = waiting && waiting.name === 'AskUserQuestion' && waiting.input;
    if (!inp) return null;
    const first = (inp.options || []).map(o => (typeof o === 'string' ? '' : o.description || ''));
    if (inp.questions && inp.questions.length) return inp.questions.map((q, k) => ({ ...q, details: q.details || (k === 0 ? first : []) }));
    if (!inp.options || !inp.options.length) return null;
    return [{ question: inp.question, header: inp.header, multiSelect: !!inp.multiSelect,
      options: inp.options.map(o => (typeof o === 'string' ? o : o.label)), details: first }];
  })();
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  let step = 0;
  // Text on screen that matches none of the questions (Claude Code can redraw
  // them reworded): better to send nothing than to answer the wrong step.
  let stepUnknown = false;
  if (qs && picker && picker.shown) {
    const sh = norm(picker.shown).slice(0, 40);
    const k = qs.findIndex(q => norm(q.question).startsWith(sh) || sh.startsWith(norm(q.question).slice(0, 40)));
    if (k >= 0) step = k;
    else stepUnknown = qs.length > 1;
  }
  const inReview = !!(qs && picker && picker.review);
  const curQ = qs && !inReview ? qs[step] : null;
  // Rows count from the first option. In a multi-select the unnumbered
  // Next/Submit row sits between "Type something" and "Chat about this", so
  // the latter's number is one short of its row.
  const cursorAt = (() => {
    if (!picker || picker.review || !curQ) return 0;
    const n = curQ.options.length;
    if (picker.onNext) return n + 1;
    const c = picker.cursor ?? 0;
    return curQ.multiSelect && c > n ? c + 1 : c;
  })();
  const ticked = picker && curQ && curQ.multiSelect ? (picker.checked || []).filter(i => i < curQ.options.length) : [];
  // Several steps or ticks need to know where the terminal is; a lone single
  // choice works from the top without it.
  const pickerReady = !stepUnknown && (!!picker || !!(qs && qs.length === 1 && !qs[0].multiSelect));
  // Each change on screen (next step, review, ticks) ends the wait for the
  // keys just sent, and the boxes start from what the terminal has ticked.
  const stepKey = `${waiting && waiting.toolId}|${step}|${inReview}`;
  useEffect(() => { setOtherText(''); }, [stepKey]);
  const pickerKey = JSON.stringify(picker);
  useEffect(() => {
    pickerKeyRef.current = pickerKey;
    // Always: ticks from the step just left must not show on the next one.
    // A reading taken halfway is corrected by the one after.
    setPicked(new Set(ticked));
    if (sendingRef.current) return;
    setAnswering(false); setAnswerFailed(false);
  }, [pickerKey]);


  // Modo voz with AUTO on, in the pane in view: after a reply, Claude
  // Code's suggestion is read too ("Claude sugiere: …"), behind the reply in
  // the same queue. Once per reply: the screen it is read from flickers.
  useEffect(() => {
    if (!suggestion || !sugOwedRef.current) return;
    // A reply that came with modo voz or AUTO off owes nothing: switching
    // them on later must not read out an old suggestion.
    if (!voiceMode || !autoSpeakRef.current) { sugOwedRef.current = false; return; }
    if (!isActive || working || waiting) return;
    sugOwedRef.current = false;
    const t = toSpeech(suggestion);
    if (t) enqueueSpeech(`${suggestionFromAi ? 'Sugerencia' : 'Claude sugiere'}: ${t}`);
  }, [suggestion, suggestionFromAi, replyTick, voiceMode, isActive, working, waiting, enqueueSpeech]);

  // Gone from the screen (Claude took it, or you typed): the card may come
  // back for the next one, even with the same words.
  useEffect(() => { if (!suggestion || working) { setSugSent(''); setSugDismissed(''); } }, [suggestion, working]);

  const sendSuggestion = async (text) => {
    if (!text || sugSending || !terminalId) return;
    stopAll();
    setSugSending(true);
    try {
      const r = await fetch('/api/claude/send', {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ terminalId, text })
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.status !== 'ok') throw new Error(d.message || 'No se pudo enviar la sugerencia');
      setSugSent(text);
      stickRef.current = true;
    } catch (e) {
      setSpeechError(e.message && e.message !== 'Failed to fetch' ? e.message : 'Error de red al enviar la sugerencia');
      setTimeout(() => setSpeechError(''), 6000);
    }
    setSugSending(false);
  };

  const curHit = found && found.hits[hitAt];
  const searchCount = searching ? null
    : found ? (found.count ? `${hitAt + 1} de ${found.count}` : 'Sin resultados')
    : '';

  return (
    <Box
      onKeyDown={(e) => {
        // Ctrl+F inside the view searches the whole conversation; the
        // browser's own find only sees the stretch loaded on screen.
        if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); openSearch(); }
      }}
      sx={{ height: '100%', display: 'flex', flexDirection: 'column', backgroundColor: '#0a0a0a', position: 'relative' }}
    >
      <style>{`::highlight(${hlName}) { background-color: rgba(255, 196, 0, 0.45); color: #fff; }`}</style>
      <Box sx={{
        px: 1.5, py: 0.6, borderBottom: '1px solid #222', flexShrink: 0,
        display: 'flex', alignItems: 'center', gap: 1, minWidth: 0
      }}>
        {/* Gives way first on a narrow phone, where the reading controls
            (back, pause, ahead) would push the buttons out. */}
        <Box sx={{ color: '#00aa55', fontSize: '10px', fontWeight: 700, letterSpacing: '0.04em', flexShrink: 1, minWidth: 0,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          MODO CONVERSACIÓN
        </Box>
        {title && (
          <Box sx={{ color: '#777', fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }}>
            {title}
          </Box>
        )}
        {/* Always: replies are read from a server-rendered mp3, which needs no
            speech API. Gating on speechSynthesis hid the controls in the
            companion app's WebView, which does not have it. */}
        {(
          <Box sx={{ display: 'flex', gap: 0.5, ml: 'auto', flexShrink: 0, alignItems: 'center' }}>
            <Box
              onClick={() => setVoice(true)}
              title="Modo voz: botones grandes para dictar y escuchar"
              sx={{
                display: 'flex', alignItems: 'center', gap: '3px', cursor: 'pointer',
                px: 0.6, py: '2px', borderRadius: 1, userSelect: 'none',
                border: '1px solid #3a3a3a', color: '#999', '&:hover': { borderColor: '#00aa55', color: '#00ff00' }
              }}
            >
              <VoiceModeIcon sx={{ fontSize: 13 }} />
              <Box component="span" sx={{ fontSize: '9px', fontWeight: 700, letterSpacing: '0.04em' }}>VOZ</Box>
            </Box>
            <IconButton
              size="small"
              onClick={() => (searchOpen ? closeSearch() : openSearch())}
              sx={{ padding: '3px', color: searchOpen ? '#00ff00' : '#999', '&:hover': { color: '#00ff00' } }}
              title="Buscar en la conversación (Ctrl+F)"
            >
              <SearchIcon sx={{ fontSize: 17 }} />
            </IconButton>
            {/* A play triangle and a worded switch: two speaker glyphs side by
                side were impossible to tell apart. */}
            {speaking && (
              <IconButton
                size="small"
                onClick={() => seekBy(-10)}
                sx={{ padding: '3px', color: '#999', '&:hover': { color: '#00ff00' } }}
                title="Retroceder 10 segundos"
              >
                <Replay10Icon sx={{ fontSize: 17 }} />
              </IconButton>
            )}
            {speaking && (
              <IconButton
                size="small"
                onClick={togglePause}
                sx={{ padding: '3px', color: paused ? '#ffcc66' : '#00ff00', '&:hover': { color: '#00ff00' } }}
                title={paused ? 'Seguir leyendo desde donde quedó' : 'Pausar la lectura'}
              >
                {paused ? <PlayArrowIcon sx={{ fontSize: 17 }} /> : <PauseIcon sx={{ fontSize: 17 }} />}
              </IconButton>
            )}
            {speaking && (
              <IconButton
                size="small"
                onClick={() => seekBy(10)}
                sx={{ padding: '3px', color: '#999', '&:hover': { color: '#00ff00' } }}
                title="Adelantar 10 segundos"
              >
                <Forward10Icon sx={{ fontSize: 17 }} />
              </IconButton>
            )}
            {speaking && (
              <Box
                onClick={cycleRate}
                title="Velocidad de lectura: cada clic la cambia"
                sx={{
                  cursor: 'pointer', userSelect: 'none', px: 0.5, py: '1px', borderRadius: 1, fontSize: '10px', fontWeight: 700,
                  minWidth: 30, textAlign: 'center', border: `1px solid ${rate === 1 ? '#3a3a3a' : '#00aa55'}`,
                  color: rate === 1 ? '#999' : '#00ff00', '&:hover': { borderColor: '#00aa55', color: '#00ff00' }
                }}
              >
                {speedLabel(rate)}
              </Box>
            )}
            <IconButton
              size="small"
              onClick={speakLast}
              sx={{ padding: '3px', color: speaking ? '#00ff00' : '#999', '&:hover': { color: '#00ff00' } }}
              title={speaking ? 'Detener lectura' : 'Escuchar la última respuesta'}
            >
              {speaking ? <StopIcon sx={{ fontSize: 17 }} /> : <PlayArrowIcon sx={{ fontSize: 17 }} />}
            </IconButton>
            <Box
              onClick={toggleAutoSpeak}
              title={autoSpeak ? 'Lectura automática activada' : 'Lectura automática desactivada'}
              sx={{
                display: 'flex', alignItems: 'center', gap: '3px', cursor: 'pointer',
                px: 0.6, py: '2px', borderRadius: 1, userSelect: 'none',
                border: `1px solid ${autoSpeak ? '#00aa55' : '#3a3a3a'}`,
                color: autoSpeak ? '#00ff00' : '#666',
                backgroundColor: autoSpeak ? 'rgba(0,170,85,0.12)' : 'transparent',
                '&:hover': { borderColor: '#00aa55' }
              }}
            >
              <VolumeUpIcon sx={{ fontSize: 13 }} />
              <Box component="span" sx={{ fontSize: '9px', fontWeight: 700, letterSpacing: '0.04em' }}>AUTO</Box>
            </Box>
          </Box>
        )}
      </Box>
      {searchOpen && (
        <Box sx={{ flexShrink: 0, borderBottom: '1px solid #222', backgroundColor: '#101010', px: 1, py: 0.5 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
            <Box
              component="input"
              ref={searchInputRef}
              type="search"
              enterKeyHint="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onSearchKey}
              placeholder="Buscar en toda la conversación"
              sx={{
                flex: 1, minWidth: 0, background: '#0a0a0a', border: '1px solid #333', borderRadius: '4px',
                color: '#ddd', fontFamily: 'inherit', fontSize: TOUCH ? '16px' : '12px', px: 1, py: '4px', outline: 'none',
                '&:focus': { borderColor: '#00aa55' }
              }}
            />
            <Box sx={{ fontSize: '11px', color: found && !found.count ? '#a66' : '#888', minWidth: 58, textAlign: 'center', whiteSpace: 'nowrap', display: 'flex', justifyContent: 'center' }}>
              {searchCount === null ? <CircularProgress size={11} sx={{ color: '#888' }} /> : searchCount}
            </Box>
            <IconButton size="small" onClick={() => stepHit(1)} disabled={!found || hitAt >= found.hits.length - 1}
              title="Anterior (más antiguo) · Enter" sx={{ padding: '3px', color: '#aaa', '&.Mui-disabled': { color: '#444' } }}>
              <ArrowUpIcon sx={{ fontSize: 19 }} />
            </IconButton>
            <IconButton size="small" onClick={() => stepHit(-1)} disabled={!found || hitAt <= 0}
              title="Siguiente (más reciente) · Shift+Enter" sx={{ padding: '3px', color: '#aaa', '&.Mui-disabled': { color: '#444' } }}>
              <ArrowDownIcon sx={{ fontSize: 19 }} />
            </IconButton>
            <IconButton size="small" onClick={closeSearch} title="Cerrar búsqueda · Esc" sx={{ padding: '3px', color: '#aaa' }}>
              <CloseIcon sx={{ fontSize: 17 }} />
            </IconButton>
          </Box>
          {(searchNote || curHit || readerBusy || (searching && query)) && (
            <Box sx={{ fontSize: '10px', color: searchNote ? '#ffa726' : '#6f7f77', mt: 0.25, pl: 0.25, display: 'flex', gap: 1 }}>
              {searchNote || (searching ? 'Buscando… la primera búsqueda en una conversación larga tarda unos segundos' : hitLabel(curHit))}
              {readerBusy && !searchNote && <CircularProgress size={9} sx={{ color: '#888', alignSelf: 'center' }} />}
              {found && found.count > found.hits.length && hitAt >= found.hits.length - 1 && !searchNote && (
                <Box component="span" sx={{ color: '#555' }}>· se recorren los {found.hits.length} más recientes</Box>
              )}
            </Box>
          )}
        </Box>
      )}
      {(link === 'sync' || link === 'down') && events.length > 0 && (
        // Only over a thread already on screen: that is the one that can pass
        // for current when it is not. A first load has its own placeholder.
        <Box sx={{
          flexShrink: 0, display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.5, fontSize: '11px',
          color: link === 'down' ? '#ffa726' : '#9a9a9a',
          backgroundColor: link === 'down' ? 'rgba(255,167,38,0.10)' : 'rgba(255,255,255,0.04)',
          borderBottom: '1px solid #222'
        }}>
          <CircularProgress size={10} sx={{ color: link === 'down' ? '#ffa726' : '#888' }} />
          {link === 'down' ? 'Sin conexión con el servidor, reconectando… lo de abajo puede no estar al día' : 'Actualizando la conversación…'}
        </Box>
      )}
      <Box sx={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}>
      {reader && (
        // Over the thread, not instead of it: the thread keeps its place.
        <Box sx={{ position: 'absolute', inset: 0, zIndex: 2, backgroundColor: '#0a0a0a', display: 'flex', flexDirection: 'column' }}>
          <Box sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.5, borderBottom: '1px solid #222', backgroundColor: 'rgba(255,196,0,0.06)' }}>
            <Box sx={{ fontSize: '10.5px', color: '#c9b46a', flex: 1, minWidth: 0 }}>
              Más atrás en la conversación · solo mensajes y respuestas
            </Box>
            <Box component="button" type="button" onClick={() => { ctxSeqRef.current++; setReader(null); setReaderBusy(false); setHighlight(hlName, []); }} sx={{
              background: 'transparent', border: '1px solid #444', borderRadius: '4px', color: '#bbb', px: 1, py: '2px',
              fontSize: '10.5px', fontFamily: 'inherit', cursor: 'pointer', whiteSpace: 'nowrap', '&:hover': { borderColor: '#00aa55', color: '#cfe' }
            }}>Volver al hilo</Box>
          </Box>
          <Box ref={readerRef} sx={{ flex: 1, overflow: 'auto', px: 1.5, py: 1, ...darkScroll }}>
            {reader.from > 0 ? (
              <Box sx={{ textAlign: 'center', mb: 1 }}>
                <Box component="button" type="button" onClick={() => extendReader(-1)} disabled={readerBusy} sx={{
                  background: 'transparent', border: '1px solid #333', borderRadius: '4px', color: '#8aa', px: 1.5, py: 0.5,
                  fontSize: '11px', fontFamily: 'inherit', cursor: 'pointer'
                }}>Ver anteriores</Box>
              </Box>
            ) : (
              <Box sx={{ textAlign: 'center', mb: 1.5, fontSize: '10px', color: '#555', letterSpacing: '0.5px' }}>— Inicio de la conversación —</Box>
            )}
            {reader.items.map(it => <ReaderItem key={it.pos} it={it} focus={it.pos === reader.focus} />)}
            {reader.to < reader.entries && (
              <Box sx={{ textAlign: 'center', mt: 1 }}>
                <Box component="button" type="button" onClick={() => extendReader(1)} disabled={readerBusy} sx={{
                  background: 'transparent', border: '1px solid #333', borderRadius: '4px', color: '#8aa', px: 1.5, py: 0.5,
                  fontSize: '11px', fontFamily: 'inherit', cursor: 'pointer'
                }}>Ver siguientes</Box>
              </Box>
            )}
          </Box>
        </Box>
      )}
      <Box ref={scrollRef} onScroll={onScroll} data-chat-scroll={terminalId} sx={{
        flex: 1, overflow: 'auto', px: 1.5, py: 1, ...darkScroll,
        opacity: link === 'down' && events.length > 0 ? 0.6 : 1, transition: 'opacity 0.2s'
      }}>
        {error && <Box sx={{ color: '#ffa726', fontSize: '12px', p: 2, textAlign: 'center' }}>{error}</Box>}
        {!error && events.length === 0 && (
          <Box sx={{ color: '#666', fontSize: '12px', p: 2, textAlign: 'center' }}>Esperando actividad de Claude…</Box>
        )}
        {!error && events.length > 0 && olderInfo && (olderInfo.more ? (
          <Box sx={{ textAlign: 'center', mt: 0.5, mb: 1.5 }}>
            <Box component="button" type="button" onClick={loadOlder} disabled={loadingOlder} sx={{
              background: 'transparent', border: '1px solid #333', borderRadius: '4px', color: '#8aa', px: 1.5, py: 0.5,
              fontSize: '11px', fontFamily: 'inherit', cursor: loadingOlder ? 'default' : 'pointer',
              '&:hover': loadingOlder ? {} : { borderColor: '#00aa55', color: '#cfe' }
            }}>
              {loadingOlder ? 'Cargando…' : 'Cargar anteriores'}
            </Box>
            {olderError && <Box sx={{ color: '#ffa726', fontSize: '11px', mt: 0.5 }}>{olderError}</Box>}
          </Box>
        ) : (
          <Box sx={{ textAlign: 'center', mt: 0.5, mb: 1.5, fontSize: '10px', color: '#555', letterSpacing: '0.5px' }}>— Inicio de la conversación —</Box>
        ))}
        {messageNodes}
        {!error && queued.map((q, i) => (
          <Box key={`q${i}`} sx={{ mb: 1, mt: 1.5, borderLeft: '3px dashed #557766', pl: 1.25, backgroundColor: 'rgba(0,170,85,0.03)', py: 0.75, borderRadius: '0 4px 4px 0', color: '#aaa' }}>
            <Box sx={{ fontSize: '9px', color: '#6a8a78', textTransform: 'uppercase', letterSpacing: '1px', mb: 0.25 }}>En cola · Claude lo verá al terminar el paso actual</Box>
            {splitPasted(q.text).map((part, j) => part.pasted ? (
              <Box key={j} sx={{ my: 0.5, pl: 1, borderLeft: '2px solid #3a5a48', fontSize: '12px' }}>
                <Box sx={{ fontSize: '9px', color: '#6a8a78', textTransform: 'uppercase', letterSpacing: '1px', mb: 0.25 }}>Texto pegado</Box>
                <MiniMarkdown text={part.text} />
              </Box>
            ) : <MiniMarkdown key={j} text={part.text} />)}
          </Box>
        ))}
        {outbox.map(m => (
          <Box key={m.id} data-outbox={m.state} sx={{ mb: 1, mt: 1.5, borderLeft: `3px dashed ${m.state === 'review' ? '#ffa726' : '#777'}`, pl: 1.25, backgroundColor: 'rgba(255,255,255,0.03)', py: 0.75, borderRadius: '0 4px 4px 0', color: '#bbb' }}>
            <Box sx={{ fontSize: '10.5px', color: m.state === 'review' ? '#ffa726' : '#999', mb: 0.25, display: 'flex', alignItems: 'center', gap: 0.5 }}>
              <ClockIcon sx={{ fontSize: 13 }} />
              {m.state === 'review' ? `Sin enviar. ${m.why || ''} Revísalo antes de enviarlo.` : 'Se envía al conectar'}
            </Box>
            <Box sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '13px' }}>{m.text}</Box>
            <Box sx={{ display: 'flex', gap: 0.75, mt: 0.75 }}>
              {m.state === 'review' && <OutboxButton main disabled={!!reviewSending} onClick={() => sendReviewed(m)}>{reviewSending === m.id ? 'Enviando…' : 'Enviar'}</OutboxButton>}
              <OutboxButton disabled={reviewSending === m.id} onClick={() => { outboxRemove(m.id); setEditing({ text: m.text }); }}>Editar</OutboxButton>
              <OutboxButton disabled={reviewSending === m.id} onClick={() => outboxRemove(m.id)}>Descartar</OutboxButton>
            </Box>
          </Box>
        ))}
        {!working && activity && (
          // What Claude Code shows as "✻ Worked for …" once it is done.
          <Box sx={{ color: '#777', fontSize: '11px', mt: 0.5, mb: 1, display: 'flex', alignItems: 'center', gap: 0.75 }}>
            <Box component="span" sx={{ color: '#5ec87a' }}>✻</Box>
            {activityEs(activity, false)}
          </Box>
        )}
      </Box>
      </Box>

      {speechError && (
        <Box sx={{ flexShrink: 0, px: 1.5, py: 0.5, backgroundColor: 'rgba(255,167,38,0.12)', color: '#ffa726', fontSize: '11px' }}>
          {speechError}.
        </Box>
      )}

      {permission && (
        <Box sx={{
          flexShrink: 0, borderTop: '1px solid #4a3c00', backgroundColor: 'rgba(255,167,38,0.10)',
          px: 1.5, py: 1
        }}>
          <Box sx={{ color: '#ffa726', fontSize: '12px', fontWeight: 700, mb: 0.5 }}>
            Claude pide permiso: {permission.title}
          </Box>
          {permission.body && (
            <Box component="pre" sx={{ m: 0, mb: 0.75, whiteSpace: 'pre-wrap', fontFamily: '"Fira Code", monospace', fontSize: '11.5px', color: '#ccc', maxHeight: 160, overflow: 'auto', ...darkScroll }}>{permission.body}</Box>
          )}
          <Box sx={{ color: '#ddd', fontSize: '12px', mb: 0.5 }}>{permission.question}</Box>
          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
            {permission.options.map((opt) => (
              <Box
                key={opt.n}
                component="button"
                onClick={() => answerPermission(opt.n)}
                sx={{
                  cursor: 'pointer', border: '1px solid #ffa726', background: opt.n === 1 ? 'rgba(255,167,38,0.18)' : 'transparent',
                  color: '#ffa726', borderRadius: 1, fontSize: '11.5px', padding: '4px 10px',
                  '&:hover': { backgroundColor: 'rgba(255,167,38,0.25)' }
                }}
              >{opt.n}. {opt.label}</Box>
            ))}
            <Box
              component="button"
              onClick={() => onNeedsTerminal && onNeedsTerminal()}
              sx={{ cursor: 'pointer', border: '1px solid #555', background: 'transparent', color: '#aaa', borderRadius: 1, fontSize: '11px', padding: '4px 10px' }}
            >Ir al terminal</Box>
          </Box>
        </Box>
      )}

      {waiting && !permission && (
        <Box sx={{
          flexShrink: 0, borderTop: '1px solid #4a3c00', backgroundColor: 'rgba(255,167,38,0.10)',
          px: 1.5, py: 1
        }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
            <Box sx={{ color: '#ffa726', fontSize: '12px', fontWeight: 700, flex: 1 }}>
              Claude está esperando tu respuesta en el terminal
            </Box>
            <Box
              component="button"
              onClick={() => onNeedsTerminal && onNeedsTerminal()}
              sx={{
                cursor: 'pointer', border: '1px solid #ffa726', background: 'transparent',
                color: '#ffa726', borderRadius: 1, fontSize: '11px', padding: '3px 10px',
                '&:hover': { backgroundColor: 'rgba(255,167,38,0.15)' }
              }}
            >Ir al terminal</Box>
          </Box>
          {qs && qs.length > 1 && (
            // The steps, as the terminal's tab row shows them.
            <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mb: 0.75, alignItems: 'center' }}>
              {qs.map((q, k) => {
                const now = !inReview && k === step;
                const done = inReview || (!now && (k < step || !!(picker && picker.tabs && picker.tabs[k] && picker.tabs[k].done)));
                return (
                  <Box key={k} sx={{
                    fontSize: '10.5px', px: 0.75, py: '1px', borderRadius: 1,
                    border: `1px solid ${now ? '#ffa726' : '#444'}`, color: now ? '#ffa726' : done ? '#8fd18f' : '#888'
                  }}>{done ? '✓ ' : ''}{q.header || `Pregunta ${k + 1}`}</Box>
                );
              })}
              <Box sx={{ fontSize: '10.5px', color: inReview ? '#ffa726' : '#777', ml: 0.5 }}>
                {inReview ? 'Revisa y envía' : `Pregunta ${step + 1} de ${qs.length}`}
              </Box>
            </Box>
          )}
          {curQ && (
            <>
              <Box sx={{ color: '#ddd', fontSize: '12px', mb: 0.5 }}>{curQ.question}</Box>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                {(curQ.options || []).map((label, i) => {
                  const desc = (curQ.details || [])[i];
                  const multi = !!curQ.multiSelect;
                  const on = picked.has(i);
                  return (
                    <Box
                      key={`${step}-${i}`}
                      component="button"
                      disabled={answering || !pickerReady}
                      onClick={() => {
                        if (multi) setPicked(p => { const n = new Set(p); n.has(i) ? n.delete(i) : n.add(i); return n; });
                        else answerStep({ q: curQ, indexes: [i], from: cursorAt, ticked });
                      }}
                      sx={{
                        textAlign: 'left', cursor: answering ? 'wait' : 'pointer', borderRadius: 1, px: 1, py: 0.6,
                        border: `1px solid ${on ? '#ffa726' : '#444'}`, background: on ? 'rgba(255,167,38,0.18)' : 'rgba(255,255,255,0.03)',
                        color: '#ddd', fontSize: '12px', '&:hover': { borderColor: '#ffa726' }
                      }}
                    >
                      <Box component="span" sx={{ color: '#ffa726', mr: 0.75 }}>{multi ? (on ? '☑' : '☐') : `${i + 1}.`}</Box>
                      {label}
                      {desc && <Box sx={{ color: '#888', fontSize: '11px', mt: 0.25 }}>{desc}</Box>}
                    </Box>
                  );
                })}
                {/* "Type something": your own answer. In a single choice it is
                    the answer; in a multi-select it goes with the ticks. */}
                <Box sx={{ display: 'flex', gap: 0.5 }}>
                  <Box
                    component="input"
                    value={otherText}
                    disabled={answering || !pickerReady}
                    onChange={(e) => setOtherText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter' || e.shiftKey || !otherText.trim()) return;
                      e.preventDefault();
                      answerStep({ q: curQ, indexes: curQ.multiSelect ? [...picked] : [], from: cursorAt, ticked, text: otherText });
                    }}
                    placeholder={curQ.multiSelect ? 'Otra respuesta (se suma a lo marcado)…' : 'Otra respuesta…'}
                    sx={{
                      flex: 1, minWidth: 0, background: 'rgba(255,255,255,0.03)', border: '1px solid #444', borderRadius: 1,
                      color: '#ddd', fontSize: '12px', px: 1, py: 0.6, outline: 'none', fontFamily: 'inherit',
                      '&:focus': { borderColor: '#ffa726' }
                    }}
                  />
                  {!curQ.multiSelect && (
                    <Box
                      component="button"
                      disabled={answering || !pickerReady || !otherText.trim()}
                      onClick={() => answerStep({ q: curQ, indexes: [], from: cursorAt, ticked, text: otherText })}
                      sx={{ cursor: 'pointer', border: '1px solid #ffa726', background: 'transparent', color: '#ffa726', borderRadius: 1, fontSize: '11.5px', padding: '4px 10px', opacity: otherText.trim() ? 1 : 0.5 }}
                    >Responder</Box>
                  )}
                </Box>
                {curQ.multiSelect && (
                  <Box
                    component="button"
                    disabled={answering || !pickerReady || !(picked.size || otherText.trim())}
                    onClick={() => answerStep({ q: curQ, indexes: [...picked], from: cursorAt, ticked, text: otherText })}
                    sx={{ alignSelf: 'flex-start', cursor: 'pointer', border: '1px solid #ffa726', background: 'rgba(255,167,38,0.18)', color: '#ffa726', borderRadius: 1, fontSize: '11.5px', padding: '4px 12px', opacity: (picked.size || otherText.trim()) ? 1 : 0.5 }}
                  >{qs.length > 1 ? 'Siguiente' : 'Confirmar'} {picked.size + (otherText.trim() ? 1 : 0) ? `(${picked.size + (otherText.trim() ? 1 : 0)})` : ''}</Box>
                )}
                {/* "Chat about this": no choice; Claude asks what to talk over. */}
                <Box
                  component="button"
                  disabled={answering || !pickerReady}
                  onClick={() => chatAbout({ q: curQ, from: cursorAt })}
                  sx={{
                    textAlign: 'left', cursor: answering ? 'wait' : 'pointer', borderRadius: 1, px: 1, py: 0.6, mt: 0.25,
                    border: '1px dashed #555', background: 'transparent', color: '#bbb', fontSize: '12px',
                    '&:hover': { borderColor: '#ffa726', color: '#ddd' }
                  }}
                >
                  Conversarlo antes de elegir
                  <Box sx={{ color: '#777', fontSize: '11px', mt: 0.25 }}>
                    Cierra {qs.length > 1 ? 'las preguntas' : 'la pregunta'} sin responder y sigues en el chat.
                  </Box>
                </Box>
              </Box>
              {!pickerReady && (
                <Box sx={{ color: '#8a7a55', fontSize: '10.5px', mt: 0.5 }}>
                  {stepUnknown ? 'No reconozco qué pregunta muestra el terminal; respóndela ahí.' : 'Leyendo el menú en el terminal…'}
                </Box>
              )}
            </>
          )}
          {inReview && (
            // Claude Code's last screen: every answer, then "Submit answers".
            <>
              {(picker.answers || []).map((a, k) => (
                <Box key={k} sx={{ fontSize: '12px', color: '#ccc', mb: 0.25 }}>
                  {a.question}{' '}
                  <Box component="span" sx={{ color: '#8fd18f' }}>→ {a.answer || 'sin respuesta'}</Box>
                </Box>
              ))}
              <Box
                component="button"
                disabled={answering}
                onClick={() => submitReview(picker.cursor || 0)}
                sx={{ mt: 0.75, cursor: 'pointer', border: '1px solid #ffa726', background: 'rgba(255,167,38,0.18)', color: '#ffa726', borderRadius: 1, fontSize: '11.5px', padding: '4px 12px' }}
              >Enviar respuestas</Box>
            </>
          )}
          {waiting.name === 'ExitPlanMode' && (
            <Box sx={{ color: '#bbb', fontSize: '11.5px' }}>Claude pide aprobar un plan.</Box>
          )}
          {answering && <Box sx={{ color: '#ffa726', fontSize: '11px', mt: 0.5 }}>Respondiendo en el terminal…</Box>}
          {answerFailed && (
            <Box sx={{ color: '#ff8080', fontSize: '11px', mt: 0.5 }}>El terminal no avanzó; revísalo ahí.</Box>
          )}
          {qs && (
            <Box sx={{ color: '#8a7a55', fontSize: '10px', mt: 0.5 }}>Para cambiar una respuesta anterior, usa el terminal.</Box>
          )}
          {waiting.name !== 'AskUserQuestion' && (
            <Box sx={{ color: '#8a7a55', fontSize: '10px', mt: 0.5 }}>Se responde en el terminal.</Box>
          )}
        </Box>
      )}

      <audio ref={audioRef} preload="auto" playsInline style={{ display: 'none' }} />

      {/* The prompt goes into the same tmux session, as if typed */}
      {statusLine && (
        <Box sx={{
          flexShrink: 0, px: 1.5, py: '3px', borderTop: '1px solid #1c1c1c', backgroundColor: '#0e0e0e',
          display: 'flex', flexWrap: 'wrap', gap: '4px 10px', fontSize: '10px', color: '#777', fontFamily: 'monospace',
          whiteSpace: 'nowrap', overflow: 'hidden'
        }} title="Barra de estado de Claude Code">
          {statusLine.model && <span>{statusLine.model}</span>}
          {statusLine.project && <span>{statusLine.project}</span>}
          {statusLine.context != null && (
            <span style={{ color: statusLine.context >= 85 ? '#ff8080' : statusLine.context >= 65 ? '#ffa726' : '#777' }}>
              contexto {statusLine.context}%
            </span>
          )}
          {statusLine.usage != null && <span>uso {statusLine.usage}%</span>}
          {statusLine.weekly != null && <span>semana {statusLine.weekly}%</span>}
          {statusLine.mode && <span>{statusLine.mode}</span>}
          {statusLine.agents != null && <span>{statusLine.agents} agente{statusLine.agents === 1 ? '' : 's'}</span>}
        </Box>
      )}

      {voiceMode && (
        <VoiceMode
          title={panelName || title}
          active={!!isActive}
          recording={recording}
          onVoiceToggle={onVoiceToggle}
          waiting={waiting}
          working={working}
          activity={activity}
          onInterrupt={interrupt}
          speaking={speaking}
          paused={paused}
          onPlay={speakLast}
          onPause={togglePause}
          onSeek={seekBy}
          onStop={() => stopAll()}
          autoSpeak={autoSpeak}
          onToggleAuto={toggleAutoSpeak}
          link={link}
          speechError={speechError}
          onExit={() => setVoice(false)}
          pick={voicePick}
          suggestion={suggestion && suggestion !== sugSent && suggestion !== sugDismissed ? suggestion : ''}
          onDismissSuggestion={setSugDismissed}
          suggestionFromAi={suggestionFromAi}
          onSendSuggestion={sendSuggestion}
          sendingSuggestion={sugSending}
          rate={rate}
          onCycleRate={cycleRate}
          replies={replyTexts}
          tickets={voiceNav && voiceNav.tickets && terminalId ? { terminalId, ...voiceNav.tickets } : null}
        />
      )}

      <Composer
        terminalId={terminalId}
        waiting={waiting}
        suggestion={suggestion}
        suggestionFromAi={suggestionFromAi}
        working={working}
        activity={activity}
        onInterrupt={interrupt}
        isActive={isActive}
        offline={link === 'down' || !freshRef.current}
        onQueue={queueMessage}
        edit={editing}
        recording={recording}
        onVoiceToggle={onVoiceToggle}
        onSent={() => { stickRef.current = true; }}
      />
    </Box>
  );
}
