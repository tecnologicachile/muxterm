/**
 * The web interface, served so a phone downloads little and only once:
 * hashed assets are gzipped and never asked for again, while the page and the
 * service worker are always checked. No dependency: the few text assets are
 * compressed once and kept in memory.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const TYPES = { '.js': 'application/javascript; charset=UTF-8', '.css': 'text/css; charset=UTF-8' };

module.exports = function staticUi(root) {
  const router = express.Router();
  const gz = new Map();   // file -> { mtimeMs, size, body }

  router.get('/assets/:name', (req, res, next) => {
    const name = path.basename(req.params.name);
    const file = path.join(root, 'assets', name);
    fs.stat(file, (err, st) => {
      // Not index.html: a page kept on a phone would take it for the script.
      if (err || !st.isFile()) return res.status(404).type('text/plain').send('Not found');
      res.set('Cache-Control', 'public, max-age=31536000, immutable');
      res.set('Vary', 'Accept-Encoding');
      const type = TYPES[path.extname(name)];
      if (!type || st.size < 1024 || !req.acceptsEncodings('gzip')) return next();
      const send = (body) => res.set({ 'Content-Type': type, 'Content-Encoding': 'gzip' }).end(body);
      const hit = gz.get(file);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return send(hit.body);
      fs.readFile(file, (e, raw) => {
        if (e) return next();
        zlib.gzip(raw, { level: 9 }, (e2, body) => {
          if (e2) return next();
          if (gz.size > 40) gz.clear();   // leftovers of earlier deploys
          gz.set(file, { mtimeMs: st.mtimeMs, size: st.size, body });
          send(body);
        });
      });
    });
  });

  router.use(express.static(root, {
    setHeaders: (res, file) => {
      if (/(index\.html|sw\.js)$/.test(file)) res.set('Cache-Control', 'no-cache');
      else if (file.includes(`${path.sep}assets${path.sep}`)) res.set('Cache-Control', 'public, max-age=31536000, immutable');
    }
  }));
  return router;
};
