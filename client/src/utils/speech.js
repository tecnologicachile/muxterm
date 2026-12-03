/**
 * Reading Claude's replies out loud, using the browser's own speech synthesis.
 *
 * No API key and no round trip: the voice is whatever the phone already has.
 * Swapping in OpenAI's TTS later only means replacing `speak` with an audio
 * element fed by the server.
 */

/** Markdown is for reading, not for listening — strip what would be noise. */
export function toSpeech(md) {
  const out = [];
  let inCode = false;
  for (const raw of String(md || '').split('\n')) {
    const line = raw.trimEnd();
    if (line.trim().startsWith('```')) { inCode = !inCode; continue; }
    if (inCode) continue;                                  // code read aloud is unbearable
    if (/^\s*\|.*\|\s*$/.test(line)) continue;             // tables likewise
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) continue;
    let t = line
      .replace(/^\s*#{1,6}\s+/, '')                        // heading marks
      .replace(/^\s*>\s?/, '')                             // quote marks
      .replace(/^\s*([-*+]|\d+[.)])\s+/, '')               // bullets
      .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')           // links: keep the label
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/\*([^*\n]+)\*/g, '$1');
    if (t.trim()) out.push(t.trim());
  }
  // Join with a period only where the line does not already end in
  // punctuation, or headings and list items run together as "Los números:.".
  return out.reduce((acc, line) => {
    if (!acc) return line;
    return /[.!?:;…]$/.test(acc) ? acc + ' ' + line : acc + '. ' + line;
  }, '').trim();
}

/**
 * Android Chrome populates the voice list asynchronously, and a speak() issued
 * before it is ready can do nothing at all — silently.
 */
function whenVoicesReady() {
  return new Promise((resolve) => {
    try {
      if ((window.speechSynthesis.getVoices() || []).length) return resolve();
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      window.speechSynthesis.addEventListener('voiceschanged', finish, { once: true });
      setTimeout(finish, 1200);          // speak with the default voice rather than hang
    } catch (e) { resolve(); }
  });
}

/** Prefer a Spanish voice when the device has one. */
function pickVoice() {
  try {
    const voices = window.speechSynthesis.getVoices() || [];
    return voices.find(v => /^es(-|_)/i.test(v.lang) && /google|natural|premium/i.test(v.name))
      || voices.find(v => /^es(-|_)/i.test(v.lang))
      || null;
  } catch (e) {
    return null;
  }
}

export function speechSupported() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

/**
 * Speak `text`, replacing anything already playing.
 *
 * Long utterances get cut off partway through in several browsers, so the text
 * is queued sentence by sentence; `onEnd` fires once the last chunk finishes.
 */
export function speak(text, { onEnd, onError, queue = false } = {}) {
  if (!speechSupported()) { if (onError) onError(new Error('sin soporte de voz')); return; }
  const clean = String(text || '').trim();
  if (!clean) { if (onEnd) onEnd(); return; }

  if (!queue) stopSpeaking();   // queue: let auto-play chain replies instead of cutting them

  const chunks = [];
  let buf = '';
  for (const piece of clean.split(/(?<=[.!?…])\s+/)) {
    if ((buf + ' ' + piece).trim().length > 220 && buf) { chunks.push(buf.trim()); buf = piece; }
    else buf = (buf + ' ' + piece).trim();
  }
  if (buf.trim()) chunks.push(buf.trim());

  whenVoicesReady().then(() => {
    const voice = pickVoice();
    let started = false;
    chunks.forEach((chunk, i) => {
      const u = new SpeechSynthesisUtterance(chunk);
      if (voice) u.voice = voice;
      u.lang = (voice && voice.lang) || 'es-ES';
      u.rate = 1.05;
      u.onstart = () => { started = true; };
      if (i === chunks.length - 1 && onEnd) u.onend = onEnd;
      if (onError) u.onerror = (e) => { if (e && e.error !== 'interrupted') onError(e); };
      try { window.speechSynthesis.speak(u); } catch (e) { if (onError) onError(e); }
    });
    // Chrome can leave the engine paused, where speak() queues but never plays.
    try { window.speechSynthesis.resume(); } catch (e) {}
    // Nothing started after a beat means it failed quietly; say so rather than
    // leaving a button that looks broken.
    setTimeout(() => {
      if (!started && onError) onError(new Error('El navegador no reprodujo la voz'));
    }, 1800);
  });
}

export function stopSpeaking() {
  try { window.speechSynthesis.cancel(); } catch (e) {}
}

/**
 * A long, inaudible WAV to loop between replies.
 *
 * A tab that is actively playing media does not get frozen with the screen off,
 * which is what keeps the socket alive and lets the next reply be spoken. It is
 * deliberately not digital silence: some engines discard a wholly silent track,
 * and Chrome only counts a tab as playing when there is some level.
 *
 * The level goes into a 15 Hz sine, below what the ear hears and what earbuds
 * reproduce. It used to alternate one step up and down every sample: a 4 kHz
 * tone, right where hearing is sharpest, and with a one-second loop it came
 * and went every second — a faint, endless beep while AUTO was on. The length
 * is a whole number of cycles, so the loop joins without a click.
 */
export function silentLoopUri(seconds = 30) {
  const rate = 8000;
  const hz = 15;
  const n = rate * Math.max(1, Math.round(seconds));   // whole seconds: whole cycles of 15 Hz
  const bytes = new Uint8Array(44 + n * 2);
  const dv = new DataView(bytes.buffer);
  const put = (off, str) => { for (let i = 0; i < str.length; i++) bytes[off + i] = str.charCodeAt(i); };
  put(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); put(8, 'WAVEfmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  put(36, 'data'); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    dv.setInt16(44 + i * 2, Math.round(Math.sin(2 * Math.PI * hz * i / rate) * 0.02 * 32767), true);
  }
  // A blob rather than a data URI: base64 would inflate the audio to something
  // the browser has to parse on every start.
  return URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
}

/**
 * Split `text` into pieces the server reads whole, cutting between sentences.
 *
 * The server stops at 4000 characters, so a longer reply used to end in the
 * middle with no warning.
 */
export function speechChunks(text, max = 3000) {
  const out = [];
  let buf = '';
  const flush = () => { if (buf.trim()) out.push(buf.trim()); buf = ''; };
  for (const piece of String(text || '').split(/(?<=[.!?…:;])\s+/)) {
    let p = piece;
    // One "sentence" longer than a whole piece: cut it at a space.
    while (p.length > max) {
      flush();
      let cut = p.lastIndexOf(' ', max);
      if (cut < max / 2) cut = max;
      out.push(p.slice(0, cut).trim());
      p = p.slice(cut).trim();
    }
    if (buf && buf.length + 1 + p.length > max) flush();
    buf = buf ? buf + ' ' + p : p;
  }
  flush();
  return out;
}

/**
 * Which of the replies new to this view to read aloud.
 *
 * Live events: all of them. The first history after opening: none. A later
 * history of the same transcript is a reconnect (a phone with the screen off
 * drops the socket often): what is new in it arrived while it was down and
 * used to go unread, so the last few. A history of another transcript (a
 * resumed or brand-new session in the pane) is old talk: none.
 */
export function repliesToRead(fresh, { backlog, primed, sameFile }) {
  if (!backlog) return fresh;
  return primed && sameFile ? fresh.slice(-3) : [];
}

/** Fetch the server-rendered mp3 for `text` as an object URL. */
export async function fetchSpeechUrl(text, token, attempts = 3) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    // A phone switching networks, or a WebView that has just been thawed,
    // drops the odd request as a bare "Failed to fetch". That is worth a
    // second try; a rejection from the server is not.
    if (i) await new Promise((res) => setTimeout(res, 1500 * i));
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 45000);
    try {
      const r = await fetch('/api/voice/speak', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: ctl.signal
      });
      if (!r.ok) {
        let msg = `No se pudo generar la voz (${r.status})`;
        try { const d = await r.json(); if (d && d.message) msg = d.message; } catch (e) {}
        throw Object.assign(new Error(msg), { final: true });
      }
      return URL.createObjectURL(await r.blob());
    } catch (e) {
      if (e && e.final) throw e;
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw Object.assign(new Error('Sin conexión con el servidor al generar la voz'), { network: true });
}

/**
 * A short tone as a data URI.
 *
 * With the screen off a beep is the only feedback there is, so recording has to
 * announce itself audibly or you cannot tell whether it started.
 */
export function toneUri(freq = 880, ms = 140, volume = 0.3) {
  const rate = 8000;
  const n = Math.round(rate * ms / 1000);
  const bytes = new Uint8Array(44 + n);
  const dv = new DataView(bytes.buffer);
  const put = (off, str) => { for (let i = 0; i < str.length; i++) bytes[off + i] = str.charCodeAt(i); };
  put(0, 'RIFF'); dv.setUint32(4, 36 + n, true); put(8, 'WAVEfmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate, true);
  dv.setUint16(32, 1, true); dv.setUint16(34, 8, true);
  put(36, 'data'); dv.setUint32(40, n, true);
  for (let i = 0; i < n; i++) {
    // Fade the edges or the tone clicks on start and stop.
    const fade = Math.min(1, Math.min(i, n - i) / (rate * 0.01));
    bytes[44 + i] = 128 + Math.round(Math.sin(2 * Math.PI * freq * i / rate) * 127 * volume * fade);
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return 'data:audio/wav;base64,' + btoa(bin);
}

/** Play a tone without disturbing whatever the main player is doing. */
export function playTone(uri) {
  try {
    const a = new Audio(uri);
    a.volume = 0.6;
    a.play().catch(() => {});
  } catch (e) {}
}

/**
 * The cues the companion app gives with its own tones, for the browser's
 * recorder: you hear that it started, that it stopped, and whether it went.
 * Without them, dictating without looking (driving) is guesswork.
 */
const CUES = {
  start: [[880, 140]],
  stop: [[660, 120]],
  sent: [[990, 90], [1320, 110]],
  fail: [[330, 420]]
};
const cueCache = {};
export function cue(kind) {
  const steps = CUES[kind];
  if (!steps) return;
  let at = 0;
  for (const [freq, ms] of steps) {
    const key = freq + ':' + ms;
    const uri = cueCache[key] || (cueCache[key] = toneUri(freq, ms, 0.35));
    setTimeout(() => playTone(uri), at);
    at += ms + 60;
  }
}
