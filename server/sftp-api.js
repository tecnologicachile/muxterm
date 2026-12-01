const express = require('express');
const SftpClient = require('ssh2-sftp-client');
const path = require('path');
const fs = require('fs');
const { receiveFile, discard } = require('./uploads');
const router = express.Router();

// Store active SFTP connections per session
const connections = new Map();


// Get or create SFTP connection
async function getConnection(sessionId, config) {
  if (connections.has(sessionId)) {
    const conn = connections.get(sessionId);
    // Test if still alive
    try {
      await conn.client.stat('/');
      return conn.client;
    } catch (e) {
      connections.delete(sessionId);
    }
  }

  const client = new SftpClient();
  await client.connect({
    host: config.host,
    port: config.port || 22,
    username: config.username,
    password: config.password
  });
  connections.set(sessionId, { client, config, lastUsed: Date.now() });
  return client;
}

// Connect endpoint
router.post('/connect', async (req, res) => {
  try {
    const { host, port, username } = req.body;
    let { password } = req.body;
    // If no password provided, try local encrypted cache (ssh credentials shared)
    if (!password) {
      try {
        const database = require('../db/database');
        const credEncryption = require('./credential-encryption');
        const cacheKey = `ssh:${host}:${port || 22}:${username}`;
        const cached = database.getCachedCredential(req.userId, cacheKey);
        if (cached) password = credEncryption.decrypt(cached.encrypted_password, cached.password_iv);
      } catch (e) {}
    }
    const sessionId = `${req.userId}_${host}_${username}`;
    const client = await getConnection(sessionId, { host, port, username, password });
    const list = await client.list('/');
    res.json({ status: 'ok', sessionId, files: formatFiles(list, '/') });
  } catch (e) {
    res.status(400).json({ status: 'error', message: e.message });
  }
});

// Connect by SSH connection ID (uses saved credentials + encrypted password cache)
router.post('/connect-by-id', async (req, res) => {
  try {
    const { sshConnectionId } = req.body;
    const database = require('../db/database');
    const credEncryption = require('./credential-encryption');
    const conn = database.getSshConnection(sshConnectionId);
    if (!conn || conn.user_id !== req.userId) {
      return res.status(404).json({ status: 'error', message: 'SSH connection not found' });
    }
    // Get password from encrypted cache
    let password = conn.password;
    if (!password) {
      const cacheKey = `ssh:${conn.host}:${conn.port || 22}:${conn.username}`;
      const cached = database.getCachedCredential(req.userId, cacheKey);
      if (cached) password = credEncryption.decrypt(cached.encrypted_password, cached.password_iv);
    }
    if (!password) return res.status(400).json({ status: 'error', message: 'No credentials available' });

    const sessionId = `${req.userId}_${conn.host}_${conn.username}`;
    const client = await getConnection(sessionId, {
      host: conn.host, port: conn.port || 22, username: conn.username, password
    });
    // Prefer the connection's saved initial_path (typically from the
    // Bitwarden Initial_Path custom field) when present; otherwise fall
    // back to the SSH home directory. Mirrors the `cd <path>` that the
    // terminal side does on SSH open, so opening the file browser from a
    // terminal that already has an initial_path lands the user in the
    // same place.
    let startPath = '.';
    if (conn.initial_path) {
      try {
        const rp = await client.realPath(conn.initial_path);
        startPath = rp || conn.initial_path;
      } catch (e) {
        startPath = conn.initial_path;
      }
    } else {
      try { startPath = await client.realPath('.'); } catch (e) { startPath = `/home/${conn.username}`; }
    }
    let list;
    try {
      list = await client.list(startPath);
    } catch (e) {
      // initial_path might be unreadable/missing on the remote — fall
      // back to home so the file browser still opens.
      try { startPath = await client.realPath('.'); } catch (_) { startPath = `/home/${conn.username}`; }
      list = await client.list(startPath);
    }
    res.json({ status: 'ok', sessionId, path: startPath, files: formatFiles(list, startPath) });
  } catch (e) {
    res.status(400).json({ status: 'error', message: e.message });
  }
});

// List directory
router.post('/list', async (req, res) => {
  try {
    const { sessionId } = req.body;
    let dirPath = req.body.path || '/';
    const conn = connections.get(sessionId);
    if (!conn) return res.status(401).json({ status: 'error', message: 'Not connected' });
    // Typed paths: ~ is where the SFTP session starts; a file opens its folder.
    if (dirPath === '~' || dirPath.startsWith('~/')) {
      const home = await conn.client.realPath('.');
      dirPath = path.posix.join(home, dirPath.slice(1)) || '/';
    }
    let selected;
    try {
      const st = await conn.client.stat(dirPath);
      if (st && st.isFile) { selected = path.posix.basename(dirPath); dirPath = path.posix.dirname(dirPath); }
    } catch (e) {
      return res.status(404).json({ status: 'error', message: `No existe o no se puede abrir: ${dirPath}` });
    }
    const list = await conn.client.list(dirPath);
    res.json({ status: 'ok', path: dirPath, files: formatFiles(list, dirPath), selected });
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

// Create directory
router.post('/mkdir', async (req, res) => {
  try {
    const { sessionId, path: dirPath } = req.body;
    const conn = connections.get(sessionId);
    if (!conn) return res.status(401).json({ status: 'error', message: 'Not connected' });
    await conn.client.mkdir(dirPath, true);
    res.json({ status: 'ok' });
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

// Delete file or directory
router.post('/delete', async (req, res) => {
  try {
    const { sessionId, path: filePath, isDir } = req.body;
    const conn = connections.get(sessionId);
    if (!conn) return res.status(401).json({ status: 'error', message: 'Not connected' });
    if (isDir) {
      await conn.client.rmdir(filePath, true);
    } else {
      await conn.client.delete(filePath);
    }
    res.json({ status: 'ok' });
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

// Rename/move
router.post('/rename', async (req, res) => {
  try {
    const { sessionId, from, to } = req.body;
    const conn = connections.get(sessionId);
    if (!conn) return res.status(401).json({ status: 'error', message: 'Not connected' });
    await conn.client.rename(from, to);
    res.json({ status: 'ok' });
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

// Upload file
router.post('/upload', receiveFile('file'), async (req, res) => {
  try {
    const { sessionId, path: destPath } = req.body;
    // Same check as download: a session id names its owner.
    if (!sessionId || !String(sessionId).startsWith(`${req.userId}_`)) return res.status(403).json({ status: 'error', message: 'Forbidden' });
    const conn = connections.get(sessionId);
    if (!conn) return res.status(401).json({ status: 'error', message: 'Not connected' });
    await conn.client.put(fs.createReadStream(req.file.path), destPath);
    res.json({ status: 'ok' });
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  } finally {
    discard(req.file);
  }
});

// Download file
router.get('/download', async (req, res) => {
  try {
    const { sessionId, path: filePath } = req.query;
    const conn = connections.get(sessionId);
    if (!conn) return res.status(401).json({ status: 'error', message: 'Not connected' });
    // Verify ownership
    if (!sessionId.startsWith(`${req.userId}_`)) return res.status(403).json({ status: 'error', message: 'Forbidden' });
    res.setHeader('Content-Disposition', `attachment; filename="${path.basename(filePath)}"`);
    await conn.client.get(filePath, res);
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

// Disconnect
router.post('/disconnect', async (req, res) => {
  try {
    const { sessionId } = req.body;
    const conn = connections.get(sessionId);
    if (conn) {
      await conn.client.end();
      connections.delete(sessionId);
    }
    res.json({ status: 'ok' });
  } catch (e) {
    res.json({ status: 'ok' });
  }
});

function formatFiles(list, parentPath) {
  return list.map(item => ({
    id: path.join(parentPath, item.name),
    path: path.join(parentPath, item.name),
    name: item.name,
    type: item.type === 'd' ? 'folder' : 'file',
    size: item.size,
    date: new Date(item.modifyTime),
    parent: parentPath === '/' ? 0 : parentPath
  }));
}

// Cleanup stale connections every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [id, conn] of connections) {
    if (now - conn.lastUsed > 30 * 60 * 1000) { // 30 min idle
      conn.client.end().catch(() => {});
      connections.delete(id);
    }
  }
}, 10 * 60 * 1000);

module.exports = router;
