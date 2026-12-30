require('dotenv').config({ path: require('./paths').envFile });
const express = require('express');
const http = require('http');
const https = require('https');
const socketIo = require('socket.io');
const cors = require('cors');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const paths = require('./paths');

const authRoutes = require('./auth');
const ttydManager = require('./ttyd-manager');
const claudeSessions = require('./claude-sessions');
const claudeSearch = require('./claude-search');
const jwt = require('jsonwebtoken');
const database = require('../db/database');
const tmuxManager = require('../utils/tmuxManager');
const logger = require('./utils/logger');
const tracer = require('./utils/persistenceTracer');
const updateChecker = require('./update-checker');
const systemSettings = require('./system-settings');
const httpProxy = require('http-proxy');
const guacamoleManager = require('./guacamole-manager');
const credEncryption = require('./credential-encryption');

// Encrypted credential cache helpers (stored in DB, not in memory)
function cachePassword(userId, type, host, port, username, password, source, vaultItemId) {
  if (!password) return;
  const cacheKey = `${type}:${host}:${port}:${username}`;
  const { ciphertext, iv } = credEncryption.encrypt(password);
  database.cacheCredential(userId, cacheKey, ciphertext, iv, source || 'local', vaultItemId || null);
}

function getCachedPassword(userId, type, host, port, username) {
  const cacheKey = `${type}:${host}:${port}:${username}`;
  const cached = database.getCachedCredential(userId, cacheKey);
  if (cached) {
    return credEncryption.decrypt(cached.encrypted_password, cached.password_iv);
  }
  return null;
}

const app = express();

// Try HTTPS first, fallback to HTTP
let server;
try {
  const certsDir = paths.certsDir;
  if (fs.existsSync(certsDir)) {
    const files = fs.readdirSync(certsDir);
    // rootCA.pem also ends in .pem and carries no -key, so without excluding it
    // the CA could be served as the site certificate depending on readdir order.
    const certFile = files.find(f => f.endsWith('.pem') && !f.includes('-key') && !f.startsWith('rootCA'));
    const keyFile = files.find(f => f.endsWith('-key.pem'));
    if (certFile && keyFile) {
      server = https.createServer({
        cert: fs.readFileSync(path.join(certsDir, certFile)),
        key: fs.readFileSync(path.join(certsDir, keyFile))
      }, app);
      console.log('[HTTPS] Enabled with certificate:', certFile);
    }
  }
} catch (e) {
  console.log('[HTTPS] Failed to load certs:', e.message);
}
if (!server) {
  server = http.createServer(app);
  console.log('[HTTP] Running without SSL');
}
// Node cuts any request still arriving after 5 minutes; a big upload over
// a phone or a slow link takes longer than that.
server.requestTimeout = 60 * 60 * 1000;

// Socket.io uses /socket.io/ path, ttyd uses /ttyd/ path - no conflict
const io = socketIo(server, {
  cors: {
    origin: process.env.NODE_ENV === 'production'
      ? false
      : ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:3003'],
    credentials: true
  },
  path: '/socket.io/'
});


app.use(cors({
  origin: process.env.NODE_ENV === 'production' 
    ? false 
    : ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:3003'],
  credentials: true
}));

app.use(express.json());
// Session configuration without Redis for testing
// A package started with no .env has no session secret yet: mint one and
// keep it, as auth.js does for JWT_SECRET, so sessions survive restarts.
if (!process.env.SESSION_SECRET) {
  const secret = require('crypto').randomBytes(32).toString('base64');
  process.env.SESSION_SECRET = secret;
  try {
    const envPath = paths.envFile;
    const envContent = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
    if (!envContent.includes('SESSION_SECRET=')) fs.appendFileSync(envPath, `\nSESSION_SECRET=${secret}\n`);
  } catch (e) { /* in-memory only this run */ }
}
app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    maxAge: 1000 * 60 * 60 * 24 * 7 // 7 days
  }
}));

app.use('/api/auth', authRoutes);


// Serve CA certificate for easy installation on other devices
// SFTP file browser API (mounted after authenticateToken is defined)

// Sideloadable build of the companion app (see android/). There is no adb
// link to the phone, so the app is downloaded from here and installed by hand.
app.get('/app.apk', (req, res) => {
  const apk = path.join(__dirname, '..', 'android', 'build', 'muxterm.apk');
  if (!fs.existsSync(apk)) return res.status(404).send('APK not built');
  res.type('application/vnd.android.package-archive');
  res.download(apk, 'muxterm.apk');
});

app.get(['/ca.pem', '/ca.crt'], (req, res) => {
  const caPath = path.join(paths.certsDir, 'rootCA.pem');
  if (!fs.existsSync(caPath)) return res.status(404).send('CA certificate not available');
  // Android's certificate installer rejects a .pem name, so offer .crt too —
  // same bytes, and it saves renaming the file on the phone.
  const asCrt = req.path.endsWith('.crt');
  res.type(asCrt ? 'application/x-x509-ca-cert' : 'application/x-pem-file');
  res.download(caPath, asCrt ? 'muxterm-ca.crt' : 'muxterm-ca.pem');
});

// Simple auth middleware for update endpoint
const authenticateToken = (req, res, next) => {
  // Accept token from header (standard) or query (for sendBeacon which can't set headers)
  const token = req.headers.authorization?.split(' ')[1] || req.query.token;

  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = {
      id: decoded.id,
      username: decoded.username || 'unknown'
    };
    next();
  } catch (error) {
    res.status(401).json({ error: 'Invalid token' });
  }
};

// SFTP file browser API
const sftpApi = require('./sftp-api');
// Local filesystem browser API (for local terminals)
const localFsApi = require('./local-fs-api');
// Vaultwarden integration
const vaultwardenApi = require('./vaultwarden-api');
app.use('/api/sftp', authenticateToken, (req, res, next) => {
  req.userId = req.user.id;
  next();
}, sftpApi);
app.use('/api/localfs', authenticateToken, (req, res, next) => {
  req.userId = req.user.id;
  next();
}, localFsApi);

// Who is connected over socket.io right now. Tells a page that loaded but
// never got its live feed (a WebView, say) apart from one that never
// connected at all — without a debugger on the device.
app.get('/api/diag/sockets', authenticateToken, (req, res) => {
  const sockets = [];
  for (const [id, s] of io.of('/').sockets) {
    sockets.push({
      id,
      userId: s.userId,
      username: s.username,
      transport: s.conn && s.conn.transport ? s.conn.transport.name : null,
      ua: String(s.handshake.headers['user-agent'] || '').slice(0, 90),
      since: s.handshake.time,
      app: !!(s.handshake.auth && s.handshake.auth.app),     // the Android app, not a browser
      keptUi: !!(s.handshake.auth && s.handshake.auth.sw),   // page opened from the device's copy
      watching: s.claudeWatching ? [...s.claudeWatching.keys()] : []
    });
  }
  res.json({ status: 'ok', count: sockets.length, sockets, watchers: claudeSessions.describeWatchers() });
});

const diagApi = require('./diag-api');
app.use('/api/diag', authenticateToken, (req, res, next) => {
  req.userId = req.user.id;
  next();
}, diagApi);

app.use('/api/vault', authenticateToken, (req, res, next) => {
  req.userId = req.user.id;
  next();
}, vaultwardenApi);

// Voice transcription + injection API (records → Whisper → tmux send-keys)
const voiceApi = require('./voice-api');
app.use('/api/voice', authenticateToken, (req, res, next) => {
  req.userId = req.user.id;
  next();
}, voiceApi);

// Files pasted or dropped onto a terminal: saved here, and the browser
// types the path (see server/paste-files.js)
app.use('/api/paste-file', authenticateToken, require('./paste-files'));

// Claude Code chat view: which terminals are currently running Claude Code
app.get('/api/claude/panels', authenticateToken, (req, res) => {
  res.json({ status: 'ok', panels: claudeSessions.listClaudePanes() });
});

// The packaged-install updater (docs/design/actualizaciones.md). In a git
// checkout it reports mode "git" and does nothing; update.sh applies there.
app.get('/api/updater/status', authenticateToken, (req, res) => res.json({ status: 'ok', ...updater.status() }));
app.post('/api/updater/check', authenticateToken, async (req, res) => {
  try { const d = await updater.check(); res.json({ status: 'ok', version: d.version, apply: d.apply, reason: d.reason }); }
  catch (e) { res.status(502).json({ status: 'error', message: e.message }); }
});
app.post('/api/updater/postpone', authenticateToken, (req, res) => {
  const until = updater.postpone();
  if (!until) return res.json({ status: 'ok', postponed: false, message: 'nothing scheduled' });
  res.json({ status: 'ok', postponed: true, until });
});
app.post('/api/updater/channel', authenticateToken, (req, res) => {
  const who = database.findUserById(req.user.id);
  if (!who || !who.is_admin) return res.status(403).json({ status: 'error', message: 'admin only' });
  res.json({ status: 'ok', channel: updater.setChannel((req.body || {}).channel) });
});
app.post('/api/updater/apply', authenticateToken, async (req, res) => {
  // req.user carries only id and username; the role is in the database.
  const who = database.findUserById(req.user.id);
  if (!who || !who.is_admin) return res.status(403).json({ status: 'error', message: 'admin only' });
  try {
    const d = await updater.check();
    if (!d.apply && !req.body?.force) return res.json({ status: 'ok', applied: false, reason: d.reason });
    const r = await updater.apply(d.manifest);
    res.json({ status: 'ok', applied: true, ...r });
  } catch (e) { res.status(500).json({ status: 'error', message: e.message }); }
});

// Busy / done / waiting per Claude session, for the indicators and the
// "it finished" notices.
app.get('/api/claude/status', authenticateToken, (req, res) => {
  res.json({ status: 'ok', sessions: require('./claude-status').forUser(req.user.id) });
});

// Activity log of Claude sessions: what finished, what is waiting on you,
// and what you have already looked at. See docs/design/bandeja-actividad.md.
const claudeActivity = require('./claude-activity');
app.get('/api/activity', authenticateToken, (req, res) => {
  const { since, limit, terminalId } = req.query;
  res.json({ status: 'ok', events: claudeActivity.list(req.user.id, { since, limit, terminalId }) });
});
app.get('/api/activity/pending', authenticateToken, (req, res) => {
  res.json({ status: 'ok', events: claudeActivity.pending(req.user.id), unseen: claudeActivity.unseenByTerminal(req.user.id) });
});
app.post('/api/activity/seen', authenticateToken, (req, res) => {
  const { ids, terminalId, until } = req.body || {};
  if (!Array.isArray(ids) && !terminalId) return res.status(400).json({ status: 'error', message: 'ids or terminalId required' });
  res.json({ status: 'ok', updated: claudeActivity.markSeen(req.user.id, { ids, terminalId, until }) });
});
app.post('/api/activity/seen-all', authenticateToken, (req, res) => {
  res.json({ status: 'ok', updated: claudeActivity.markAllSeen(req.user.id) });
});

// Web Push: the browser subscribes through its service worker and hands us
// the subscription; the activity log uses it to reach the phone.
const webPush = require('./push');
app.get('/api/push/vapid-public-key', authenticateToken, (req, res) => {
  const key = webPush.publicKey();
  if (!key) return res.status(503).json({ status: 'error', message: 'Push not available' });
  res.json({ status: 'ok', key, devices: webPush.countFor(req.user.id) });
});
app.post('/api/push/subscribe', authenticateToken, (req, res) => {
  const { subscription } = req.body || {};
  if (!subscription || !subscription.endpoint) return res.status(400).json({ status: 'error', message: 'subscription required' });
  webPush.subscribe(req.user.id, subscription, req.headers['user-agent']);
  res.json({ status: 'ok', devices: webPush.countFor(req.user.id) });
});
app.post('/api/push/unsubscribe', authenticateToken, (req, res) => {
  const { endpoint } = req.body || {};
  res.json({ status: 'ok', removed: webPush.unsubscribe(req.user.id, endpoint), devices: webPush.countFor(req.user.id) });
});
app.post('/api/push/test', authenticateToken, async (req, res) => {
  const sent = await webPush.send(req.user.id, { title: 'MuxTerm', body: 'Los avisos al teléfono funcionan.', tag: 'muxterm-test', url: '/workspace' });
  res.json({ status: 'ok', sent });
});

// Idle time and memory per terminal, so the list can point at the ones
// worth closing when the machine runs short.
app.get('/api/terminals/usage', authenticateToken, (req, res) => {
  try {
    const all = require('./terminal-usage').usage();
    const mine = {};
    for (const [terminalId, u] of Object.entries(all.terminals)) {
      const t = ttydManager.getTerminal(terminalId);
      let owned = !!(t && t.userId === req.user.id);
      if (!t) {
        const row = database.findTerminalById(terminalId);
        owned = !!(row && row.user_id === req.user.id);
      }
      if (owned) mine[terminalId] = u;
    }
    res.json({ status: 'ok', terminals: mine, mem: all.mem });
  } catch (e) {
    logger.error('terminals/usage error: ' + e.message);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// Modo voz: "Enviar breve" adds this to the end of the dictated message, for
// replies heard over a speaker. Chosen per message: the browser asks for it
// with the send itself; the phone app sends on its own, so the page arms it
// here (POST /api/claude/brief) just before stopping the app's recorder, and
// the next send to that terminal takes it.
const BRIEF_SUFFIX = '(Responde breve, conciso y preciso: escucho tu respuesta por altavoz.)';
const BRIEF_TTL_MS = 120000;   // a dictation that fails does not leave it on
const briefArmed = new Map();  // terminalId -> { userId, at }

app.post('/api/claude/brief', authenticateToken, (req, res) => {
  const { terminalId } = req.body || {};
  if (!terminalId) return res.status(400).json({ status: 'error', message: 'terminalId is required' });
  briefArmed.set(String(terminalId), { userId: req.user.id, at: Date.now() });
  res.json({ status: 'ok' });
});

// Chat view composer: type a prompt straight into the Claude session
app.post('/api/claude/send', authenticateToken, (req, res) => {
  try {
    const { terminalId } = req.body || {};
    let { text } = req.body || {};
    // A message with an id may be a retry: typed once is enough.
    const queuedSend = require('./queued-send');
    const { clientId, queued, check } = req.body || {};
    if (queuedSend.wasDelivered(req.user.id, clientId)) return res.json({ status: 'ok', delivered: true });
    if (check === true) return res.json({ status: 'ok', delivered: false });
    if (queued === true) {
      const why = queuedSend.refusal(String(terminalId));
      if (why) return res.status(409).json({ status: 'error', message: why });
    }
    const armed = terminalId && briefArmed.get(String(terminalId));
    if (armed) briefArmed.delete(String(terminalId));
    const brief = (req.body && req.body.brief === true)
      || !!(armed && armed.userId === req.user.id && Date.now() - armed.at < BRIEF_TTL_MS);
    if (brief && typeof text === 'string' && text.trim()) text = `${text.trim()} ${BRIEF_SUFFIX}`;
    const r = require('./terminal-input').injectText({ terminalId, text, userId: req.user.id });
    if (r.status === 200) queuedSend.markDelivered(req.user.id, clientId);
    res.status(r.status).json(r.body);
  } catch (e) {
    logger.error('claude/send error: ' + e.message);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// Tickets panel: osTicket's newest open tickets, and "Revisa el ticket #N"
// typed into a Claude conversation. Admin only (the list carries customers'
// names) and only once an osTicket MCP is set in Ajustes.
const osticket = require('./osticket');
const isAdminReq = (req) => { const u = database.findUserById(req.user.id); return !!(u && u.is_admin); };

app.get('/api/tickets/status', authenticateToken, (req, res) => {
  res.json({ status: 'ok', enabled: isAdminReq(req) && !!osticket.config() });
});

app.get('/api/tickets', authenticateToken, async (req, res) => {
  if (!isAdminReq(req)) return res.status(403).json({ status: 'error', message: 'Admin only' });
  try {
    const data = await osticket.openTickets({ fresh: req.query.fresh === '1' });
    if (!data.configured) return res.status(404).json({ status: 'error', message: 'osTicket no está configurado' });
    res.json({ status: 'ok', ...data });
  } catch (e) {
    logger.error('tickets: ' + e.message);
    res.status(502).json({ status: 'error', message: 'No se pudo leer osTicket: ' + e.message });
  }
});

// One ticket to read: header and messages as plain text, newest first.
app.get('/api/tickets/:id', authenticateToken, async (req, res) => {
  if (!isAdminReq(req)) return res.status(403).json({ status: 'error', message: 'Admin only' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ status: 'error', message: 'Ticket inválido' });
  try {
    const t = await osticket.ticketDetail(id);
    if (!t) return res.status(404).json({ status: 'error', message: 'osTicket no está configurado' });
    // Read here is read in the frontend too (its shared "seen" mark).
    osticket.markSeen(id).catch(() => {});
    res.json({ status: 'ok', ticket: t });
  } catch (e) {
    logger.error('tickets/:id: ' + e.message);
    res.status(502).json({ status: 'error', message: 'No se pudo leer el ticket: ' + e.message });
  }
});

// Close a ticket from the panel or modo voz (the client asks twice first).
app.post('/api/tickets/:id/close', authenticateToken, async (req, res) => {
  if (!isAdminReq(req)) return res.status(403).json({ status: 'error', message: 'Admin only' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ status: 'error', message: 'Ticket inválido' });
  try {
    const r = await osticket.closeTicket(id);
    if (r == null) return res.status(404).json({ status: 'error', message: 'osTicket no está configurado' });
    logger.info(`ticket ${id} cerrado desde MuxTerm por el usuario ${req.user.id}: ${String(r).slice(0, 120)}`);
    res.json({ status: 'ok', message: String(r).slice(0, 300) });
  } catch (e) {
    logger.error('tickets/close: ' + e.message);
    res.status(502).json({ status: 'error', message: 'No se pudo cerrar el ticket: ' + e.message });
  }
});

app.post('/api/tickets/send', authenticateToken, (req, res) => {
  try {
    if (!isAdminReq(req)) return res.status(403).json({ status: 'error', message: 'Admin only' });
    const { terminalId } = req.body || {};
    // Only the number goes in: subject and sender are written by outsiders.
    const number = String((req.body && req.body.number) || '').replace(/^#/, '').trim();
    if (!terminalId || !/^\d{1,12}$/.test(number)) return res.status(400).json({ status: 'error', message: 'terminalId y un número de ticket son obligatorios' });
    const pane = claudeSessions.listClaudePanes().find(p => p.terminalId === terminalId);
    if (!pane) return res.status(409).json({ status: 'error', message: 'Claude no está corriendo en esa conversación' });
    // Typing into an open question or permission prompt would answer it.
    if (claudeSessions.readPermission(pane.tmuxSession) || claudeSessions.readPicker(pane.tmuxSession)) {
      return res.status(409).json({ status: 'error', message: 'Esa conversación espera tu respuesta a una pregunta de Claude. Contéstala primero.' });
    }
    const r = require('./terminal-input').injectText({ terminalId, text: `Revisa el ticket #${number}`, userId: req.user.id });
    res.status(r.status).json(r.body);
  } catch (e) {
    logger.error('tickets/send error: ' + e.message);
    res.status(500).json({ status: 'error', message: 'Internal error' });
  }
});

// Guacd health check — test if guacd is accepting connections
// Liveness for the updater and for anyone watching: version, uptime, and
// whether guacd answers. Unauthenticated on purpose: it reveals nothing
// that the login page does not.
app.get('/api/health', (req, res) => {
  const net = require('net');
  const sock = new net.Socket();
  let done = false;
  const reply = (guacd) => { if (done) return; done = true; sock.destroy(); res.json({ status: 'ok', version: require('../package.json').version, uptime: Math.round(process.uptime()), guacd }); };
  sock.setTimeout(1500);
  sock.connect(4822, '127.0.0.1', () => reply(true));
  sock.on('error', () => reply(false));
  sock.on('timeout', () => reply(false));
});

app.get('/api/guacd-health', (req, res) => {
  const net = require('net');
  const client = new net.Socket();
  client.setTimeout(3000);
  client.connect(4822, '127.0.0.1', () => {
    client.destroy();
    res.json({ status: 'ok' });
  });
  client.on('error', () => {
    client.destroy();
    res.json({ status: 'unavailable' });
  });
  client.on('timeout', () => {
    client.destroy();
    res.json({ status: 'unavailable' });
  });
});

// Update check endpoint
app.get('/api/update-check', async (req, res) => {
  // Force check if manual=true query param
  const forceCheck = req.query.manual === 'true';
  const updateInfo = await updateChecker.checkForUpdates(forceCheck);
  const isDocker = fs.existsSync('/.dockerenv') || fs.existsSync('/app/start.sh');
  res.json({ update: updateInfo, isDocker });
});

// System settings endpoints
app.get('/api/system-settings', authenticateToken, (req, res) => {
  // Never expose the raw OpenAI key — only whether one is configured.
  const settings = { ...systemSettings.read() };
  settings.openaiApiKeySet = !!(settings.openaiApiKey || process.env.OPENAI_API_KEY);
  delete settings.openaiApiKey;
  settings.osticketMcpKeySet = !!settings.osticketMcpKey;
  delete settings.osticketMcpKey;
  res.json({ status: 'ok', settings });
});
app.post('/api/system-settings', authenticateToken, (req, res) => {
  try {
    // Admin-only: only admins can change system settings
    const user = database.findUserById(req.user.id);
    if (!user || !user.is_admin) return res.status(403).json({ status: 'error', message: 'Admin only' });
    const allowed = ['autoUpdateEnabled', 'openaiApiKey', 'replySuggestions', 'osticketMcpUrl', 'osticketMcpKey'];
    const changes = {};
    for (const k of allowed) if (k in req.body) changes[k] = req.body[k];
    const merged = { ...systemSettings.write(changes) };
    // Never echo the raw OpenAI key back to the client.
    merged.openaiApiKeySet = !!(merged.openaiApiKey || process.env.OPENAI_API_KEY);
    delete merged.openaiApiKey;
    merged.osticketMcpKeySet = !!merged.osticketMcpKey;
    delete merged.osticketMcpKey;
    if ('osticketMcpUrl' in changes || 'osticketMcpKey' in changes) require('./osticket').forget();
    res.json({ status: 'ok', settings: merged });
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

// Debug endpoint for update system
app.get('/api/update-debug', authenticateToken, async (req, res) => {
  const debugInfo = {
    currentVersion: require('../package.json').version,
    nodeVersion: process.version,
    platform: process.platform,
    cwd: process.cwd(),
    serverDir: __dirname,
    muxTermDir: path.join(__dirname, '..'),
    muxTermCommand: '/usr/local/bin/muxterm',
    muxTermExists: fs.existsSync('/usr/local/bin/muxterm'),
    updateScriptExists: fs.existsSync(path.join(__dirname, '..', 'update.sh')),
    env: {
      NODE_ENV: process.env.NODE_ENV,
      PATH: process.env.PATH
    }
  };
  
  logger.info('Debug info requested:', debugInfo);
  res.json(debugInfo);
});

// Get update logs endpoint
app.get('/api/update-logs', authenticateToken, async (req, res) => {
  try {
    const logsDir = paths.logsDir;
    const mainLogFile = path.join(logsDir, 'muxterm.log');
    const updateLogsDir = path.join(logsDir, 'updates');
    
    let logs = {
      recent: [],
      updateLogs: [],
      lastUpdateAttempt: null
    };
    
    // Read last 100 lines of main log
    if (fs.existsSync(mainLogFile)) {
      const { exec } = require('child_process');
      exec(`tail -100 ${mainLogFile} | grep -E "\\[Update|update|Update initiated|Update Process"`, (error, stdout) => {
        if (!error && stdout) {
          logs.recent = stdout.split('\n').filter(line => line.trim());
        }
        
        // Read update logs directory
        if (fs.existsSync(updateLogsDir)) {
          const files = fs.readdirSync(updateLogsDir)
            .filter(f => f.endsWith('.log'))
            .sort((a, b) => {
              const statA = fs.statSync(path.join(updateLogsDir, a));
              const statB = fs.statSync(path.join(updateLogsDir, b));
              return statB.mtime - statA.mtime;
            })
            .slice(0, 5); // Last 5 update attempts
          
          logs.updateLogs = files.map(file => {
            const filePath = path.join(updateLogsDir, file);
            const stats = fs.statSync(filePath);
            const content = fs.readFileSync(filePath, 'utf8');
            return {
              filename: file,
              timestamp: stats.mtime,
              size: stats.size,
              content: content.slice(-5000) // Last 5000 chars
            };
          });
          
          if (logs.updateLogs.length > 0) {
            logs.lastUpdateAttempt = logs.updateLogs[0].timestamp;
          }
        }
        
        res.json(logs);
      });
    } else {
      res.json(logs);
    }
  } catch (error) {
    logger.error('Failed to get update logs:', error);
    res.status(500).json({ error: 'Failed to retrieve logs' });
  }
});

// GitHub stars endpoint (cached to avoid rate limits)
let starsCache = { count: null, lastFetch: 0 };
app.get('/api/github-stars', async (req, res) => {
  const now = Date.now();
  const cacheTime = 5 * 60 * 1000; // 5 minutes
  
  // Return cached value if still fresh
  if (starsCache.count !== null && (now - starsCache.lastFetch) < cacheTime) {
    return res.json({ stars: starsCache.count });
  }
  
  try {
    const https = require('https');
    const options = {
      hostname: 'api.github.com',
      path: '/repos/tecnologicachile/muxterm',
      headers: {
        'User-Agent': 'MuxTerm-Server',
        'Accept': 'application/vnd.github.v3+json'
      }
    };
    
    https.get(options, (apiRes) => {
      let data = '';
      apiRes.on('data', chunk => data += chunk);
      apiRes.on('end', () => {
        try {
          const repo = JSON.parse(data);
          starsCache.count = repo.stargazers_count || 0;
          starsCache.lastFetch = now;
          res.json({ stars: starsCache.count });
        } catch (e) {
          res.json({ stars: starsCache.count || 0 });
        }
      });
    }).on('error', () => {
      res.json({ stars: starsCache.count || 0 });
    });
  } catch (error) {
    res.json({ stars: starsCache.count || 0 });
  }
});

// Update execution endpoint (requires authentication)
app.post('/api/update-execute', authenticateToken, async (req, res) => {
  try {
    // Check if there's actually an update available
    const updateInfo = await updateChecker.checkForUpdates(true);
    if (!updateInfo) {
      return res.status(400).json({ error: 'No update available' });
    }
    
    // Check if update mechanism exists
    const muxTermCommand = '/usr/local/bin/muxterm';
    const muxTermDir = path.join(__dirname, '..');
    const updateScript = path.join(muxTermDir, 'scripts', 'update-independent.sh');
    if (!fs.existsSync(muxTermCommand) && !fs.existsSync(updateScript)) {
      logger.error('No update mechanism found (muxterm command or update-independent.sh)');
      return res.status(500).json({ error: 'No update mechanism available' });
    }
    
    logger.info(`Update initiated by user ${req.user.username} from ${updateInfo.current} to ${updateInfo.latest}`);

    // Notify all clients so the non-blocking progress toast shows up
    io.emit('auto-update-starting', { current: updateInfo.current, latest: updateInfo.latest });

    // Execute update in background using muxterm update command
    const { spawn } = require('child_process');
    
    // Determine update command
    let updateCommand;
    
    if (fs.existsSync(updateScript)) {
      updateCommand = `${updateScript} "${muxTermDir}"`;
      logger.info(`Using update-independent.sh script`);
    } else {
      updateCommand = `cd "${muxTermDir}" && timeout 300 ${muxTermCommand} update --yes`;
      logger.info(`Using muxterm command directly`);
    }
    
    logger.info(`Update command: ${updateCommand}`);
    logger.info(`Working directory: ${muxTermDir}`);
    
    // Create a wrapper script that survives service stop
    const wrapperScript = `#!/bin/bash
# Update wrapper script that survives service stop
(
  # Detach from parent process completely
  setsid ${updateCommand} &
  echo "Update process started with PID: $!"
) &`;
    
    // Execute the wrapper script
    const updateProcess = spawn('/bin/bash', ['-c', wrapperScript], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, FORCE_COLOR: '0' } // Disable color output for logs
    });
    
    // Log that update was started
    logger.info('[Update] Update process started in background');
    
    updateProcess.on('error', (error) => {
      logger.error('[Update Process Error]', error);
    });
    
    // Don't wait for process to complete
    updateProcess.unref();
    
    // Send immediate response
    res.json({ 
      success: true, 
      message: 'Update started. The service will restart automatically.',
      version: updateInfo.latest
    });
    
    // The update script will handle the service restart
    
  } catch (error) {
    logger.error('Failed to execute update:', error);
    res.status(500).json({ error: 'Failed to execute update' });
  }
});

// ttyd proxy - authenticate and forward to ttyd UNIX sockets
const ttydProxy = httpProxy.createProxyServer({});

ttydProxy.on('error', (err, req, res) => {
  logger.debug('ttyd proxy error:', err.message);
  if (res.writeHead) {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('Terminal not ready');
  }
});

// Auth middleware for ttyd routes
const authenticateTtydRequest = (req, res, next) => {
  // Token from query params (iframe passes it via URL)
  const token = req.query.arg || req.query.token;
  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.ttydUser = { id: decoded.id, username: decoded.username };
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Invalid token' });
  }
};

// HTTP proxy for ttyd
app.use('/ttyd/:terminalId', authenticateTtydRequest, (req, res) => {
  const terminal = ttydManager.getTerminal(req.params.terminalId);
  if (!terminal || !terminal.socketPath) {
    return res.status(404).json({ error: 'Terminal not found' });
  }
  if (!fs.existsSync(terminal.socketPath)) {
    return res.status(503).json({ error: 'Terminal starting...' });
  }
  // Rewrite URL: remove /ttyd/:terminalId prefix, keep the rest
  req.url = req.url.replace(`/${req.params.terminalId}`, '') || '/';
  ttydProxy.web(req, res, {
    target: { socketPath: terminal.socketPath },
    ws: false
  });
});

// WebSocket upgrade for ttyd
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const match = url.pathname.match(/^\/ttyd\/([^/]+)\/ws/);
  if (!match) return; // Not a ttyd WebSocket, let socket.io handle it

  const terminalId = match[1];
  const terminal = ttydManager.getTerminal(terminalId);
  if (!terminal || !terminal.socketPath || !fs.existsSync(terminal.socketPath)) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  // Rewrite path to ttyd's expected path
  req.url = '/ws' + (url.search || '');

  ttydProxy.ws(req, socket, head, {
    target: { socketPath: terminal.socketPath }
  });
});

if (process.env.NODE_ENV === 'production') {
  // First try public directory, then fall back to client/dist
  const publicPath = path.join(__dirname, '../public');
  const distPath = path.join(__dirname, '../client/dist');
  
  // Prefer client/dist (fresh build) over public/ (legacy/copy)
  if (fs.existsSync(distPath) && fs.existsSync(path.join(distPath, 'index.html'))) {
    app.use(require('./static-ui')(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else if (fs.existsSync(publicPath) && fs.existsSync(path.join(publicPath, 'index.html'))) {
    app.use(express.static(publicPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(publicPath, 'index.html'));
    });
  }
}

const authenticateSocket = async (socket, next) => {
  try {
    const token = socket.handshake.auth.token;
    const user = jwt.verify(token, process.env.JWT_SECRET);
    if (user) {
      socket.userId = user.id;
      socket.username = user.username;
      next();
    } else {
      next(new Error('Authentication failed'));
    }
  } catch (error) {
    next(new Error('Authentication failed'));
  }
};

io.use(authenticateSocket);

// Notify user when SSH auth fails
ttydManager.onAuthFailed = (terminalId, userId) => {
  const sockets = io.sockets.sockets;
  for (const [, s] of sockets) {
    if (s.userId === userId) {
      s.emit('terminal-auth-failed', { terminalId });
    }
  }
};

// The per-pane activity light used to come from hashing every pane's screen
// every 800 ms. It lit up for a ticking clock and cost a capture-pane per
// terminal per second. What a pane is doing now comes from claude-status:
// tmux's foreground command, the transcript, and the subagent files.

require('./push').init({ database });
const updater = require('./updater');
updater.init({ io, settings: systemSettings });
require('./claude-activity').init({ io, ttydManager, database, sessions: claudeSessions });
require('./claude-status').init({ io, ttydManager, database });
setInterval(() => require('./claude-activity').prune(), 60 * 60 * 1000);

io.on('connection', (socket) => {
  // Where from and, below, why it ended: "ping timeout" is a page the phone
  // froze, "transport close" a link that dropped.
  const from = `${socket.handshake.auth.app ? 'app' : /Android|iPhone/.test(socket.handshake.headers['user-agent'] || '') ? 'navegador móvil' : 'navegador'} ${socket.id.slice(0, 6)}`;
  const connectedAt = Date.now();
  console.log(`[LINK] ${socket.username} connected (${from})`);

  // Send server version so client can detect updates after restart
  socket.emit('server-info', { version: require('../package.json').version });

  // Keep vault session alive on any socket activity
  socket.onAny(() => {
    if (vaultwardenApi.keepAlive) vaultwardenApi.keepAlive(socket.userId);
  });

  // Send workspace layout on connect
  const workspace = database.getWorkspaceLayout(socket.userId);
  socket.emit('workspace', workspace || { panels: [], activePanel: null, minimizedPanels: [] });

  // Workspace events
  socket.on('get-workspace', () => {
    const ws = database.getWorkspaceLayout(socket.userId);
    socket.emit('workspace', ws || { panels: [], activePanel: null, minimizedPanels: [] });
  });

  socket.on('update-workspace', (data) => {
    try {
      database.saveWorkspaceLayout(socket.userId, data);
    } catch (error) {
      logger.error('Failed to update workspace:', error);
    }
  });

  // Terminal management via ttyd
  socket.on('create-terminal', async (data) => {
    try {
      // Check if this terminal has an SSH config (per-panel SSH)
      let sshConfig = null;
      const sshConnectionId = data.sshConnectionId || null;
      if (sshConnectionId) {
        const conn = database.getSshConnection(sshConnectionId);
        if (conn && conn.user_id === socket.userId) {
          sshConfig = {
            host: conn.host,
            port: conn.port,
            username: conn.username,
            authType: conn.auth_type,
            password: getCachedPassword(socket.userId, 'ssh', conn.host, conn.port, conn.username) || conn.password || null,
            privateKey: conn.private_key,
            initialPath: conn.initial_path || null
          };
        }
      }

      // Support both workspace mode (no sessionId) and legacy mode (with sessionId)
      const sessionId = data.sessionId || `ws_${socket.userId}`;

      const terminal = await ttydManager.createTerminal(
        socket.userId,
        sessionId,
        data.rows || 24,
        data.cols || 80,
        null,
        sshConfig
      );
      const terminalEvent = data.requestId ? `terminal-created-${data.requestId}` : 'terminal-created';
      socket.emit(terminalEvent, {
        terminalId: terminal.id,
        sessionId: sessionId
      });
    } catch (error) {
      logger.error('Failed to create terminal:', error);
      socket.emit('terminal-error', { message: 'Failed to create terminal', error: error.message });
    }
  });

  // SSH Connection management
  socket.on('get-ssh-connections', () => {
    const connections = database.getSshConnections(socket.userId);
    socket.emit('ssh-connections', connections);
  });

  socket.on('create-ssh-connection', (data) => {
    try {
      // Check if an identical connection already exists (deduplicate)
      const existing = database.findSshConnectionByHostUser(socket.userId, data.host, data.port || 22, data.username);
      let conn;
      if (existing) {
        conn = existing;
        // Update initial_path on the dedup-matched row when the incoming data
        // brings one (typically arriving via a Bitwarden item that already has
        // Initial_Path set). Fixes cases where the row was created before the
        // initial-path feature existed and still has NULL in the column.
        if (data.initialPath && data.initialPath !== existing.initial_path) {
          database.db.prepare('UPDATE ssh_connections SET initial_path = ? WHERE id = ? AND user_id = ?')
            .run(data.initialPath, existing.id, socket.userId);
          conn.initial_path = data.initialPath;
        }
      } else {
        conn = database.createSshConnection(
          socket.userId, data.name, data.host, data.port,
          data.username, data.authType, data.password, data.privateKey,
          data.initialPath
        );
      }
      // Cache password encrypted in DB
      cachePassword(socket.userId, 'ssh', data.host, data.port || 22, data.username, data.password, data.fromVault ? 'vault' : 'local', data.vaultItemId);
      socket.emit('ssh-connection-created', conn);
      socket.emit('ssh-connections', database.getSshConnections(socket.userId));
    } catch (error) {
      socket.emit('ssh-error', { message: 'Failed to create SSH connection', error: error.message });
    }
  });

  socket.on('delete-ssh-connection', (data) => {
    const deleted = database.deleteSshConnection(data.id, socket.userId);
    if (deleted) {
      socket.emit('ssh-connections', database.getSshConnections(socket.userId));
    }
  });

  socket.on('update-ssh-connection', (data) => {
    try {
      database.db.prepare('UPDATE ssh_connections SET name=?, host=?, port=?, username=?, initial_path=? WHERE id=? AND user_id=?')
        .run(data.name, data.host, data.port || 22, data.username, data.initialPath || null, data.id, socket.userId);
      if (data.password) cachePassword(socket.userId, 'ssh', data.host, data.port || 22, data.username, data.password, 'local', null);
      socket.emit('ssh-connections', database.getSshConnections(socket.userId));
    } catch (e) {}
  });

  socket.on('update-rdp-connection', (data) => {
    try {
      database.db.prepare('UPDATE rdp_connections SET name=?, host=?, port=?, username=? WHERE id=? AND user_id=?')
        .run(data.name, data.host, data.port || 3389, data.username, data.id, socket.userId);
      if (data.password) cachePassword(socket.userId, 'rdp', data.host, data.port || 3389, data.username, data.password, 'local', null);
      socket.emit('rdp-connections', database.getRdpConnections(socket.userId));
    } catch (e) {}
  });

  socket.on('update-vnc-connection', (data) => {
    try {
      database.db.prepare('UPDATE vnc_connections SET name=?, host=?, port=? WHERE id=? AND user_id=?')
        .run(data.name, data.host, data.port || 5900, data.id, socket.userId);
      if (data.password) cachePassword(socket.userId, 'vnc', data.host, data.port || 5900, '', data.password, 'local', null);
      socket.emit('vnc-connections', database.getVncConnections(socket.userId));
    } catch (e) {}
  });

  // RDP Connection management
  socket.on('get-rdp-connections', () => {
    socket.emit('rdp-connections', database.getRdpConnections(socket.userId));
  });

  socket.on('create-rdp-connection', (data) => {
    try {
      const conn = database.createRdpConnection(
        socket.userId, data.name, data.host, data.port,
        data.username, data.password, data.domain
      );
      // Cache password encrypted in DB
      cachePassword(socket.userId, 'rdp', data.host, data.port || 3389, data.username, data.password, data.fromVault ? 'vault' : 'local', data.vaultItemId);
      socket.emit('rdp-connection-created', conn);
      socket.emit('rdp-connections', database.getRdpConnections(socket.userId));
    } catch (error) {
      socket.emit('rdp-error', { message: 'Failed to create RDP connection', error: error.message });
    }
  });

  socket.on('delete-rdp-connection', (data) => {
    const deleted = database.deleteRdpConnection(data.id, socket.userId);
    if (deleted) {
      socket.emit('rdp-connections', database.getRdpConnections(socket.userId));
    }
  });

  socket.on('create-rdp-token', (data) => {
    try {
      let rdpConfig;
      if (data.rdpConnectionId) {
        const conn = database.getRdpConnection(data.rdpConnectionId);
        if (!conn || conn.user_id !== socket.userId) {
          socket.emit('rdp-error', { message: 'RDP connection not found' });
          return;
        }
        rdpConfig = conn;
        // Retrieve cached password if not stored in DB
        if (!rdpConfig.password) {
          rdpConfig.password = getCachedPassword(socket.userId, 'rdp', conn.host, conn.port, conn.username);
        }
      } else {
        rdpConfig = { host: data.host, port: data.port, username: data.username, password: data.password, domain: data.domain };
        // Cache the password for future use
        cachePassword(socket.userId, 'rdp', data.host, data.port || 3389, data.username, data.password, data.fromVault ? 'vault' : 'local', data.vaultItemId);
      }

      // Parse DOMAIN\user format if domain not set
      if (!rdpConfig.domain && rdpConfig.username && rdpConfig.username.includes('\\')) {
        const parts = rdpConfig.username.split('\\');
        rdpConfig.domain = parts[0];
        rdpConfig.username = parts.slice(1).join('\\');
      }
      rdpConfig._userId = socket.userId;
      rdpConfig._keyboardLayout = data.keyboardLayout || null;
      const token = guacamoleManager.createToken(rdpConfig);
      const rid = data.requestId || '';
      socket.emit(`rdp-token-created-${rid}`, {
        token,
        wsPort: guacamoleManager.guacPort || 4823
      });
    } catch (error) {
      logger.error('Failed to create RDP token:', error);
      const rid = data.requestId || '';
      socket.emit(`rdp-error-${rid}`, { message: 'Failed to create RDP token', error: error.message });
    }
  });

  // VNC Connection management
  socket.on('get-vnc-connections', () => {
    socket.emit('vnc-connections', database.getVncConnections(socket.userId));
  });

  socket.on('create-vnc-connection', (data) => {
    try {
      const conn = database.createVncConnection(
        socket.userId, data.name, data.host, data.port, data.password
      );
      // Cache password encrypted in DB
      cachePassword(socket.userId, 'vnc', data.host, data.port || 5900, '', data.password, data.fromVault ? 'vault' : 'local', data.vaultItemId);
      socket.emit('vnc-connection-created', conn);
      socket.emit('vnc-connections', database.getVncConnections(socket.userId));
    } catch (error) {
      socket.emit('vnc-error', { message: 'Failed to create VNC connection', error: error.message });
    }
  });

  socket.on('delete-vnc-connection', (data) => {
    const deleted = database.deleteVncConnection(data.id, socket.userId);
    if (deleted) {
      socket.emit('vnc-connections', database.getVncConnections(socket.userId));
    }
  });

  socket.on('create-vnc-token', (data) => {
    try {
      let vncConfig;
      if (data.vncConnectionId) {
        const conn = database.getVncConnection(data.vncConnectionId);
        if (!conn || conn.user_id !== socket.userId) {
          socket.emit('vnc-error', { message: 'VNC connection not found' });
          return;
        }
        vncConfig = conn;
        // Retrieve cached password if not stored in DB
        if (!vncConfig.password) {
          vncConfig.password = getCachedPassword(socket.userId, 'vnc', conn.host, conn.port, '');
        }
      } else {
        vncConfig = { host: data.host, port: data.port, password: data.password };
        // Cache the password for future use
        cachePassword(socket.userId, 'vnc', data.host, data.port || 5900, '', data.password, data.fromVault ? 'vault' : 'local', data.vaultItemId);
      }

      vncConfig._type = 'vnc';
      vncConfig._userId = socket.userId;
      const token = guacamoleManager.createToken(vncConfig);
      const rid = data.requestId || '';
      socket.emit(`vnc-token-created-${rid}`, { token });
    } catch (error) {
      logger.error('Failed to create VNC token:', error);
      const rid = data.requestId || '';
      socket.emit(`vnc-error-${rid}`, { message: 'Failed to create VNC token', error: error.message });
    }
  });

  // The pane the person is looking at decides the size of the tmux window.
  // Every ttyd client keeps sending its own size and, on `window-size
  // latest`, tmux followed whichever spoke last: a second notebook left
  // open on the same workspace re-sent its size on any reconnect and the
  // terminal you had just switched to came out the wrong size. A visible
  // pane asks here instead; resize-window switches that window to
  // `window-size manual`, so the other clients' sizes are ignored until
  // another visible pane asks.
  socket.on('adopt-terminal-size', (data) => {
    try {
      const t = data && ttydManager.getTerminal(data.terminalId);
      if (!t || t.userId !== socket.userId || !t.tmuxSessionName) return;
      const cols = Math.round(Number(data.cols)), rows = Math.round(Number(data.rows));
      if (!(cols >= 10 && cols <= 500 && rows >= 3 && rows <= 300)) return;
      const want = `${cols}x${rows}`;
      if (t._adoptedSize === want) return;
      t._adoptedSize = want;
      const ip = (socket.handshake && (socket.handshake.headers['x-forwarded-for'] || socket.handshake.address)) || '?';
      console.log(`[SIZE] ${String(data.terminalId).slice(0, 8)} <- ${want} from ${ip} ua=${String(socket.handshake && socket.handshake.headers['user-agent'] || '').slice(0, 60)}`);
      require('child_process').execFile('tmux', ['-L', 'muxterm', 'resize-window', '-t', t.tmuxSessionName, '-x', String(cols), '-y', String(rows)],
        { timeout: 2000 }, (err) => { if (err) { t._adoptedSize = null; } });
    } catch (e) {}
  });

  socket.on('restore-terminal', async (data) => {
    try {
      console.log(`[RESTORE] ${String(data && data.terminalId).slice(0, 8)} from ${(socket.handshake && (socket.handshake.headers['x-forwarded-for'] || socket.handshake.address)) || '?'} ua=${String(socket.handshake && socket.handshake.headers['user-agent'] || '').slice(0, 60)}`);
      const sessionId = data.sessionId || `ws_${socket.userId}`;

      // Get SSH config if this was an SSH terminal
      let sshConfig = null;
      if (data.sshConnectionId) {
        const conn = database.getSshConnection(data.sshConnectionId);
        if (conn && conn.user_id === socket.userId) {
          sshConfig = {
            host: conn.host, port: conn.port, username: conn.username,
            authType: conn.auth_type, password: getCachedPassword(socket.userId, 'ssh', conn.host, conn.port, conn.username) || conn.password || null, privateKey: conn.private_key,
            initialPath: conn.initial_path || null
          };
        }
      }

      // Get lastCwd and startupCommand from workspace layout if available
      let initialCwd = null;
      let startupCommand = null;
      try {
        const layout = database.getWorkspaceLayout(socket.userId);
        if (layout) {
          const allPanels = [...(layout.panels || []), ...(layout.minimizedPanels || [])];
          const panel = allPanels.find(p => p.terminalId === data.terminalId);
          if (panel) {
            if (panel.lastCwd) initialCwd = panel.lastCwd;
            if (panel.startupCommand) startupCommand = panel.startupCommand;
          }
        }
      } catch (e) {}

      // Whether ttyd was alive before: the page reloads its iframe only when
      // it was actually respawned, not on every return to the tab.
      const before = ttydManager.getTerminal(data.terminalId);
      const wasAlive = !!(before && !before._exited);
      const terminal = await ttydManager.restoreTerminal(
        data.terminalId,
        socket.userId,
        sessionId,
        data.rows || 24,
        data.cols || 80,
        sshConfig,
        initialCwd,
        startupCommand
      );
      if (terminal && terminal.userId === socket.userId) {
        socket.emit('terminal-restored', {
          terminalId: terminal.id,
          sessionId: sessionId,
          respawned: !wasAlive
        });
      } else {
        socket.emit('terminal-error', { message: 'Terminal not found', terminalId: data.terminalId });
      }
    } catch (error) {
      logger.error('Error restoring terminal:', error);
      socket.emit('terminal-error', { message: 'Failed to restore terminal', error: error.message });
    }
  });

  // Check if terminal had auth failure
  socket.on('check-terminal-auth', (data) => {
    const terminal = ttydManager.getTerminal(data.terminalId);
    if (terminal && terminal._authFailed) {
      socket.emit('terminal-auth-failed', { terminalId: data.terminalId });
    }
  });

  // Retry SSH with new password
  socket.on('retry-ssh-connection', async (data) => {
    try {
      const { terminalId, sshConnectionId, password } = data;
      // Close old terminal
      const oldTerminal = ttydManager.getTerminal(terminalId);
      if (oldTerminal) ttydManager.closeTerminal(terminalId);

      // Get SSH config
      const conn = database.getSshConnection(sshConnectionId);
      if (!conn || conn.user_id !== socket.userId) {
        socket.emit('terminal-error', { message: 'Connection not found' });
        return;
      }

      // Cache new password
      cachePassword(socket.userId, 'ssh', conn.host, conn.port, conn.username, password, 'local', null);

      const sshConfig = {
        host: conn.host, port: conn.port, username: conn.username,
        authType: 'password', password: password, privateKey: conn.private_key,
        initialPath: conn.initial_path || null
      };

      const sessionId = `ws_${socket.userId}`;
      const terminal = await ttydManager.createTerminal(socket.userId, sessionId, 24, 80, null, sshConfig);
      const rid = data.requestId || '';
      socket.emit(rid ? `terminal-created-${rid}` : 'terminal-created', {
        terminalId: terminal.id, sessionId
      });
    } catch (error) {
      socket.emit('terminal-error', { message: 'Failed to retry SSH', error: error.message });
    }
  });

  // Scroll terminal history via tmux copy-mode.
  //
  // When the user scrolls down and reaches the bottom of the scrollback
  // (tmux's #{scroll_position} == 0 or empty), auto-cancel copy-mode so
  // new shell output is visible again. Matches the standard convention
  // "scroll to the bottom returns you to live".
  socket.on('terminal-scroll', (data) => {
    try {
      const terminal = ttydManager.getTerminal(data.terminalId);
      if (terminal && terminal.userId === socket.userId && terminal.tmuxSessionName) {
        const { exec, execSync: _es } = require('child_process');
        const sess = terminal.tmuxSessionName;
        const step = data.step === 'line' ? 'line' : 'page';

        // Check if pane is in alternate screen (opencode, vim, htop...).
        // tmux can't enter copy-mode there — emit SGR mouse wheel escapes.
        let inAlternate = false;
        try {
          inAlternate = _es(
            `tmux -L muxterm display-message -p -t ${sess} '#{alternate_on}'`,
            { encoding: 'utf8', timeout: 1000 }
          ).trim() === '1';
        } catch (_) {}

        let cmd = null;
        if (data.direction === 'exit') {
          if (inAlternate) {
            cmd = `tmux -L muxterm send-keys -t ${sess} End`;
          } else {
            cmd = `tmux -L muxterm send-keys -t ${sess} -X cancel 2>/dev/null || true`;
          }
        } else if (inAlternate) {
          const escCode = data.direction === 'up' ? '64' : '65';
          const repeat = step === 'page' ? 5 : 1;
          const seq = String.fromCharCode(27) + `[<${escCode};10;10M`;
          cmd = `for _ in $(seq 1 ${repeat}); do printf '%b' '${seq}' | tmux -L muxterm load-buffer - && tmux -L muxterm paste-buffer -d -t ${sess}; done`;
        } else if (data.direction === 'up') {
          const key = step === 'line' ? 'scroll-up' : 'page-up';
          cmd = `tmux -L muxterm copy-mode -t ${sess} 2>/dev/null; tmux -L muxterm send-keys -t ${sess} -X ${key}`;
        } else if (data.direction === 'down') {
          const key = step === 'line' ? 'scroll-down' : 'page-down';
          cmd = `tmux -L muxterm send-keys -t ${sess} -X ${key} 2>/dev/null; `
              + `pos=$(tmux -L muxterm display-message -p -t ${sess} '#{scroll_position}' 2>/dev/null); `
              + `if [ -z "$pos" ] || [ "$pos" = "0" ]; then `
              +   `tmux -L muxterm send-keys -t ${sess} -X cancel 2>/dev/null; `
              + `fi`;
        }
        if (cmd) exec(cmd, { timeout: 2000 }, () => {});
      }
    } catch (error) {
      logger.debug('Scroll error:', error.message);
    }
  });

  // Capture terminal screen content via tmux capture-pane.
  // Captures the tail of the scrollback (last 5000 lines) and the current
  // scroll position so the client can auto-scroll the popup.
  socket.on('capture-terminal', async (data) => {
    try {
      const terminal = ttydManager.getTerminal(data.terminalId);
      if (terminal && terminal.userId === socket.userId && terminal.tmuxSessionName) {
        const { execSync } = require('child_process');
        const sess = terminal.tmuxSessionName;
        const content = execSync(
          `tmux -L muxterm capture-pane -t ${sess} -p -J -S -5000`,
          { encoding: 'utf8' }
        );
        let scrollPos = 0, paneH = 0;
        try {
          scrollPos = parseInt(execSync(
            `tmux -L muxterm display-message -p -t ${sess} '#{scroll_position}'`,
            { encoding: 'utf8', timeout: 1000 }
          ).trim(), 10) || 0;
          paneH = parseInt(execSync(
            `tmux -L muxterm display-message -p -t ${sess} '#{pane_height}'`,
            { encoding: 'utf8', timeout: 1000 }
          ).trim(), 10) || 0;
        } catch (_) {}
        socket.emit('terminal-captured', {
          terminalId: data.terminalId, content,
          scrollPosition: scrollPos, paneHeight: paneH
        });
      }
    } catch (error) {
      socket.emit('terminal-captured', { terminalId: data.terminalId, content: '', error: error.message });
    }
  });

  // Send keys via tmux (for SpecialKeysToolbar on mobile)
  socket.on('send-keys', async (data) => {
    try {
      const terminal = ttydManager.getTerminal(data.terminalId);
      if (terminal && terminal.userId === socket.userId) {
        ttydManager.sendKeys(data.terminalId, data.keys);
      }
    } catch (error) {
      logger.error('Error sending keys:', error);
    }
  });

  socket.on('close-terminal', async (data) => {
    try {
      const terminal = ttydManager.getTerminal(data.terminalId);
      if (terminal && terminal.userId === socket.userId) {
        ttydManager.closeTerminal(data.terminalId);
        database.deleteTerminalByUser(data.terminalId, socket.userId);
      }
    } catch (error) {
      logger.error('Failed to close terminal:', error);
    }
  });

  // ---- Claude Code chat view: tail this terminal's session transcript ----
  const claudeListeners = new Map();   // terminalId -> listener
  socket.claudeWatching = claudeListeners;   // visible to /api/diag/sockets

  socket.on('claude-watch', (data) => {
    try {
      const terminalId = data && data.terminalId;
      if (!terminalId || claudeListeners.has(terminalId)) return;
      // After a server restart the in-memory map is empty until the terminal is
      // restored, so fall back to the DB rather than refusing the watch.
      const terminal = ttydManager.getTerminal(terminalId);
      let owned = !!(terminal && terminal.userId === socket.userId);
      if (!terminal) {
        const row = database.findTerminalById(terminalId);
        owned = !!(row && row.user_id === socket.userId);
      }
      if (!owned) {
        socket.emit('claude-events', { terminalId, events: [], error: 'Not your terminal' });
        return;
      }
      const listener = (payload) => socket.emit('claude-events', payload);
      claudeListeners.set(terminalId, listener);
      claudeSessions.watch(terminalId, listener);
    } catch (e) {
      logger.error('claude-watch error: ' + e.message);
    }
  });

  // "Cargar anteriores": the stretch of the transcript before a byte offset.
  // Only for a terminal this socket already watches, which checked ownership.
  socket.on('claude-older', async (data, ack) => {
    if (typeof ack !== 'function') return;
    try {
      const terminalId = data && data.terminalId;
      if (!terminalId || !claudeListeners.has(terminalId)) return ack({ error: 'not watching' });
      const r = await claudeSessions.older(terminalId, data.file, Number(data.before));
      ack(r || { error: 'stale' });
    } catch (e) {
      ack({ error: e.message });
    }
  });

  // Search the whole transcript, not only the stretch the view has loaded.
  // Same gate as "Cargar anteriores", and the file is the one the server
  // follows for this terminal, never a path from the client.
  socket.on('claude-search', async (data, ack) => {
    if (typeof ack !== 'function') return;
    try {
      const terminalId = data && data.terminalId;
      if (!terminalId || !claudeListeners.has(terminalId)) return ack({ error: 'not watching' });
      const file = claudeSessions.watchedFile(terminalId);
      if (!file) return ack({ error: 'no transcript' });
      ack(await claudeSearch.search(file, String((data && data.q) || '').slice(0, 200)));
    } catch (e) {
      ack({ error: e.message });
    }
  });

  // The messages and replies around a result further back than the view has.
  socket.on('claude-search-context', async (data, ack) => {
    if (typeof ack !== 'function') return;
    try {
      const terminalId = data && data.terminalId;
      if (!terminalId || !claudeListeners.has(terminalId)) return ack({ error: 'not watching' });
      const file = claudeSessions.watchedFile(terminalId);
      if (!file || file !== data.file) return ack({ error: 'stale' });
      const r = await claudeSearch.context(file, Number(data.gen), Number(data.pos), data.before == null ? 12 : Number(data.before) || 0, data.after == null ? 12 : Number(data.after) || 0);
      ack(r || { error: 'stale' });
    } catch (e) {
      ack({ error: e.message });
    }
  });

  socket.on('claude-unwatch', (data) => {
    const terminalId = data && data.terminalId;
    const listener = terminalId && claudeListeners.get(terminalId);
    if (listener) {
      claudeSessions.unwatch(terminalId, listener);
      claudeListeners.delete(terminalId);
    }
  });

  socket.on('disconnect', (reason) => {
    for (const [terminalId, listener] of claudeListeners) claudeSessions.unwatch(terminalId, listener);
    claudeListeners.clear();
    console.log(`[LINK] ${socket.username} disconnected (${from}): ${reason}, after ${Math.round((Date.now() - connectedAt) / 1000)} s`);
  });
});

// Save terminal CWDs on ANY exit (SIGTERM, SIGINT, guacamole-lite exit, etc.)
let cwdsSaved = false;
const saveCwdsOnce = () => {
  if (cwdsSaved) return;
  cwdsSaved = true;
  try {
    const saved = ttydManager.saveAllCwds();
    console.log(`[SHUTDOWN] Saved CWDs for ${saved} terminals`);
  } catch (e) {
    console.error('[SHUTDOWN] Error saving CWDs:', e.message);
  }
};
process.on('exit', saveCwdsOnce);
// Saving is all this handler did, and nothing else stops the timers and
// servers, so the process lived on until systemd gave up and sent SIGKILL
// (90 s per restart, every time). Save, then leave: tmux and ttyd are our
// children but KillMode=process keeps them, which is what lets sessions
// survive a restart.
const shutdown = (signal) => {
  saveCwdsOnce();
  console.log(`[SHUTDOWN] ${signal}: exiting`);
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Periodic CWD save every 3 minutes (protects against power loss / crash)
// Excludes minimized panels — they don't change CWD while minimized.
// Asynchronous: a blocking save froze the server for seconds and guacd
// dropped every RDP/VNC client.
setInterval(() => {
  ttydManager.saveAllCwdsAsync(false).catch(() => {});
}, 3 * 60 * 1000);

// Auto-update checker — runs every 6 hours if enabled
const AUTO_UPDATE_INTERVAL = 6 * 60 * 60 * 1000;
const checkAutoUpdate = async () => {
  try {
    // A packaged install is updated by server/updater.js (signed packages);
    // the checkout path below would run the git-based script inside releases/.
    if (require('./paths').packaged) return;
    const settings = systemSettings.read();
    if (!settings.autoUpdateEnabled) return;
    systemSettings.write({ lastAutoUpdateCheck: Date.now() });

    const updateInfo = await updateChecker.checkForUpdates(true);
    if (!updateInfo) return;

    logger.info(`[AUTO-UPDATE] Update ${updateInfo.current} → ${updateInfo.latest} detected, triggering...`);

    const muxTermDir = path.join(__dirname, '..');
    const updateScript = path.join(muxTermDir, 'scripts', 'update-independent.sh');
    if (!fs.existsSync(updateScript)) {
      logger.warn('[AUTO-UPDATE] update-independent.sh not found — skipping auto-update');
      return;
    }

    // Notify connected clients
    io.emit('auto-update-starting', { current: updateInfo.current, latest: updateInfo.latest });
    systemSettings.write({ lastAutoUpdateTriggered: Date.now() });

    const { spawn } = require('child_process');
    const proc = spawn('bash', [updateScript, muxTermDir], { detached: true, stdio: 'ignore' });
    proc.unref();
    logger.info(`[AUTO-UPDATE] Launched update script (pid ${proc.pid})`);
  } catch (e) {
    logger.error('[AUTO-UPDATE] Error:', e.message);
  }
};
// Initial check 60 seconds after startup, then every 6h
setTimeout(checkAutoUpdate, 60 * 1000);
setInterval(checkAutoUpdate, AUTO_UPDATE_INTERVAL);

const PORT = process.env.PORT || 3002;
// Initialize Guacamole proxy for RDP (separate WebSocket port)
guacamoleManager.init();

server.listen(PORT, async () => {
  updater.confirmStart(PORT, server instanceof https.Server);
  logger.info(`Server running on port ${PORT}`);
  
  // Initialize tmux
  const hasTmux = await tmuxManager.checkTmux();
  if (!hasTmux) {
    logger.error('WARNING: tmux not installed. Sessions will not persist!');
  }

  // Apply the scrollback-duplication-fix options directly to any already-
  // running tmux server. We used to `source-file` the full config here, but
  // tmux returns exit=1 when the file contains `unbind-key -T copy-mode*`
  // commands for tables that don't exist yet, which made execSync throw and
  // silently skip applying the real options. Setting the two options we care
  // about explicitly is immune to that issue.
  if (hasTmux) {
    const exec = require('child_process').execSync;
    // Kept in sync with .tmux.webssh.conf. Every option we care about for
    // an update to take effect on ALREADY-RUNNING tmux servers goes here
    // — the conf is only read when a brand-new session is spawned, so
    // users who upgrade while having live sessions wouldn't otherwise see
    // conf-only changes until they start a new one.
    const opts = [
      'window-size latest',
      'aggressive-resize off',
      'mode-style "bg=#666666,fg=#ffffff"',
      'message-style "bg=black,fg=black"',
      'alternate-screen on',
    ];
    for (const opt of opts) {
      try {
        exec(`tmux -L muxterm set-option -g ${opt}`, { stdio: 'ignore' });
      } catch (e) {
        // tmux server probably isn't running yet — new sessions will pick
        // the option up from .tmux.webssh.conf when they're spawned.
      }
    }
    logger.info('Applied tmux -g options from conf to running server');
  }

  // Clean up orphaned ttyd processes (but NOT tmux sessions on startup — they may reconnect)
  if (hasTmux) {
    ttydManager.cleanupOrphanedProcesses();
    // Delay tmux cleanup to allow workspace reconnections after restart
    setTimeout(() => {
      ttydManager.cleanupOrphanedTmuxSessions();
      // Run periodic cleanup every 30 minutes
      setInterval(() => ttydManager.cleanupOrphanedTmuxSessions(), 30 * 60 * 1000);
    }, 10 * 60 * 1000); // 10 minutes grace period
  }
  
  // Migrate plaintext passwords to encrypted cache
  try {
    const rdpConns = database.db.prepare('SELECT id, user_id, host, port, username, password FROM rdp_connections WHERE password IS NOT NULL').all();
    for (const conn of rdpConns) {
      cachePassword(conn.user_id, 'rdp', conn.host, conn.port || 3389, conn.username, conn.password, 'local', null);
    }
    database.db.prepare('UPDATE rdp_connections SET password = NULL WHERE password IS NOT NULL').run();

    const vncConns = database.db.prepare('SELECT id, user_id, host, port, password FROM vnc_connections WHERE password IS NOT NULL').all();
    for (const conn of vncConns) {
      cachePassword(conn.user_id, 'vnc', conn.host, conn.port || 5900, '', conn.password, 'local', null);
    }
    database.db.prepare('UPDATE vnc_connections SET password = NULL WHERE password IS NOT NULL').run();

    // Also clean any remaining SSH plaintext passwords
    database.db.prepare('UPDATE ssh_connections SET password = NULL WHERE password IS NOT NULL').run();
  } catch (e) {
    // Migration errors are non-fatal
  }

  // Create default admin user if no users exist
  const users = database.getAllUsers();
  if (!users || users.length === 0) {
    const bcrypt = require('bcryptjs');
    const hashedPassword = bcrypt.hashSync('admin', 10);
    const user = database.createUser('admin', hashedPassword);
    if (user) {
      // Mark as must change password on first login. The "first user is
      // admin" rule in database.js ran before this user existed, so grant
      // it here or a fresh install has no administrator.
      try { database.db.prepare('UPDATE users SET must_change_password = 1, is_admin = 1 WHERE id = ?').run(user.id); } catch (e) {}
      logger.info('Default admin user created: username=admin, password=admin');
      logger.info('⚠️  Password change required on first login');
    }
  } else if (process.env.NODE_ENV !== 'production') {
    // In development, always ensure admin user exists
    const adminUser = database.findUserByUsername('admin');
    if (!adminUser) {
      const bcrypt = require('bcryptjs');
      const hashedPassword = bcrypt.hashSync('admin', 10);
      const user = database.createUser('admin', hashedPassword);
      if (user) {
        console.log('Admin user created for development');
      }
    }
  }

});