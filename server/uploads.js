/**
 * File uploads for the file browsers (local and SFTP).
 *
 * The file goes to disk while it arrives, not to memory: a 150 MB upload
 * held in RAM twice (multer's buffer, then the write) is how big uploads
 * failed. Every failure answers JSON, because the browsers read JSON; the
 * default Express error page made them say "Unexpected token '<'".
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const multer = require('multer');

const MAX_UPLOAD_BYTES = Number(process.env.MUXTERM_MAX_UPLOAD_BYTES) || 2 * 1024 * 1024 * 1024;
const TMP_DIR = path.join(os.tmpdir(), 'muxterm-uploads');

fs.mkdirSync(TMP_DIR, { recursive: true, mode: 0o700 });
// Old files here are uploads a restart or a crash cut. Only old ones: another
// MuxTerm on this machine may be receiving one right now.
try {
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  for (const name of fs.readdirSync(TMP_DIR)) {
    const p = path.join(TMP_DIR, name);
    try { if (fs.statSync(p).mtimeMs < dayAgo) fs.unlinkSync(p); } catch (e) { /* ignore */ }
  }
} catch (e) { /* ignore */ }

// multer's own disk storage leaves the half-written file behind when the
// browser cuts the upload (it only removes files it finished). This one
// removes it whenever the incoming stream ends early or fails.
const storage = {
  _handleFile(req, file, cb) {
    const p = path.join(TMP_DIR, crypto.randomBytes(16).toString('hex'));
    const out = fs.createWriteStream(p);
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      file.stream.unpipe(out);
      out.destroy();
      fs.unlink(p, () => {});
      cb(err);
    };
    file.stream.on('data', (d) => { size += d.length; });
    file.stream.on('error', fail);
    file.stream.on('close', () => { if (!file.stream.readableEnded) fail(new Error('Upload cut')); });
    out.on('error', fail);
    out.on('finish', () => {
      if (settled) return;
      settled = true;
      cb(null, { path: p, size });
    });
    file.stream.pipe(out);
  },
  _removeFile(req, file, cb) {
    fs.unlink(file.path, () => cb(null));
  }
};

const upload = multer({ storage, limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });

function gb(bytes) {
  return bytes >= 1024 ** 3 ? `${Math.round(bytes / 1024 ** 3)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

/** Middleware: one file in `field`, kept at req.file.path. Errors answer JSON. */
function receiveFile(field) {
  const one = upload.single(field);
  return (req, res, next) => one(req, res, (err) => {
    if (!err && !req.file) return res.status(400).json({ status: 'error', message: 'No llegó ningún archivo' });
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ status: 'error', message: `El archivo supera el máximo de ${gb(MAX_UPLOAD_BYTES)}` });
    }
    res.status(400).json({ status: 'error', message: `No se pudo recibir el archivo: ${err.message}` });
  });
}

/** Drop the received file; for when the handler is done with it or fails. */
function discard(file) {
  if (file && file.path) fs.unlink(file.path, () => {});
}

/**
 * Put the received file at dest: a rename, or a copy across filesystems.
 * Overwriting keeps what writing into the file kept before: its mode (a
 * script stays executable), and a symlink is written through, not replaced.
 */
async function moveInto(file, dest) {
  let st = null;
  try { st = await fs.promises.lstat(dest); } catch (e) { /* new file */ }
  if (st && st.isSymbolicLink()) {
    await fs.promises.copyFile(file.path, dest);
    await fs.promises.unlink(file.path);
    return;
  }
  if (st && st.isFile()) await fs.promises.chmod(file.path, st.mode & 0o7777).catch(() => {});
  try {
    await fs.promises.rename(file.path, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fs.promises.copyFile(file.path, dest);
    await fs.promises.unlink(file.path);
  }
}

module.exports = { receiveFile, discard, moveInto, MAX_UPLOAD_BYTES, TMP_DIR };
