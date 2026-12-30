import React, { useState, useEffect, useRef } from 'react';

// Module-level throttle (persists across all renders/instances)
let _lastScrollTs = 0;
const SCROLL_MIN_INTERVAL = 300;
import { Box, Typography, IconButton, Dialog, DialogTitle, DialogContent, DialogActions, Button, TextField, CircularProgress } from '@mui/material';
import {
  Close as CloseIcon,
  Minimize as MinimizeIcon,
  Folder as FolderIcon,
  ContentCopy as CopyIcon,
  Settings as SettingsIcon,
  Mic as MicIcon,
  Stop as StopIcon,
  Chat as ChatIcon,
  Terminal as TerminalIcon
} from '@mui/icons-material';
import { PanelGroup, Panel, PanelResizeHandle } from 'react-resizable-panels';
import Terminal from './Terminal';
import RdpViewer from './RdpViewer';
import SftpViewer from './SftpViewer';
import LocalFileBrowser from './LocalFileBrowser';
import ClaudeChatView from './ClaudeChatView';
import { useSocket } from '../utils/SocketContext';
import logger from '../utils/logger';
import { cue } from '../utils/speech';
import { savePending, listPending, updatePending, claimPending, releasePending, removePending, blobOf, shouldKeep } from '../utils/pendingVoice';
import { cachedClaudeTerminals, saveClaudeTerminals } from '../utils/localCache';

// "9 min", "2 h", "35 s": how long something has been going on.
const PHONE = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

/*
 * Dragging a border between panes.
 *
 * The resize library only starts listening to the mouse after React has
 * re-rendered for the press. This used to set React state on the same press
 * (for the shield over the panes), which re-rendered every pane of the
 * window, conversations included: the first moves were lost while that ran,
 * and the border lagged behind the hand. Now the press shows the shields of
 * the window in view directly, and the handle colour follows the library's
 * own attribute in CSS. (A class on <body> made the browser restyle the
 * whole page, hidden windows included.) The freeze reads every size before
 * writing any, and only in the group the border moves.
 *
 * And during the drag, each pane's content keeps the size it had: otherwise
 * every move re-flowed every conversation and refitted every terminal
 * (hidden ones under modo conversación too). It all fits once on release.
 * One set of listeners for the page, however many windows are mounted.
 */
let resizeInstalled = false;
export function installResize() {
  if (resizeInstalled || typeof document === 'undefined') return;
  resizeInstalled = true;
  const css = document.createElement('style');
  css.textContent = `
    .mux-shield { display: none; position: absolute; inset: 0; z-index: 100; }
    [data-panel-resize-handle-id][data-resize-handle-active] { background-color: #555 !important; }
  `;
  document.head.appendChild(css);
  let frozen = null;
  let shields = [];
  const end = () => {
    if (!frozen) return;
    for (const sh of shields) sh.style.display = '';
    shields = [];
    for (const f of frozen) { f.el.style.width = f.w; f.el.style.height = f.h; }
    frozen = null;
  };
  const start = (handle) => {
    end();
    // Only the panes this border moves: those in its own group. Every pane
    // in the page (hidden windows too) was thirty and more of them.
    const gid = handle.getAttribute('data-panel-group-id');
    let group = null;
    try { group = gid && document.querySelector(`[data-panel-group][data-panel-group-id="${CSS.escape(gid)}"]`); } catch (e) {}
    const els = [...(group || document).querySelectorAll('[data-mux-body]')].map(b => b.firstElementChild).filter(Boolean);
    // All the reads, then all the writes: a read after a write forces the
    // browser to lay the whole page out again, once per pane.
    const rects = els.map(el => el.getBoundingClientRect());
    frozen = [];
    els.forEach((el, i) => {
      const r = rects[i];
      if (!r.width || !r.height) return;
      frozen.push({ el, w: el.style.width, h: el.style.height });
      el.style.width = r.width + 'px';
      el.style.height = r.height + 'px';
    });
    // Shields over every pane of the window in view (its outermost group):
    // the pointer can wander off this group onto any iframe of the window.
    let top = handle.closest('[data-panel-group]');
    while (top && top.parentElement && top.parentElement.closest('[data-panel-group]')) top = top.parentElement.closest('[data-panel-group]');
    const cursor = handle.getAttribute('data-panel-group-direction') === 'vertical' ? 'row-resize' : 'col-resize';
    shields = top ? [...top.querySelectorAll('.mux-shield')] : [];
    for (const sh of shields) { sh.style.cursor = cursor; sh.style.display = 'block'; }
  };
  document.addEventListener('mousedown', (e) => {
    const h = e.button === 0 && e.target.closest && e.target.closest('[data-panel-resize-handle-id]');
    if (h) start(h);
  }, true);
  document.addEventListener('mouseup', end, true);
  // Released outside the page: no mouseup ever comes.
  document.addEventListener('mousemove', (e) => { if (frozen && e.buttons === 0) end(); }, true);
  window.addEventListener('blur', end);
}

function agoShort(ts) {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(ts || '')) / 1000));
  if (!isFinite(s)) return '';
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 3600)} h`;
}

/**
 * What to tell the person when the browser would not hand over the mic.
 * "Permission denied" covered a mic held by another app (a call, WhatsApp)
 * too, which sent them looking at the wrong setting. The error's name goes
 * at the end, for whoever has to diagnose it from a screenshot.
 */
async function micErrorMessage(e) {
  const name = (e && e.name) || 'Error';
  let text;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    let state = '';
    try { state = (await navigator.permissions.query({ name: 'microphone' })).state; } catch (_) {}
    text = state === 'denied'
      ? 'El navegador tiene bloqueado el micrófono para este sitio. Toca el ícono a la izquierda de la dirección, entra a Permisos, cambia Micrófono a Permitir y vuelve a intentarlo.'
      : 'No se dio permiso para usar el micrófono. Vuelve a tocar el micrófono y elige Permitir.';
  } else if (name === 'NotReadableError' || name === 'AbortError') {
    text = 'El micrófono está ocupado: otra app lo está usando (una llamada, WhatsApp, una grabación). Ciérrala y vuelve a intentarlo.';
  } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    text = 'No se encontró un micrófono en este dispositivo.';
  } else if (name === 'NotSupportedError') {
    text = 'Este navegador no puede grabar audio aquí.';
  } else {
    text = `No se pudo usar el micrófono${e && e.message ? `: ${e.message}` : '.'}`;
  }
  return `${text} (${name})`;
}

// A pane painted from this device's copy: a live terminal needs the server.
function Connecting() {
  return (
    <Box sx={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#0a0a0a', color: '#777', fontSize: '12px' }}>
      Conectando con el servidor…
    </Box>
  );
}

function PanelManager({ panels, activePanel, onPanelSelect, onPanelClose, onTerminalCreated, onRenamePanel, onMinimizePanel, onReorderPanels, onSftpPathChange, onPanelSettings, onPanelChatView, windowId, onPanelDragStart, onPanelDragEnd, claudeStatus = {}, unseen = {}, voiceNav = null, ready = true }) {
  const saveKey = (suffix) => windowId ? `muxterm-${windowId}-${suffix}` : undefined;
  const { socket } = useSocket();

  // Track activity state for each panel
  const [activityStates, setActivityStates] = useState({});

  // ---- Voice → transcription → review → inject ----
  const getToken = () => { try { return localStorage.getItem('token') || ''; } catch (e) { return ''; } };
  const [recordingPanelId, setRecordingPanelId] = useState(null);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const recordStreamRef = useRef(null);
  // Review dialog after transcription
  const [voiceDialog, setVoiceDialog] = useState({ open: false, terminalId: null, text: '', loading: false, error: '' });
  // Whether stopping should send straight through or open the review dialog.
  // Decided when you stop, which is when you know if the dictation was tricky.
  const autoSendRef = useRef(true);
  // "Enviar breve" in modo voz: this dictation asks Claude for a short reply.
  const briefRef = useRef(false);
  const [voiceToast, setVoiceToast] = useState(null);   // { text } | { error }
  // The transcription the review dialog waits for. Cancel stops it: closing
  // the dialog alone left it running, and its answer opened the dialog again
  // seconds later.
  const reviewReqRef = useRef(null);
  // discard: the dictation shown is dropped for good (Cancelar / Descartar).
  // A recovered one closed with Escape or a tap outside only waits a while.
  const closeVoiceDialog = (discard = true) => {
    if (reviewReqRef.current) {
      try { reviewReqRef.current.abort(); } catch (e) {}
      removePending(reviewReqRef.current.pendingId);
      reviewReqRef.current = null;
    }
    if (discard) {
      removePending(voiceDialog.pendingId);
      if (voiceDialog.nativeId) { try { window.muxtermNative.resolvePending(voiceDialog.nativeId); } catch (e) {} }
    } else {
      // This window leaves it alone for a while; a reload or another
      // window may show it again.
      const key = voiceDialog.nativeId ? 'n' + voiceDialog.nativeId : voiceDialog.pendingId;
      if (key) snoozeRef.current.set(key, Date.now() + SNOOZE_MS);
      releasePending(voiceDialog.pendingId);
    }
    setVoiceDialog({ open: false, terminalId: null, text: '', loading: false, error: '' });
  };

  // ---- dictations kept on the device while the server was out of reach ----
  // Saved before every upload and removed once through (utils/pendingVoice).
  // When the server answers again they are transcribed and shown here for
  // review, one at a time; nothing recovered is sent without a look.
  const SNOOZE_MS = 3 * 60 * 1000;
  const snoozeRef = useRef(new Map());
  const flushingRef = useRef(false);
  const dialogOpenRef = useRef(false);
  const ownsRef = useRef(false);
  const flushRef = useRef(null);
  const lastNativeFlushRef = useRef(0);
  const snoozed = (key) => (snoozeRef.current.get(key) || 0) > Date.now();
  const openRecovered = ({ terminalId, text, createdAt, pendingId = null, nativeId = null, brief = false }) => {
    const when = new Date(createdAt || Date.now());
    const sameDay = when.toDateString() === new Date().toDateString();
    const at = when.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', hour12: false }) +
      (sameDay ? '' : ' del ' + when.toLocaleDateString('es-CL', { day: 'numeric', month: 'short' }));
    dialogOpenRef.current = true;
    setVoiceDialog({
      open: true, terminalId, text, loading: false, error: '', brief, pendingId, nativeId, recovered: true,
      note: `Grabado sin conexión a las ${at}. Revísalo antes de enviarlo: la conversación pudo haber avanzado.`
    });
  };
  const flushPending = async () => {
    if (flushingRef.current || dialogOpenRef.current || !ownsRef.current) return;
    flushingRef.current = true;
    try {
      // In the app the service records, keeps and transcribes; it only hands
      // over the text.
      if (isNative() && window.muxtermNative.pendingList) {
        let list = [];
        try { list = JSON.parse(window.muxtermNative.pendingList() || '[]'); } catch (e) {}
        const it = list.find(x => !snoozed('n' + x.id));
        if (it) { openRecovered({ terminalId: it.terminalId, text: it.text, createdAt: it.createdAt, nativeId: it.id }); return; }
      }
      const items = await listPending();
      for (const it of items) {
        if (snoozed(it.id)) continue;
        if (Date.now() - it.createdAt > 7 * 24 * 3600 * 1000) { await removePending(it.id); continue; }
        const mine = await claimPending(it.id);
        if (!mine) continue;   // another window, or still uploading
        let text = mine.text;
        if (!text) {
          let res;
          try { res = await transcribe(blobOf(mine)); } catch (e) { res = { error: e }; }
          // Still out of reach, or an answer that may pass: try again later.
          if (shouldKeep(res)) { await releasePending(it.id); return; }
          if (!res.ok || !res.text) {
            await removePending(it.id);
            setVoiceToast({ text: 'Una grabación guardada no se pudo transcribir: ' + (res.message || 'sin texto'), tone: 'error' });
            setTimeout(() => setVoiceToast(null), 6000);
            continue;
          }
          text = res.text;
          await updatePending(it.id, { text });
        }
        if (dialogOpenRef.current) { await releasePending(it.id); return; }
        openRecovered({ terminalId: mine.terminalId, text, createdAt: mine.createdAt, pendingId: it.id, brief: mine.brief });
        return;
      }
    } finally {
      flushingRef.current = false;
    }
  };
  flushRef.current = flushPending;
  useEffect(() => { dialogOpenRef.current = voiceDialog.open; }, [voiceDialog.open]);
  // While it is on screen here, no other window should show it too.
  useEffect(() => {
    if (!voiceDialog.open || !voiceDialog.pendingId) return;
    const id = voiceDialog.pendingId;
    const t = setInterval(() => updatePending(id, { claimedAt: Date.now() }), 60000);
    return () => clearInterval(t);
  }, [voiceDialog.open, voiceDialog.pendingId]);

  // Inside the companion app the service records; it pushes its state here
  // once a second so the mic buttons show "recording" like they do in a browser.
  const isNative = () => typeof window !== 'undefined' && !!(window.muxtermNative && window.muxtermNative.dictate);
  ownsRef.current = panels.some(p => p.id === activePanel);
  // Look for kept dictations when the server can be reached again: the socket
  // reconnecting is the real sign (behind Tailscale the network can be "up"
  // with the server out of reach), plus coming back to the page, and a slow
  // timer for whatever those miss.
  useEffect(() => {
    const kick = () => { if (flushRef.current) flushRef.current(); };
    const onVis = () => { if (document.visibilityState === 'visible') kick(); };
    window.addEventListener('online', kick);
    document.addEventListener('visibilitychange', onVis);
    if (socket) socket.on('connect', kick);
    const first = setTimeout(kick, 3000);
    const every = setInterval(kick, 60000);
    return () => {
      window.removeEventListener('online', kick);
      document.removeEventListener('visibilitychange', onVis);
      if (socket) socket.off('connect', kick);
      clearTimeout(first);
      clearInterval(every);
    };
  }, [socket]);
  // The next one, once the dialog is out of the way.
  useEffect(() => {
    if (voiceDialog.open) return;
    const t = setTimeout(() => { if (flushRef.current) flushRef.current(); }, 1200);
    return () => clearTimeout(t);
  }, [voiceDialog.open]);
  useEffect(() => {
    // One PanelManager per window is mounted; only the one holding the
    // active pane speaks for the page.
    if (!isNative() || !panels.some(p => p.id === activePanel)) return;
    let last = null;
    let hide = null;
    window.muxtermNativeState = (st) => {
      setRecordingPanelId(st && st.recording ? (activePanel || null) : null);
      if (st && st.pending > 0 && Date.now() - lastNativeFlushRef.current > 5000) {
        lastNativeFlushRef.current = Date.now();
        if (flushRef.current) flushRef.current();
      }
      // The service's status line becomes the same passing notice the browser
      // shows for its own dictations; nothing is shown while it idles.
      const status = (st && st.status) || '';
      if (status === last) return;
      last = status;
      clearTimeout(hide);
      const s = status.toLowerCase();
      if (s === 'grabando') setVoiceToast({ text: 'Grabando…', tone: 'busy' });
      else if (s === 'transcribiendo') setVoiceToast({ text: 'Transcribiendo…', tone: 'busy' });
      else if (s.startsWith('pendiente')) {
        setVoiceToast({ text: status.replace(/^pendiente:\s*/i, '').slice(0, 160), tone: 'pending' });
        hide = setTimeout(() => setVoiceToast(null), 8000);
      } else if (s.startsWith('enviado:')) {
        setVoiceToast({ text: status.slice(8).trim(), tone: 'ok' });
        hide = setTimeout(() => setVoiceToast(null), 4000);
      } else if (/^(falló|no se pudo|audio falló|sin sesión|grabación|sin permiso)/.test(s)) {
        setVoiceToast({ text: status.slice(0, 120), tone: 'error' });
        hide = setTimeout(() => setVoiceToast(null), 6000);
      } else setVoiceToast(null);
    };
    return () => { clearTimeout(hide); try { delete window.muxtermNativeState; } catch (e) {} };
  }, [activePanel, panels]);

  // ---- Claude Code chat view ----
  // Which terminals currently run Claude Code (so only those get the toggle).
  const [claudeTerminals, setClaudeTerminals] = useState(() => new Set(cachedClaudeTerminals()));

  // The choice lives on the panel (persisted with the layout), and only takes
  // effect while Claude is actually running there — if it exits, the panel
  // falls back to the terminal instead of stranding you in a stale transcript.
  // Transient: set when Claude blocks on a TUI picker and you jump to the
  // terminal to answer. It hides the conversation without touching the stored
  // preference, so you come back to it with the same button.
  const [forcedTerminal, setForcedTerminal] = useState(() => new Set());

  const isChatOn = (panel) =>
    !!panel.chatView && claudeTerminals.has(panel.terminalId) && !forcedTerminal.has(panel.id);

  const goToTerminal = (panelId) => {
    setForcedTerminal(prev => new Set(prev).add(panelId));
  };

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch('/api/claude/panels', { headers: { Authorization: `Bearer ${getToken()}` } });
        const d = await r.json();
        if (alive && d.status === 'ok') {
          const ids = (d.panels || []).map(p => p.terminalId);
          setClaudeTerminals(new Set(ids));
          saveClaudeTerminals(ids);
        }
      } catch (e) {}
    };
    load();
    const t = setInterval(load, 15000);
    if (socket) socket.on('connect', load);
    return () => { alive = false; clearInterval(t); if (socket) socket.off('connect', load); };
  }, [socket]);

  const toggleChat = (panel) => {
    if (forcedTerminal.has(panel.id)) {
      // Pushed here to answer a picker — bring the conversation back.
      setForcedTerminal(prev => { const n = new Set(prev); n.delete(panel.id); return n; });
      if (!panel.chatView && onPanelChatView) onPanelChatView(panel.id, true);
      return;
    }
    // Modo voz is one switch for the whole device, and it stays on until
    // you press Salir. On a PC, leaving it through the terminal button left
    // it on, so the next "Modo conversación" on any panel opened modo voz.
    // There the button always opens the plain conversation; VOZ is the way
    // into modo voz. The phone keeps the switch, which its voice nav needs.
    if (!panel.chatView && !PHONE) {
      try {
        if (localStorage.getItem('muxterm-voicemode') === '1') {
          localStorage.setItem('muxterm-voicemode', '0');
          window.dispatchEvent(new CustomEvent('muxterm-voicemode', { detail: false }));
        }
      } catch (e) {}
    }
    if (onPanelChatView) onPanelChatView(panel.id, !panel.chatView);
  };

  const pickMimeType = () => {
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported) {
      for (const c of candidates) { if (MediaRecorder.isTypeSupported(c)) return c; }
    }
    return '';
  };

  // The microphone is open only while recording. Holding it open between
  // dictations switched a Bluetooth headset to its call profile and cut the
  // reply being read.
  const stopStream = () => {
    if (recordStreamRef.current) {
      recordStreamRef.current.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
    }
    recordStreamRef.current = null;
  };

  const startVoiceRecording = async (panel) => {
    if (!panel || !panel.terminalId) return;
    // Inside the companion app the WebView refuses getUserMedia even with the
    // permission granted; the native recorder is the proven path, so the mic
    // button drives it. Same as the headset: press to start, press to send.
    if (isNative()) {
      try { window.muxtermNative.dictate(); } catch (e) {}
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setVoiceDialog({ open: true, terminalId: panel.terminalId, text: '', loading: false, error: 'Este navegador no ofrece el micrófono en esta página (necesita HTTPS).' });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recordStreamRef.current = stream;
      const mimeType = pickMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      audioChunksRef.current = [];
      recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) audioChunksRef.current.push(e.data); };
      recorder.onstop = () => {
        stopStream();
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        transcribeAndReview(panel.terminalId, blob, autoSendRef.current, autoSendRef.current && briefRef.current);
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecordingPanelId(panel.id);
    } catch (e) {
      stopStream();
      cue('fail');
      const error = await micErrorMessage(e);
      setVoiceDialog({ open: true, terminalId: panel.terminalId, text: '', loading: false, error });
    }
  };

  const stopVoiceRecording = async (autoSend = true, opts = {}, panel = null) => {
    // In the app the recorder is native: a stop is the same toggle. It always
    // sends straight through; there is no review step on that path. "Breve"
    // is armed on the server first, for the app's send to pick up.
    if (isNative()) {
      if (opts.brief && panel && panel.terminalId) {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 3000);
        try {
          await fetch('/api/claude/brief', {
            method: 'POST', signal: ctl.signal,
            headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ terminalId: panel.terminalId })
          });
        } catch (e) { /* sent without it rather than not at all */ }
        clearTimeout(t);
      }
      try { window.muxtermNative.dictate(); } catch (e) {}
      return;
    }
    autoSendRef.current = autoSend;
    briefRef.current = !!opts.brief;
    const recorder = mediaRecorderRef.current;
    setRecordingPanelId(null);
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop(); } catch (e) { stopStream(); }
    } else {
      stopStream();
    }
  };

  const sendText = async (terminalId, text, brief = false) => {
    const r = await fetch('/api/claude/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
      // brief: the server adds the "answer briefly" line (it keeps its words).
      body: JSON.stringify({ terminalId, text, ...(brief ? { brief: true } : {}) })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.status !== 'ok') throw new Error(d.message || 'No se pudo enviar');
  };

  // A cut mobile link often hangs instead of failing: give up after a while
  // so the recording can be kept for later. userSignal is the dialog's Cancel.
  const TRANSCRIBE_TIMEOUT_MS = 90000;
  const transcribe = async (blob, userSignal = null) => {
    const form = new FormData();
    const ext = (blob.type || '').includes('mp4') ? 'mp4' : (blob.type || '').includes('ogg') ? 'ogg' : 'webm';
    form.append('audio', blob, `audio.${ext}`);
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, TRANSCRIBE_TIMEOUT_MS);
    const onUser = () => ctl.abort();
    if (userSignal) userSignal.addEventListener('abort', onUser);
    try {
      const r = await fetch('/api/voice/transcribe', {
        method: 'POST', headers: { Authorization: `Bearer ${getToken()}` }, body: form, signal: ctl.signal
      });
      const data = await r.json().catch(() => ({}));
      return { status: r.status, ok: r.ok && data.status === 'ok', text: (data.text || '').trim(), message: data.message || '' };
    } catch (e) {
      if (timedOut) { const t = new Error('sin respuesta del servidor'); t.name = 'TimeoutError'; throw t; }
      throw e;
    } finally {
      clearTimeout(timer);
      if (userSignal) userSignal.removeEventListener('abort', onUser);
    }
  };

  // Could not reach the server (or Whisper): the recording stays on the device.
  const keptForLater = (pendingId, message) => {
    cue('fail');
    releasePending(pendingId);
    setVoiceToast({ text: (message ? message + ' ' : 'Sin conexión. ') + 'La grabación quedó guardada en este dispositivo y se te mostrará para revisarla cuando vuelva la conexión.', tone: 'pending' });
    setTimeout(() => setVoiceToast(null), 8000);
  };

  const transcribeAndReview = async (terminalId, blob, autoSend = false, brief = false) => {
    // Kept before the upload, so a dropped connection or a closed page does
    // not lose it; removed once it went through or was turned down.
    const pendingId = await savePending({ terminalId, blob, brief });
    if (autoSend) {
      // No dialog: transcribe and send, then say what went out. Anything that
      // fails falls back to the review dialog rather than dropping the dictation.
      setVoiceToast({ text: 'Transcribiendo…', tone: 'busy' });
      let res;
      try { res = await transcribe(blob); } catch (e) { res = { error: e }; }
      if (pendingId && shouldKeep(res)) { keptForLater(pendingId, res.message); return; }
      if (res.error || !res.ok || !res.text) {
        removePending(pendingId);
        cue('fail');
        setVoiceToast(null);
        setVoiceDialog({ open: true, terminalId, text: res.text || '', loading: false, error: res.error ? 'Error de red al transcribir.' : (res.message || 'No se entendió el audio'), brief });
        return;
      }
      await updatePending(pendingId, { text: res.text });
      try {
        await sendText(terminalId, res.text, brief);
        removePending(pendingId);
        setVoiceToast({ text: res.text, tone: 'ok' });
        setTimeout(() => setVoiceToast(null), 4000);
      } catch (e) {
        // The text is not lost: it stays in the dialog (and on the device).
        // It is not sent again on its own: the first try may have landed.
        cue('fail');
        setVoiceToast(null);
        setVoiceDialog({ open: true, terminalId, text: res.text, loading: false, error: 'No se pudo enviar: ' + e.message, brief, pendingId });
      }
      return;
    }
    // Open the dialog immediately in a loading state while Whisper runs.
    // Only the latest request may fill it: Cancel, or a newer dictation,
    // makes this one's answer go nowhere (and drops its recording).
    if (reviewReqRef.current) {
      try { reviewReqRef.current.abort(); } catch (e) {}
      removePending(reviewReqRef.current.pendingId);
    }
    const ctl = new AbortController();
    ctl.pendingId = pendingId;
    reviewReqRef.current = ctl;
    setVoiceDialog({ open: true, terminalId, text: '', loading: true, error: '' });
    let res;
    try { res = await transcribe(blob, ctl.signal); } catch (e) { res = { error: e }; }
    if (reviewReqRef.current !== ctl) return;   // cancelled: nothing to say
    reviewReqRef.current = null;
    if (pendingId && shouldKeep(res)) {
      releasePending(pendingId);
      setVoiceDialog({ open: true, terminalId, text: '', loading: false,
        error: (res.message ? res.message + ' ' : 'Sin conexión. ') + 'La grabación quedó guardada en este dispositivo: se transcribe y se te muestra aquí cuando vuelva la conexión.' });
      return;
    }
    if (res.error || !res.ok) {
      removePending(pendingId);
      setVoiceDialog({ open: true, terminalId, text: '', loading: false, error: res.error ? 'Error de red al transcribir.' : (res.message || 'No se pudo transcribir el audio.') });
      return;
    }
    await updatePending(pendingId, { text: res.text });
    setVoiceDialog({ open: true, terminalId, text: res.text, loading: false, error: '', pendingId });
  };

  const sendVoiceText = async () => {
    const { terminalId, text, brief } = voiceDialog;
    if (!terminalId || !text.trim()) return;
    try {
      await sendText(terminalId, text.trim(), !!brief);
    } catch (e) {
      // Stays open with the text: closing used to lose it.
      setVoiceDialog(v => ({ ...v, error: 'No se pudo enviar: ' + e.message }));
      return;
    }
    closeVoiceDialog(true);   // sent: nothing left to keep
  };
  const emitScroll = (terminalId, direction) => {
    const now = Date.now();
    if (now - _lastScrollTs < SCROLL_MIN_INTERVAL) return;
    _lastScrollTs = now;
    if (socket) socket.emit('terminal-scroll', { terminalId, direction });
  };

  // Scroll behaviour: everything is line-by-line. A single quick click moves
  // exactly one line; a sustained press moves many lines at a accelerating
  // rate (25 → 50 → 100 lines/s) so "hold longer" naturally means "go further".
  const scrollHoldRef = useRef(null);
  const HOLD_REPEAT_DELAY_MS = 250;
  // Ramp: 0–1s held = 40ms/line (25 l/s), 1–2s = 20ms (50 l/s), 2s+ = 10ms (100 l/s)
  const getLineIntervalMs = (heldMs) => {
    if (heldMs < 1000) return 40;
    if (heldMs < 2000) return 20;
    return 10;
  };
  // In modo conversación the header buttons move the conversation, not the
  // tmux pane hidden behind it.
  const chatScroller = (terminalId) => {
    const p = panels.find(x => x.terminalId === terminalId);
    return p && isChatOn(p) ? document.querySelector(`[data-chat-scroll="${terminalId}"]`) : null;
  };
  const CHAT_STEP_PX = 60;
  const scrollStep = (terminalId, direction) => {
    const el = chatScroller(terminalId);
    if (el) el.scrollTop += direction === 'up' ? -CHAT_STEP_PX : CHAT_STEP_PX;
    else if (socket) socket.emit('terminal-scroll', { terminalId, direction, step: 'line' });
  };
  const startHoldScroll = (terminalId, direction) => {
    scrollStep(terminalId, direction);
    _lastScrollTs = Date.now();
    const holdStart = Date.now();
    const scheduleNext = () => {
      const delay = getLineIntervalMs(Date.now() - holdStart);
      const id = setTimeout(() => {
        scrollStep(terminalId, direction);
        _lastScrollTs = Date.now();
        scheduleNext();
      }, delay);
      scrollHoldRef.current = { id };
    };
    const initial = setTimeout(scheduleNext, HOLD_REPEAT_DELAY_MS);
    scrollHoldRef.current = { id: initial };
  };
  const stopHoldScroll = () => {
    const state = scrollHoldRef.current;
    if (!state) return;
    clearTimeout(state.id);
    scrollHoldRef.current = null;
  };

  // Drag & drop reorder state
  const [dragPanelId, setDragPanelId] = useState(null);
  const [dragOverPanelId, setDragOverPanelId] = useState(null);

  // Terminal capture modal (for mobile copy/paste)
  const [captureContent, setCaptureContent] = useState(null);
  const [captureLoading, setCaptureLoading] = useState(false);
  const capturePreRef = useRef(null);

  const captureTerminal = (terminalId) => {
    if (!socket || !terminalId) return;
    setCaptureLoading(true);
    setCaptureContent('');
    const handler = (data) => {
      if (data.terminalId === terminalId) {
        socket.off('terminal-captured', handler);
        setCaptureContent(data.content || '(empty)');
        setCaptureLoading(false);
        // Auto-scroll popup to the section the user was looking at.
        // scrollPosition is tmux lines scrolled up from the bottom.
        if (data.scrollPosition > 0) {
          const capturedLines = (data.content || '').split('\n').length;
          const targetIdx = Math.max(0, capturedLines - data.scrollPosition + 2);
          setTimeout(() => {
            if (capturePreRef.current) {
              const lineH = 12 * 1.4;
              capturePreRef.current.scrollTop = targetIdx * lineH;
            }
          }, 150);
        } else {
          // Not scrolled — position at the bottom (live prompt)
          setTimeout(() => {
            if (capturePreRef.current) {
              capturePreRef.current.scrollTop = capturePreRef.current.scrollHeight;
            }
          }, 150);
        }
      }
    };
    socket.on('terminal-captured', handler);
    socket.emit('capture-terminal', { terminalId });
    // Timeout
    setTimeout(() => { socket.off('terminal-captured', handler); setCaptureLoading(false); }, 5000);
  };

  // File browser modal (local terminal CWD or SSH home)
  const [fileBrowserTerminalId, setFileBrowserTerminalId] = useState(null);
  const [fileBrowserKey, setFileBrowserKey] = useState(0);
  const [fileBrowserMode, setFileBrowserMode] = useState('local');
  const [fileBrowserSshId, setFileBrowserSshId] = useState(null);
  const openFileBrowser = (tid, mode = 'local', sshId = null) => {
    setFileBrowserKey(k => k + 1);
    setFileBrowserMode(mode);
    setFileBrowserSshId(sshId);
    setFileBrowserTerminalId(tid || 'ssh');
  };

  // Detect mobile for single-panel mode (initialize with correct value to avoid flash)
  const [isMobile, setIsMobile] = useState(() => {
    const isMobileDevice = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
    return isMobileDevice && window.innerWidth <= 768;
  });
  useEffect(() => {
    const checkMobile = () => {
      const isMobileDevice = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
      setIsMobile(isMobileDevice && window.innerWidth <= 768);
    };
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);
  
  // Resizing: see installResize above (no React state on the press).
  useEffect(() => { installResize(); }, []);

  // The overlay for a pane being dragged must come down when the drag ends,
  // even when the usual signal never arrives. Dropping a pane on another
  // window's tab moves it out of this window, so its header is gone before
  // its dragend fires, and dragend is never seen here: every other pane in
  // this window stayed covered (no hand on the headers, no mouse in the
  // terminals) until a reload. Any drop, any dragend, the mouse moving with
  // no button held, or the page losing focus: the drag is over.
  useEffect(() => {
    if (!dragPanelId) return undefined;
    const clear = () => { setDragPanelId(null); setDragOverPanelId(null); };
    // After the drop's own handlers, which still need dragPanelId.
    const later = () => setTimeout(clear, 0);
    const onMove = (e) => { if (e.buttons === 0) clear(); };
    document.addEventListener('drop', later, true);
    document.addEventListener('dragend', later, true);
    document.addEventListener('mousemove', onMove, true);
    window.addEventListener('blur', clear);
    return () => {
      document.removeEventListener('drop', later, true);
      document.removeEventListener('dragend', later, true);
      document.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('blur', clear);
    };
  }, [dragPanelId]);

  // Maximized panel state
  const [maximizedPanel, setMaximizedPanel] = useState(null);

  // Trigger resize on iframes (ttyd/xterm) and window after maximize toggle
  useEffect(() => {
    const timers = [];
    [60, 200, 500].forEach(delay => {
      timers.push(setTimeout(() => {
        try { window.dispatchEvent(new Event('resize')); } catch (e) {}
        document.querySelectorAll('iframe').forEach(iframe => {
          try { iframe.contentWindow?.dispatchEvent(new Event('resize')); } catch (e) {}
        });
      }, delay));
    });
    return () => timers.forEach(clearTimeout);
  }, [maximizedPanel]);

  // Virtual keyboard (VKB) handler for mobile.
  // When the Android on-screen keyboard appears, `window.visualViewport`
  // shrinks. With `interactive-widget=resizes-content` the CSS layout
  // already adjusts, but the ttyd iframe inside the active panel doesn't
  // know it has a new size until it receives a `resize` event. Without
  // it, xterm.js keeps the old dimensions and the typing cursor ends up
  // hidden behind the keyboard. Fire the event on both keyboard-show and
  // keyboard-hide so the iframe fits correctly in both states.
  useEffect(() => {
    if (!window.visualViewport) return;
    let lastVvHeight = window.visualViewport.height;
    const onVKBResize = () => {
      const newHeight = window.visualViewport.height;
      const changed = Math.abs(newHeight - lastVvHeight) > 50;
      lastVvHeight = newHeight;
      if (!changed) return;
      // Dispatch resize into the active panel's iframe so ttyd/xterm.js
      // calls fit() and scrolls the prompt into the visible area.
      const activePanelEl = document.querySelector(`[data-panel-id="${activePanel}"]`);
      const iframe = activePanelEl?.querySelector('iframe');
      if (iframe?.contentWindow) {
        [0, 100, 300].forEach(delay =>
          setTimeout(() => {
            try { iframe.contentWindow.dispatchEvent(new Event('resize')); } catch (_) {}
          }, delay)
        );
      }
    };
    window.visualViewport.addEventListener('resize', onVKBResize);
    return () => window.visualViewport.removeEventListener('resize', onVKBResize);
  }, [activePanel]);

  // Handle activity changes from terminals
  const handleActivityChange = (panelId, isActive) => {
    setActivityStates(prev => ({
      ...prev,
      [panelId]: isActive
    }));
  };
  // For simplicity, we'll use a 2x2 grid layout
  // This allows up to 4 terminals in a grid pattern
  
  const hStyle = (dir) => ({
    width: dir === 'h' ? '6px' : undefined,
    height: dir === 'v' ? '6px' : undefined,
    backgroundColor: '#333',
    cursor: dir === 'h' ? 'col-resize' : 'row-resize',
    transition: 'background-color 0.15s'
  });

  const renderTerminal = (panel) => {
    const isActive = panel.id === activePanel;
    logger.debug(`[PanelManager] Rendering terminal for panel ${panel.id}, terminalId: ${panel.terminalId}, active: ${isActive}`);
    
    return (
      <Box
        key={`panel-box-${panel.id}`}
        data-panel-id={panel.id}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          if (dragPanelId && panel.id !== dragPanelId) setDragOverPanelId(panel.id);
        }}
        onDragLeave={(e) => {
          // Only clear if leaving the panel entirely (not entering a child)
          if (!e.currentTarget.contains(e.relatedTarget)) setDragOverPanelId(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (dragPanelId && dragPanelId !== panel.id && onReorderPanels) {
            onReorderPanels(dragPanelId, panel.id);
          }
          setDragPanelId(null);
          setDragOverPanelId(null);
        }}
        sx={{
          height: '100%',
          width: '100%',
          // A phone shows one terminal at a time: marking the active one
          // only takes room (and stays even in landscape, past 768 px).
          border: PHONE ? 'none' : dragOverPanelId === panel.id ? '2px solid #00ff00' : isActive ? '2px solid #00ff00' : '1px solid #333',
          boxShadow: dragOverPanelId === panel.id ? 'inset 0 0 20px rgba(0, 255, 0, 0.15)' : 'none',
          backgroundColor: '#000',
          position: 'relative',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          opacity: dragPanelId === panel.id ? 0.4 : 1,
          transition: 'box-shadow 0.15s, opacity 0.15s'
        }}
        onClick={() => onPanelSelect(panel.id)}
      >
        {/* Shields: keep iframes and canvases from taking the mouse during a
            resize (shown by CSS, see installResize) or a pane drag. */}
        <div className="mux-shield" />
        {dragPanelId && dragPanelId !== panel.id && (
          <div style={{
            position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
            zIndex: 100, cursor: 'default'
          }} />
        )}
        {/* The header carries the session's state as a faint tint: green
            while Claude works, amber pulsing when it waits on you or finished
            unseen. Quiet enough to read from the corner of the eye. */}
        {(() => { const cs = panel.terminalId && claudeStatus[panel.terminalId]; const needsYou = !!(cs && cs.waiting) || !!(panel.terminalId && unseen[panel.terminalId] && !isActive); const busy = !!(cs && cs.busy); return (
        <Box
          className="panel-header"
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            backgroundColor: needsYou ? 'rgba(255,167,38,0.22)' : busy ? 'rgba(0,200,80,0.20)' : '#1a1a1a',
            borderBottom: `1px solid ${needsYou ? '#b8781a' : busy ? '#2e8b45' : '#333'}`,
            animation: needsYou ? 'muxheadpulse 2.4s ease-in-out infinite' : 'none',
            '@keyframes muxheadpulse': { '0%,100%': { backgroundColor: 'rgba(255,167,38,0.22)' }, '50%': { backgroundColor: 'rgba(255,167,38,0.08)' } },
            padding: '2px 8px',
            minHeight: '24px',
            cursor: 'default',
            transition: 'background-color 0.3s',
            userSelect: 'none',
            WebkitUserSelect: 'none',
            WebkitTouchCallout: 'none',
            WebkitTapHighlightColor: 'transparent',
          }}
        >
          {/* The handle is the whole free stretch of the bar, not just the
              letters of the name: a short name ("finance") left a target a
              few pixels wide, and the hand never showed beside it. */}
          <Box
            draggable
            title="Arrastra para reordenar, o sobre una pestaña de ventana (o +) para moverlo allí"
            sx={{ flex: 1, minWidth: 0, alignSelf: 'stretch', display: 'flex', alignItems: 'center', mr: 1,
              cursor: 'grab', '&:active': { cursor: 'grabbing' } }}
            onDragStart={(e) => {
              setDragPanelId(panel.id);
              e.dataTransfer.effectAllowed = 'move';
              // Lightweight drag ghost — rasterizing an iframe-containing
              // panel can crash the Chrome renderer (STATUS_BREAKPOINT).
              try {
                const dragGhost = document.createElement('div');
                dragGhost.textContent = panel.name || 'Terminal';
                dragGhost.style.cssText = 'position:absolute;top:-1000px;left:-1000px;padding:4px 12px;background:#1a1a1a;color:#00ff00;border:1px solid #00ff00;border-radius:4px;font-family:monospace;font-size:12px;white-space:nowrap';
                document.body.appendChild(dragGhost);
                e.dataTransfer.setDragImage(dragGhost, 10, 10);
                setTimeout(() => { try { document.body.removeChild(dragGhost); } catch (_) {} }, 0);
              } catch (err) {}
              if (onPanelDragStart) onPanelDragStart(panel.id);
            }}
            onDragEnd={() => {
              setDragPanelId(null); setDragOverPanelId(null);
              if (onPanelDragEnd) onPanelDragEnd();
            }}
          >
          <Typography
            variant="caption"
            onClick={(e) => {
              e.stopPropagation();
              if (onRenamePanel) onRenamePanel(panel.id);
            }}
            sx={{
              color: isActive ? '#00ff00' : (panel.terminalId && unseen[panel.terminalId]) ? '#ffa726' : '#c8c8c8',
              fontSize: '12px',
              fontWeight: isActive ? 'bold' : 'normal',
              cursor: 'grab',
              '&:active': { cursor: 'grabbing' },
              '&:hover': { textDecoration: 'underline' }
            }}
            title="Click to rename · drag to reorder, or onto a window tab (or +) to move it there"
          >
            {panel.name || `Terminal ${panels.indexOf(panel) + 1}`}
          </Typography>
          {/* Finished or asked while you were not looking; goes when you select the pane. */}
          {panel.terminalId && unseen[panel.terminalId] && !isActive && (
            <Box
              title={unseen[panel.terminalId].waiting ? 'Claude te preguntó algo' : 'Claude terminó: ' + (unseen[panel.terminalId].text || '')}
              sx={{ width: 7, height: 7, borderRadius: '50%', backgroundColor: '#ffa726', boxShadow: '0 0 4px #ffa726', ml: 0.5, flexShrink: 0 }}
            />
          )}
          </Box>
          <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center' }}>
            {/* Scroll buttons */}
            {panel.terminalId && (
              <>
                <Box
                  data-no-drag
                  draggable={false}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    startHoldScroll(panel.terminalId, 'up');
                  }}
                  onMouseUp={stopHoldScroll}
                  onMouseLeave={stopHoldScroll}
                  onTouchStart={(e) => {
                    e.stopPropagation();
                    startHoldScroll(panel.terminalId, 'up');
                  }}
                  onTouchEnd={stopHoldScroll}
                  onTouchCancel={stopHoldScroll}
                  title="Scroll up (hold to keep scrolling)"
                  sx={{
                    width: '22px', height: '18px',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    backgroundColor: '#333', borderRadius: '3px', cursor: 'pointer',
                    fontSize: '10px', color: '#aaa', userSelect: 'none',
                    '&:active': { backgroundColor: '#555' }
                  }}
                >▲</Box>
                <Box
                  data-no-drag
                  draggable={false}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    startHoldScroll(panel.terminalId, 'down');
                  }}
                  onMouseUp={stopHoldScroll}
                  onMouseLeave={stopHoldScroll}
                  onTouchStart={(e) => {
                    e.stopPropagation();
                    startHoldScroll(panel.terminalId, 'down');
                  }}
                  onTouchEnd={stopHoldScroll}
                  onTouchCancel={stopHoldScroll}
                  title="Scroll down (hold to keep scrolling)"
                  sx={{
                    width: '22px', height: '18px',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    backgroundColor: '#333', borderRadius: '3px', cursor: 'pointer',
                    fontSize: '10px', color: '#aaa', userSelect: 'none',
                    '&:active': { backgroundColor: '#555' }
                  }}
                >▼</Box>
                <Box
                  onClick={(e) => {
                    e.stopPropagation();
                    // Out of tmux's scroll mode, or back to the latest
                    // message in the conversation.
                    const el = chatScroller(panel.terminalId);
                    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
                    else emitScroll(panel.terminalId, 'exit');
                  }}
                  sx={{
                    width: '22px', height: '18px',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    backgroundColor: '#555', borderRadius: '3px', cursor: 'pointer',
                    fontSize: '10px', color: '#fff', userSelect: 'none',
                    '&:active': { backgroundColor: '#777' }
                  }}
                >✕</Box>
              </>
            )}
            {/* Activity indicator. With Claude Code running, it follows the
                transcript: green spinning while Claude has your prompt in
                hand, amber when it is waiting on you; otherwise it follows
                terminal output as before. */}
            {(() => {
              // One state per pane, from the server (docs/design/estado-panel.md):
              // waiting › Claude working › agents in the background › a program
              // running › idle. The tooltip says it in words.
              const cs = panel.terminalId && claudeStatus[panel.terminalId];
              const agents = (cs && cs.agents) || [];
              const waiting = !!(cs && cs.waiting);
              const busy = !!(cs && cs.busy);
              const shells = (cs && cs.shells) || 0;
              const bg = !waiting && !busy && (agents.length > 0 || shells > 0);
              const running = !waiting && !busy && !bg && !!(cs && cs.command);
              const on = waiting || busy || bg || running;
              const color = waiting ? '#ffa726' : busy ? '#00ff00' : bg ? '#5ec87a' : running ? '#9a9a9a' : '#00ff00';
              const title = waiting ? (cs.permission ? `Claude pide permiso: ${cs.permission}` : 'Claude te pregunta algo')
                : busy ? 'Claude está trabajando'
                : bg ? [
                    agents.length ? `${agents.length === 1 ? '1 agente' : agents.length + ' agentes'} en segundo plano · ${agents.map(a => `${a.name} ${agoShort(a.since)}`).join(', ')}` : '',
                    shells ? `${shells === 1 ? '1 shell' : shells + ' shells'} en segundo plano` : ''
                  ].filter(Boolean).join(' · ')
                : running ? `Ejecutando ${cs.command} · ${agoShort(cs.commandSince)}`
                : cs ? (cs.claude ? 'Claude en reposo' : 'En reposo') : '';
              return (
                <Box
                  title={title}
                  sx={{
                    width: '14px',
                    height: '14px',
                    borderRadius: '50%',
                    border: `2px solid ${color}`,
                    borderTop: waiting ? `2px solid ${color}` : '2px solid transparent',
                    opacity: on ? 1 : 0.3,
                    transition: 'opacity 0.3s ease',
                    animation: on && !waiting ? `spin ${running ? 1.6 : bg ? 1.3 : 1}s linear infinite` : 'none',
                    backgroundColor: waiting ? 'rgba(255,167,38,0.25)' : busy ? 'rgba(0, 255, 0, 0.1)' : bg ? 'rgba(94,200,122,0.12)' : 'transparent'
                  }}
                />
              );
            })()}
            
            {/* Claude chat view toggle — only on panels running Claude Code */}
            {panel.terminalId && claudeTerminals.has(panel.terminalId) && (
              <IconButton
                size="small"
                onClick={(e) => { e.stopPropagation(); toggleChat(panel); }}
                sx={{
                  padding: '2px',
                  color: isChatOn(panel) ? '#00ff00' : '#666',
                  '&:hover': { color: '#00ff00' }
                }}
                title={isChatOn(panel) ? 'Ver terminal' : 'Modo conversación'}
              >
                {isChatOn(panel) ? <TerminalIcon sx={{ fontSize: 14 }} /> : <ChatIcon sx={{ fontSize: 14 }} />}
              </IconButton>
            )}

            {/* Voice → transcribe → inject as a Claude prompt.
                In modo conversación the mic lives next to the composer, where
                the hands already are, so it is not repeated up here. */}
            {((!panel.type || panel.type === 'local' || panel.type === 'ssh') && panel.terminalId && !isChatOn(panel)) && (
              <IconButton
                size="small"
                onClick={(e) => {
                  e.stopPropagation();
                  if (recordingPanelId === panel.id) stopVoiceRecording(false);
                  else startVoiceRecording(panel);
                }}
                sx={{
                  padding: '2px',
                  color: recordingPanelId === panel.id ? '#ff3b3b' : '#666',
                  backgroundColor: recordingPanelId === panel.id ? 'rgba(255,59,59,0.12)' : 'transparent',
                  '&:hover': { color: recordingPanelId === panel.id ? '#ff6b6b' : '#00ff00' }
                }}
                title={recordingPanelId === panel.id ? 'Stop recording' : 'Record voice message'}
              >
                {recordingPanelId === panel.id ? <StopIcon sx={{ fontSize: 14 }} /> : <MicIcon sx={{ fontSize: 14 }} />}
              </IconButton>
            )}

            {/* Panel settings: terminals (name, startup command) and
                RDP/VNC (name, resolution, scale) */}
            {(((!panel.type || panel.type === 'local' || panel.type === 'ssh') && panel.terminalId) || panel.type === 'rdp' || panel.type === 'vnc') && (
              <IconButton
                size="small"
                onClick={(e) => { e.stopPropagation(); if (onPanelSettings) onPanelSettings(panel.id); }}
                sx={{ padding: '2px', color: '#666', '&:hover': { color: '#fff' } }}
                title="Panel settings"
              >
                <SettingsIcon sx={{ fontSize: 14 }} />
              </IconButton>
            )}

            {/* Capture terminal content (for mobile copy) */}
            {((!panel.type || panel.type === 'local' || panel.type === 'ssh') && panel.terminalId) && (
              <IconButton
                size="small"
                onClick={(e) => { e.stopPropagation(); captureTerminal(panel.terminalId); }}
                sx={{ padding: '2px', color: '#666', '&:hover': { color: '#00ff00' } }}
                title="Copy terminal content"
              >
                <CopyIcon sx={{ fontSize: 14 }} />
              </IconButton>
            )}

            {/* File browser - local (CWD) or SSH (home) */}
            {((!panel.type || panel.type === 'local') && panel.terminalId) && (
              <IconButton
                size="small"
                onClick={(e) => { e.stopPropagation(); openFileBrowser(panel.terminalId, 'local'); }}
                sx={{ padding: '2px', color: '#666', '&:hover': { color: '#00aaff' } }}
                title="File browser"
              >
                <FolderIcon sx={{ fontSize: 14 }} />
              </IconButton>
            )}
            {(panel.type === 'ssh' && panel.sshConnectionId) && (
              <IconButton
                size="small"
                onClick={(e) => { e.stopPropagation(); openFileBrowser(null, 'ssh', panel.sshConnectionId); }}
                sx={{ padding: '2px', color: '#666', '&:hover': { color: '#00aaff' } }}
                title="SFTP browser (home)"
              >
                <FolderIcon sx={{ fontSize: 14 }} />
              </IconButton>
            )}

            {/* Maximize/Restore */}
            {panels.length > 1 && (
              <IconButton
                size="small"
                onClick={(e) => {
                  e.stopPropagation();
                  setMaximizedPanel(maximizedPanel === panel.id ? null : panel.id);
                }}
                sx={{
                  padding: '2px',
                  color: maximizedPanel === panel.id ? '#00ff00' : '#666',
                  '&:hover': { color: '#fff' }
                }}
                title={maximizedPanel === panel.id ? 'Restore' : 'Maximize'}
              >
                <Typography sx={{ fontSize: 12, lineHeight: 1 }}>{maximizedPanel === panel.id ? '⧉' : '□'}</Typography>
              </IconButton>
            )}
            {onMinimizePanel && (
              <IconButton
                size="small"
                onClick={(e) => {
                  e.stopPropagation();
                  onMinimizePanel(panel.id);
                }}
                sx={{
                  padding: '2px',
                  color: '#666',
                  '&:hover': { color: '#fff' }
                }}
                title="Minimize"
              >
                <MinimizeIcon sx={{ fontSize: 14 }} />
              </IconButton>
            )}
            {panels.length > 1 && (
              <IconButton
                size="small"
                onClick={(e) => {
                  e.stopPropagation();
                  onPanelClose(panel.id);
                }}
                sx={{ 
                  padding: '2px',
                  color: '#666',
                  '&:hover': { color: '#ff4444' }
                }}
              >
                <CloseIcon sx={{ fontSize: 14 }} />
              </IconButton>
            )}
          </Box>
        </Box>
        ); })()}
        <Box data-mux-body sx={{ flexGrow: 1, overflow: 'hidden' }}>
          {!ready && ['sftp', 'rdp', 'vnc'].includes(panel.type) ? <Connecting /> : panel.type === 'sftp' ? (
            <SftpViewer
              key={`sftp-${panel.id}`}
              sftpConfig={panel.sftpConfig}
              panelId={panel.id}
              initialPath={panel.sftpPath || null}
              onPathChange={(newPath) => onSftpPathChange && onSftpPathChange(panel.id, newPath)}
            />
          ) : (panel.type === 'rdp' || panel.type === 'vnc') ? (
            <RdpViewer
              key={`remote-${panel.id}`}
              connectionType={panel.type}
              rdpConnectionId={panel.rdpConnectionId}
              vncConnectionId={panel.vncConnectionId}
              isActive={isActive}
              panelId={panel.id}
              onActivityChange={handleActivityChange}
              displayMode={panel.displayMode || 'fit'}
              resolution={panel.rdpResolution || 'fit'}
              dpi={panel.rdpDpi || 96}
            />
          ) : (
            <Box sx={{ position: 'relative', height: '100%', width: '100%' }}>
            {/* The terminal stays mounted under the chat view, so toggling
                never reloads ttyd nor drops the session. */}
            <Box sx={{ height: '100%', width: '100%', visibility: isChatOn(panel) ? 'hidden' : 'visible' }}>
            {ready && <Terminal
              key={`terminal-${panel.id}-${panel._restoreKey || 0}`}
              terminalId={panel.terminalId}
              isActive={isActive}
              hidden={isChatOn(panel)}
              sshConnectionId={panel.sshConnectionId || null}
              onClose={() => onPanelClose(panel.id)}
              onTerminalCreated={(newTerminalId) => {
                if (onTerminalCreated && !panel.terminalId) {
                  onTerminalCreated(panel.id, newTerminalId);
                }
              }}
              panelId={panel.id}
              onActivityChange={handleActivityChange}
            />}
            {!ready && !isChatOn(panel) && <Connecting />}
            </Box>
            {isChatOn(panel) && (
              <Box sx={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}>
                <ClaudeChatView
                  terminalId={panel.terminalId}
                  panelId={panel.id}
                  panelName={panel.name}
                  voiceNav={voiceNav}
                  isActive={isActive}
                  onNeedsTerminal={() => goToTerminal(panel.id)}
                  recording={recordingPanelId === panel.id}
                  onVoiceToggle={(autoSend, opts) => {
                    if (recordingPanelId === panel.id) stopVoiceRecording(autoSend !== false, opts || {}, panel);
                    else startVoiceRecording(panel);
                  }}
                />
              </Box>
            )}
            </Box>
          )}
        </Box>
      </Box>
    );
  };

  const renderLayout = () => {
  if (panels.length === 0) return null;

  // Maximized panel: show only that panel fullscreen, others hidden but mounted
  if (maximizedPanel && panels.some(p => p.id === maximizedPanel)) {
    return (
      <Box sx={{ height: '100%', position: 'relative', overflow: 'hidden' }}>
        {panels.map(panel => (
          <Box
            key={`max-panel-${panel.id}`}
            sx={{
              position: 'absolute',
              top: 0, left: 0, right: 0, bottom: 0,
              visibility: panel.id === maximizedPanel ? 'visible' : 'hidden',
              zIndex: panel.id === maximizedPanel ? 1 : 0,
              display: 'flex',
              flexDirection: 'column'
            }}
          >
            {renderTerminal(panel)}
          </Box>
        ))}
      </Box>
    );
  }

  // Mobile: single panel view (tabs rendered by TerminalView)
  // All panels stay mounted at full-screen size, only the active one is visible
  if (isMobile && panels.length > 1) {
    return (
      <Box sx={{ height: '100%', position: 'relative', overflow: 'hidden' }}>
        {panels.map(panel => (
          <Box
            key={`mobile-panel-${panel.id}`}
            sx={{
              position: 'absolute',
              top: 0, left: 0, right: 0, bottom: 0,
              visibility: panel.id === activePanel ? 'visible' : 'hidden',
              zIndex: panel.id === activePanel ? 1 : 0,
              display: 'flex',
              flexDirection: 'column'
            }}
          >
            {renderTerminal(panel)}
          </Box>
        ))}
      </Box>
    );
  }

  if (panels.length === 1) {
    return (
      <PanelGroup key={`h-${windowId}-${panels.length}`} direction="horizontal" autoSaveId={saveKey(`h-${panels.length}`)} style={{ height: '100%' }}>
        <Panel id="panel-0" minSize={5}>
          {renderTerminal(panels[0])}
        </Panel>
      </PanelGroup>
    );
  }
  
  if (panels.length === 2) {
    return (
      <PanelGroup key={`h-${windowId}-${panels.length}`} direction="horizontal" autoSaveId={saveKey(`h-${panels.length}`)} style={{ height: '100%' }}>
        <Panel id="panel-0" minSize={5}>
          {renderTerminal(panels[0])}
        </Panel>
        <PanelResizeHandle style={hStyle('h')} />
        <Panel id="panel-1" minSize={5}>
          {renderTerminal(panels[1])}
        </Panel>
      </PanelGroup>
    );
  }
  
  if (panels.length === 3) {
    return (
      <PanelGroup key={`h-${windowId}-${panels.length}`} direction="horizontal" autoSaveId={saveKey(`h-${panels.length}`)} style={{ height: '100%' }}>
        <Panel id="panel-0" minSize={5}>
          {renderTerminal(panels[0])}
        </Panel>
        <PanelResizeHandle style={hStyle('h')} />
        <Panel id="panel-right" minSize={5}>
          <PanelGroup key={`v-${windowId}-${panels.length}`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}`)} style={{ height: '100%' }}>
            <Panel id="panel-1" minSize={5}>
              {renderTerminal(panels[1])}
            </Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-2" minSize={5}>
              {renderTerminal(panels[2])}
            </Panel>
          </PanelGroup>
        </Panel>
      </PanelGroup>
    );
  }
  
  // 4 panels: 2x2 grid
  if (panels.length === 4) {
    return (
    <PanelGroup key={`h-${windowId}-${panels.length}`} direction="horizontal" autoSaveId={saveKey(`h-${panels.length}`)} style={{ height: '100%' }}>
      <Panel id="panel-left-group" minSize={5}>
        <PanelGroup key={`v-${windowId}-${panels.length}`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}`)} style={{ height: '100%' }}>
          <Panel id="panel-0" minSize={5}>
            {renderTerminal(panels[0])}
          </Panel>
          <PanelResizeHandle style={hStyle('v')} />
          <Panel id="panel-2" minSize={5}>
            {renderTerminal(panels[2])}
          </Panel>
        </PanelGroup>
      </Panel>
      <PanelResizeHandle style={hStyle('h')} />
      <Panel id="panel-right-group" minSize={5}>
        <PanelGroup key={`v-${windowId}-${panels.length}-b`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}-b`)} style={{ height: '100%' }}>
          <Panel id="panel-1" minSize={5}>
            {renderTerminal(panels[1])}
          </Panel>
          <PanelResizeHandle style={hStyle('v')} />
          <Panel id="panel-3" minSize={5}>
            {renderTerminal(panels[3])}
          </Panel>
        </PanelGroup>
      </Panel>
    </PanelGroup>
    );
  }
  
  // 5 paneles: 2 columnas (2 + 3)
  if (panels.length === 5) {
    return (
      <PanelGroup key={`h-${windowId}-${panels.length}`} direction="horizontal" autoSaveId={saveKey(`h-${panels.length}`)} style={{ height: '100%' }}>
        <Panel id="panel-left" minSize={5}>
          <PanelGroup key={`v-${windowId}-${panels.length}`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}`)} style={{ height: '100%' }}>
            <Panel id="panel-0" minSize={5}>{renderTerminal(panels[0])}</Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-1" minSize={5}>{renderTerminal(panels[1])}</Panel>
          </PanelGroup>
        </Panel>
        <PanelResizeHandle style={hStyle('h')} />
        <Panel id="panel-right" minSize={5}>
          <PanelGroup key={`v-${windowId}-${panels.length}`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}-b`)} style={{ height: '100%' }}>
            <Panel id="panel-2" minSize={5}>{renderTerminal(panels[2])}</Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-3" minSize={5}>{renderTerminal(panels[3])}</Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-4" minSize={5}>{renderTerminal(panels[4])}</Panel>
          </PanelGroup>
        </Panel>
      </PanelGroup>
    );
  }
  
  // 6 paneles: 2x3 grid
  if (panels.length === 6) {
    return (
      <PanelGroup key={`h-${windowId}-${panels.length}`} direction="horizontal" autoSaveId={saveKey(`h-${panels.length}`)} style={{ height: '100%' }}>
        <Panel id="panel-left" minSize={5}>
          <PanelGroup key={`v-${windowId}-${panels.length}`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}`)} style={{ height: '100%' }}>
            <Panel id="panel-0" minSize={5}>{renderTerminal(panels[0])}</Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-1" minSize={5}>{renderTerminal(panels[1])}</Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-2" minSize={5}>{renderTerminal(panels[2])}</Panel>
          </PanelGroup>
        </Panel>
        <PanelResizeHandle style={hStyle('h')} />
        <Panel id="panel-right" minSize={5}>
          <PanelGroup key={`v-${windowId}-${panels.length}`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}-b`)} style={{ height: '100%' }}>
            <Panel id="panel-3" minSize={5}>{renderTerminal(panels[3])}</Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-4" minSize={5}>{renderTerminal(panels[4])}</Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-5" minSize={5}>{renderTerminal(panels[5])}</Panel>
          </PanelGroup>
        </Panel>
      </PanelGroup>
    );
  }
  
  // 7 paneles: 3 columnas (2 + 2 + 3)
  if (panels.length === 7) {
    return (
      <PanelGroup key={`h-${windowId}-${panels.length}`} direction="horizontal" autoSaveId={saveKey(`h-${panels.length}`)} style={{ height: '100%' }}>
        <Panel id="panel-left" minSize={5}>
          <PanelGroup key={`v-${windowId}-${panels.length}`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}`)} style={{ height: '100%' }}>
            <Panel id="panel-0" minSize={5}>{renderTerminal(panels[0])}</Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-1" minSize={5}>{renderTerminal(panels[1])}</Panel>
          </PanelGroup>
        </Panel>
        <PanelResizeHandle style={hStyle('h')} />
        <Panel id="panel-center" minSize={5}>
          <PanelGroup key={`v-${windowId}-${panels.length}`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}-b`)} style={{ height: '100%' }}>
            <Panel id="panel-2" minSize={5}>{renderTerminal(panels[2])}</Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-3" minSize={5}>{renderTerminal(panels[3])}</Panel>
          </PanelGroup>
        </Panel>
        <PanelResizeHandle style={hStyle('h')} />
        <Panel id="panel-right" minSize={5}>
          <PanelGroup key={`v-${windowId}-${panels.length}`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}-c`)} style={{ height: '100%' }}>
            <Panel id="panel-4" minSize={5}>{renderTerminal(panels[4])}</Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-5" minSize={5}>{renderTerminal(panels[5])}</Panel>
            <PanelResizeHandle style={hStyle('v')} />
            <Panel id="panel-6" minSize={5}>{renderTerminal(panels[6])}</Panel>
          </PanelGroup>
        </Panel>
      </PanelGroup>
    );
  }
  
  // 8 paneles: 2x4 grid
  return (
    <PanelGroup key={`h-${windowId}-${panels.length}`} direction="horizontal" autoSaveId={saveKey(`h-${panels.length}`)} style={{ height: '100%' }}>
      <Panel id="panel-left" minSize={5}>
        <PanelGroup key={`v-${windowId}-${panels.length}`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}`)} style={{ height: '100%' }}>
          <Panel id="panel-0" minSize={5}>{renderTerminal(panels[0])}</Panel>
          <PanelResizeHandle style={hStyle('v')} />
          <Panel id="panel-1" minSize={5}>{renderTerminal(panels[1])}</Panel>
          <PanelResizeHandle style={hStyle('v')} />
          <Panel id="panel-2" minSize={5}>{renderTerminal(panels[2])}</Panel>
          <PanelResizeHandle style={hStyle('v')} />
          <Panel id="panel-3" minSize={5}>{renderTerminal(panels[3])}</Panel>
        </PanelGroup>
      </Panel>
      <PanelResizeHandle style={hStyle('h')} />
      <Panel id="panel-right" minSize={5}>
        <PanelGroup key={`v-${windowId}-${panels.length}-b`} direction="vertical" autoSaveId={saveKey(`v-${panels.length}-b`)} style={{ height: '100%' }}>
          <Panel id="panel-4" minSize={5}>{renderTerminal(panels[4])}</Panel>
          <PanelResizeHandle style={hStyle('v')} />
          <Panel id="panel-5" minSize={5}>{renderTerminal(panels[5])}</Panel>
          <PanelResizeHandle style={hStyle('v')} />
          <Panel id="panel-6" minSize={5}>{renderTerminal(panels[6])}</Panel>
          <PanelResizeHandle style={hStyle('v')} />
          <Panel id="panel-7" minSize={5}>{renderTerminal(panels[7])}</Panel>
        </PanelGroup>
      </Panel>
    </PanelGroup>
  );
  };

  return (
    <>
      {renderLayout()}
      <LocalFileBrowser
        key={`fb-${fileBrowserKey}`}
        open={!!fileBrowserTerminalId}
        onClose={() => setFileBrowserTerminalId(null)}
        terminalId={fileBrowserMode === 'local' ? fileBrowserTerminalId : null}
        mode={fileBrowserMode}
        sshConnectionId={fileBrowserSshId}
      />
      {/* Terminal capture modal */}
      <Dialog open={captureContent !== null} onClose={() => setCaptureContent(null)} maxWidth="md" fullWidth
        PaperProps={{ sx: { backgroundColor: '#1a1a1a', maxHeight: '80vh' } }}>
        <DialogTitle sx={{ color: '#ccc', fontSize: '14px', borderBottom: '1px solid #333', py: 1, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>Terminal Content</span>
          <Button size="small" sx={{ fontSize: '11px', textTransform: 'none', color: '#00ff00' }}
            onClick={async () => {
              if (!captureContent) return;
              // Modern clipboard API works on mobile + HTTPS; fall back to
              // execCommand for ancient browsers. execCommand is deprecated
              // and silently blocked on mobile, which was why the button
              // appeared to do nothing on a phone.
              try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                  await navigator.clipboard.writeText(captureContent);
                  if (navigator.vibrate) navigator.vibrate(20);
                  return;
                }
              } catch (_) {}
              try {
                const ta = document.createElement('textarea');
                ta.value = captureContent;
                ta.style.cssText = 'position:fixed;left:-9999px;opacity:0';
                document.body.appendChild(ta);
                ta.focus(); ta.select();
                document.execCommand('copy');
                document.body.removeChild(ta);
              } catch (_) {}
            }}>
            Copy all
          </Button>
        </DialogTitle>
        <DialogContent sx={{ p: 0 }}>
          {captureLoading ? (
            <Box sx={{ p: 3, textAlign: 'center', color: '#888' }}>Capturing...</Box>
          ) : (
            <pre
              ref={capturePreRef}
              style={{
                margin: 0, padding: '12px', color: '#ccc', fontSize: '12px',
                fontFamily: '"Fira Code", monospace', backgroundColor: '#000',
                whiteSpace: 'pre-wrap', wordBreak: 'break-all', overflow: 'auto',
                userSelect: 'text', WebkitUserSelect: 'text',
                MozUserSelect: 'text', msUserSelect: 'text',
                WebkitTouchCallout: 'default',
                touchAction: 'auto',
                maxHeight: '60vh', lineHeight: '1.4', cursor: 'text'
              }}
            >{captureContent}</pre>
          )}
        </DialogContent>
        <DialogActions sx={{ borderTop: '1px solid #333' }}>
          <Button onClick={() => setCaptureContent(null)} sx={{ color: '#888' }}>Close</Button>
        </DialogActions>
      </Dialog>

      {voiceToast && (
        <Box sx={{
          position: 'fixed', bottom: 16, left: '50%', transform: 'translateX(-50%)',
          zIndex: 1400, maxWidth: '80vw', px: 2, py: 1, borderRadius: 2,
          // Only says what happened: taps go through to what is under it
          // (the modo voz mic sits right there).
          pointerEvents: 'none',
          backgroundColor: 'rgba(18,18,18,0.97)',
          border: `1px solid ${voiceToast.tone === 'error' ? '#8a3b3b' : voiceToast.tone === 'pending' ? '#8a6d1f' : voiceToast.tone === 'busy' ? '#555' : '#2e6b3e'}`,
          color: '#ddd', fontSize: '12px', boxShadow: '0 4px 18px rgba(0,0,0,0.5)'
        }}>
          {voiceToast.tone === 'ok' && <Box component="span" sx={{ color: '#00aa55', mr: 0.75 }}>Enviado:</Box>}
          {voiceToast.tone === 'error' && <Box component="span" sx={{ color: '#ff6b6b', mr: 0.75 }}>Error:</Box>}
          {voiceToast.tone === 'pending' && <Box component="span" sx={{ color: '#e0b050', mr: 0.75 }}>Pendiente:</Box>}
          <Box component="span" sx={{ opacity: 0.9 }}>{voiceToast.text}</Box>
        </Box>
      )}

      {/* Voice transcription review — edit before sending into the terminal */}
      <Dialog
        open={voiceDialog.open}
        onClose={() => closeVoiceDialog(!voiceDialog.recovered)}
        maxWidth="sm" fullWidth
        PaperProps={{ sx: { backgroundColor: '#1a1a1a' } }}
      >
        <DialogTitle sx={{ color: '#ccc', fontSize: '14px', borderBottom: '1px solid #333', py: 1 }}>
          {voiceDialog.recovered ? 'Mensaje de voz guardado sin conexión' : 'Revisar mensaje de voz'}
        </DialogTitle>
        <DialogContent sx={{ pt: 2 }}>
          {voiceDialog.loading ? (
            <Box sx={{ p: 3, textAlign: 'center', color: '#888', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1.5 }}>
              <CircularProgress size={24} sx={{ color: '#00ff00' }} />
              <span>Transcribiendo…</span>
            </Box>
          ) : voiceDialog.error && !voiceDialog.text ? (
            <Typography sx={{ color: '#ff6b6b', fontSize: '13px', py: 1 }}>{voiceDialog.error}</Typography>
          ) : (
            <>
              {voiceDialog.error && (
                <Typography sx={{ color: '#ff6b6b', fontSize: '12px', mb: 1 }}>{voiceDialog.error}</Typography>
              )}
              {voiceDialog.note && (
                <Typography sx={{ color: '#e0b050', fontSize: '12px', mb: 1 }}>{voiceDialog.note}</Typography>
              )}
              <Typography sx={{ color: '#888', fontSize: '11px', mb: 1 }}>
                Corrige lo que haga falta y envíalo: se escribe en el terminal y se envía con Enter.
              </Typography>
              <TextField
                autoFocus multiline minRows={3} maxRows={10} fullWidth
                value={voiceDialog.text}
                onChange={(e) => setVoiceDialog(v => ({ ...v, text: e.target.value }))}
                placeholder="Texto transcrito…"
                InputProps={{ sx: { color: '#eee', fontFamily: '"Fira Code", monospace', fontSize: '13px' } }}
              />
            </>
          )}
        </DialogContent>
        <DialogActions sx={{ borderTop: '1px solid #333' }}>
          <Button onClick={() => closeVoiceDialog(true)} sx={{ color: '#888' }}>
            {voiceDialog.recovered ? 'Descartar' : 'Cancelar'}
          </Button>
          <Button
            onClick={sendVoiceText}
            variant="contained" color="success"
            disabled={voiceDialog.loading || !voiceDialog.text.trim()}
          >
            Enviar
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

export default PanelManager;