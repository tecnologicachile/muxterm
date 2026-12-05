const { spawn } = require('child_process');

/**
 * One loudness for every reply read aloud. tts-1 renders each request on its
 * own, and the same voice comes out a few dB louder or softer from one reply
 * (or one piece of a long reply) to the next. The server asks OpenAI for raw
 * samples, measures them, brings them to one level with a single gain for
 * the whole piece (the voice keeps its own rise and fall), and encodes the
 * mp3 itself.
 */

const RATE = 24000;            // OpenAI's raw format: 24 kHz, 16-bit, mono
// tts-1 "nova" arrives at -24 to -29 dBFS. -16 is loud for a phone in a car;
// on real replies the limiter then touches at most 0.25% of the samples.
const TARGET_DB = -16;
const MAX_BOOST_DB = 15;       // never lift a near-silent piece into noise
const MAX_CUT_DB = -12;
const KNEE = 0.7;              // above this the limiter bends peaks down
const CEIL = 0.94;             // ...toward -0.5 dBFS: the mp3 decoder overshoots a little

/**
 * Speech level in dBFS: the mean power of 50 ms frames, gated like EBU R128
 * (absolute gate at -50 dBFS, then frames 10 dB under that mean dropped) so
 * pauses between sentences do not pull it down. null when all is silence.
 */
function measure(samples) {
  const frame = Math.round(RATE * 0.05);
  const powers = [];
  let peak = 0;
  for (let i = 0; i + frame <= samples.length; i += frame) {
    let e = 0;
    for (let j = i; j < i + frame; j++) {
      const v = samples[j] / 32768;
      e += v * v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
    }
    powers.push(e / frame);
  }
  const loud = powers.filter(p => p > 1e-5);
  if (!loud.length) return null;
  const m1 = loud.reduce((a, b) => a + b, 0) / loud.length;
  const kept = loud.filter(p => p > m1 * 0.1);
  const m = kept.reduce((a, b) => a + b, 0) / kept.length;
  return { level: 10 * Math.log10(m), peak: peak > 0 ? 20 * Math.log10(peak) : -Infinity };
}

/** The gain to the target, within bounds, and the samples with it applied. */
function level(pcm) {
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  const m = measure(samples);
  if (!m) return { pcm, level: null, gainDb: 0, limited: 0 };
  const gainDb = Math.max(MAX_CUT_DB, Math.min(MAX_BOOST_DB, TARGET_DB - m.level));
  const g = Math.pow(10, gainDb / 20);
  const out = Buffer.alloc(samples.length * 2);
  let limited = 0;
  for (let i = 0; i < samples.length; i++) {
    let v = (samples[i] / 32768) * g;
    const a = v < 0 ? -v : v;
    if (a > KNEE) {
      // Soft knee: bends toward the ceiling and never reaches it.
      const bent = KNEE + (CEIL - KNEE) * Math.tanh((a - KNEE) / (CEIL - KNEE));
      v = v < 0 ? -bent : bent;
      limited++;
    }
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  return { pcm: out, level: m.level, peak: m.peak, gainDb, limited };
}

/** mp3 of raw samples, via ffmpeg (lame at its fastest setting). */
function encodeMp3(pcm, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = spawn('ffmpeg', ['-v', 'error', '-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', 'pipe:0',
        '-c:a', 'libmp3lame', '-b:a', '64k', '-compression_level', '9', '-f', 'mp3', 'pipe:1'],
        { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { reject(e); return; }
    const chunks = [];
    let err = '';
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} }, timeoutMs);
    p.stdout.on('data', (c) => chunks.push(c));
    p.stderr.on('data', (c) => { if (err.length < 500) err += c; });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      const mp3 = Buffer.concat(chunks);
      if (code === 0 && mp3.length) resolve(mp3);
      else reject(new Error(`ffmpeg exited ${code}: ${err.trim().slice(0, 200)}`));
    });
    p.stdin.on('error', () => {});   // a dead ffmpeg is reported by 'close'
    p.stdin.end(pcm);
  });
}

/** A WAV of raw samples: what is sent if ffmpeg cannot run. Bigger, same sound. */
function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

module.exports = { measure, level, encodeMp3, wav, RATE, TARGET_DB };
