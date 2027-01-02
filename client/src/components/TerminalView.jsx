import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../utils/AuthContext';
import CertBanner from './CertBanner';
import {
  Box,
  Typography,
  IconButton,
  Button,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  TextField,
  CircularProgress
} from '@mui/material';
import {
  Add as AddIcon,
  Keyboard as KeyboardIcon,
  Terminal as TerminalIcon,
  OpenInNew as RestoreIcon,
  FiberManualRecord as DotIcon,
  Minimize as MinimizeIcon,
  Close as CloseIcon,
  NotificationsActive as BellOnIcon,
  NotificationsOff as BellOffIcon,
  Inbox as InboxIcon,
  ConfirmationNumber as TicketIcon
} from '@mui/icons-material';
import ActivityTray from './ActivityTray';
import TicketsPanel from './TicketsPanel';
import useNewTickets from '../utils/useNewTickets';
import UpdaterPanel from './UpdaterPanel';
import useActivity from '../utils/useActivity';
import { toneUri } from '../utils/speech';
import PanelManager from './PanelManager';
import UpdateNotification from './UpdateNotification';
import AppHeader from './AppHeader';
import { isDiagEnabled, setDiagEnabled } from '../utils/diagLogger';
import SpecialKeysToolbar from './SpecialKeysToolbar';
import { useSocket } from '../utils/SocketContext';
import { v4 as uuidv4 } from 'uuid';
import logger from '../utils/logger';
import { cachedWorkspace, saveWorkspace } from '../utils/localCache';
import { mergeWorkspace, shared, flat } from '../utils/workspaceMerge';
import { markUsed, usedAt, splitMinimized, recentPanes, allUsed, learnUsed } from '../utils/recentPanes';

function TerminalView() {
  const navigate = useNavigate();
  const { user: authUser, logout, isAdmin } = useAuth();
  const [forceChangePassword, setForceChangePassword] = useState(false);

  // Check if user must change password on first login
  useEffect(() => {
    if (authUser?.must_change_password === 1) {
      setForceChangePassword(true);
    }
  }, [authUser]);
  const { socket } = useSocket();
  // The last workspace of this device, painted until the server's arrives.
  // Until then nothing is saved and no terminal is mounted: what is buffered
  // while offline would replay over the real layout.
  const [bootWs] = useState(cachedWorkspace);
  const [wsReady, setWsReady] = useState(false);
  const [panels, setPanels] = useState(() => (bootWs ? bootWs.panels : []));
  const [activePanel, setActivePanel] = useState(() => (bootWs ? bootWs.activePanel || bootWs.panels[0].id : null));
  // Windows (tabs) — each panel belongs to one window
  const [windows, setWindows] = useState(() => (bootWs && bootWs.windows && bootWs.windows.length ? bootWs.windows : [{ id: 'w1', name: 'Window 1' }]));
  const [activeWindowId, setActiveWindowId] = useState(() => (bootWs && bootWs.activeWindowId) || 'w1');
  // Which pane you were on in each window, so coming back to a window lands
  // you where you left it rather than on its first pane.
  const [lastActiveByWindow, setLastActiveByWindow] = useState(() => (bootWs && bootWs.lastActiveByWindow) || {});
  const [renamingWindowId, setRenamingWindowId] = useState(null);
  const [renameWindowValue, setRenameWindowValue] = useState('');
  const [draggingPanelForWindow, setDraggingPanelForWindow] = useState(null);
  const [dragOverNewWindow, setDragOverNewWindow] = useState(false);
  // A panel dropped on a window tab (or on "+", which makes the window first)
  // moves there. A minimized one is restored into it.
  const movePanelToWindow = (panelId, winId) => {
    const minPanel = minimizedPanels.find(p => p.id === panelId);
    if (minPanel) {
      setMinimizedPanels(prev => prev.filter(p => p.id !== panelId));
      setPanels(prev => prev.some(p => p.id === panelId)
        ? prev
        : [...prev, { ...minPanel, windowId: winId, _restoreKey: Date.now() }]);
      if (minPanel.terminalId && socket) {
        socket.emit('restore-terminal', { terminalId: minPanel.terminalId, sshConnectionId: minPanel.sshConnectionId || null });
      }
      setActiveWindowId(winId);
      setActivePanel(panelId);
      return;
    }
    const sourcePanel = panels.find(p => p.id === panelId);
    if (!sourcePanel || (sourcePanel.windowId || 'w1') === winId) return;
    setPanels(prev => prev.map(p => p.id === panelId ? { ...p, windowId: winId } : p));
    setActiveWindowId(winId);
    setActivePanel(panelId);
  };
  const [dragOverWindowTab, setDragOverWindowTab] = useState(null);
  const [draggingTabId, setDraggingTabId] = useState(null);
  const [dragOverTabId, setDragOverTabId] = useState(null);
  const tabsScrollRef = useRef(null);
  const [tabsOverflow, setTabsOverflow] = useState({ canLeft: false, canRight: false });
  // Global activity tracking — maps terminalId → lastActivityTs
  const [activityMap, setActivityMap] = useState({});
  // What each Claude session is up to, from its transcript: busy, waiting
  // on you, or done. Drives the indicators and the "it finished" notices.
  const [claudeStatus, setClaudeStatus] = useState({});
  const claudeStatusRef = useRef({});
  // Sessions with something you have not looked at, from the activity log
  // the server keeps (so it survives a reload and matches on every device).
  // terminalId -> { text, waiting, at }
  const activity = useActivity(socket);
  const unseen = activity.unseen;
  const [trayOpen, setTrayOpen] = useState(false);
  // osTicket's open tickets, when an admin has set it up in Ajustes.
  const [ticketsOpen, setTicketsOpen] = useState(false);
  const [ticketsEnabled, setTicketsEnabled] = useState(false);
  const newTickets = useNewTickets(ticketsEnabled);
  const [notifyPref, setNotifyPref] = useState(() => {
    try { return localStorage.getItem('muxterm-notify') === '1'; } catch (e) { return false; }
  });
  const [newUi, setNewUi] = useState(false);
  const [docVisible, setDocVisible] = useState(typeof document === 'undefined' || !document.hidden);
  useEffect(() => {
    const h = () => setDocVisible(!document.hidden);
    document.addEventListener('visibilitychange', h);
    return () => document.removeEventListener('visibilitychange', h);
  }, []);
  // Update status: { state: 'idle' | 'in-progress' | 'applied', target?: string }
  const [updateStatus, setUpdateStatus] = useState({ state: 'idle' });
  // Suppress the non-blocking update toast while the full-screen UpdateProgress
  // modal (opened from "Update Now") is visible, to avoid showing both at once.
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  // Client version (bundled at build time) vs server version (live)
  const clientVersion = (() => { try { return require('../../package.json').version; } catch (e) { return null; } })();
  const [serverVersion, setServerVersion] = useState(null);
  const [dragPanelId, setDragPanelId] = useState(null);
  const [dragOverPanelId, setDragOverPanelId] = useState(null);
  const [dragMinId, setDragMinId] = useState(null);
  const [dragOverMinId, setDragOverMinId] = useState(null);
  const [isMobile, setIsMobile] = useState(false);
  const [renameDialogOpen, setRenameDialogOpen] = useState(false);
  const [renamingPanel, setRenamingPanel] = useState(null);
  const [newPanelName, setNewPanelName] = useState('');
  const [settingsDialogOpen, setSettingsDialogOpen] = useState(false);
  const [settingsPanel, setSettingsPanel] = useState(null);
  const [settingsPanelName, setSettingsPanelName] = useState('');
  const [settingsStartupCommand, setSettingsStartupCommand] = useState('');
  const [settingsPanelType, setSettingsPanelType] = useState('local');
  const [settingsRdpResolution, setSettingsRdpResolution] = useState('fit');
  const [settingsRdpCustom, setSettingsRdpCustom] = useState('');
  const [settingsRdpDpi, setSettingsRdpDpi] = useState(96);
  const RDP_PRESETS = ['1920x1080', '1680x1050', '1600x900', '1366x768', '1280x720', '1024x768'];
  const [minimizedPanels, setMinimizedPanels] = useState(() => (bootWs && Array.isArray(bootWs.minimizedPanels) ? bootWs.minimizedPanels : []));
  
  const [terminalCounter, setTerminalCounter] = useState(1);
  const [newTerminalDialogOpen, setNewTerminalDialogOpen] = useState(false);
  const [newTerminalType, setNewTerminalType] = useState('local');
  const [sshConnections, setSshConnections] = useState([]);
  const [selectedSshConnection, setSelectedSshConnection] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState('22');
  const [sshUsername, setSshUsername] = useState('');
  const [sshInitialPath, setSshInitialPath] = useState('');
  const [sshPassword, setSshPassword] = useState('');
  const [rdpConnections, setRdpConnections] = useState([]);
  const [selectedRdpConnection, setSelectedRdpConnection] = useState('');
  const [rdpHost, setRdpHost] = useState('');
  const [rdpPort, setRdpPort] = useState('3389');
  const [rdpUsername, setRdpUsername] = useState('');
  const [rdpPassword, setRdpPassword] = useState('');
  const [rdpDomain, setRdpDomain] = useState('');
  const [vncConnections, setVncConnections] = useState([]);
  const [selectedVncConnection, setSelectedVncConnection] = useState('');
  const [vncHost, setVncHost] = useState('');
  const [vncPort, setVncPort] = useState('5900');
  const [vncPassword, setVncPassword] = useState('');
  const [sftpHost, setSftpHost] = useState('');
  const [sftpPort, setSftpPort] = useState('22');
  const [sftpUsername, setSftpUsername] = useState('');
  const [sftpPassword, setSftpPassword] = useState('');
  const [sftpInitialPath, setSftpInitialPath] = useState('');
  const [localPasswordCached, setLocalPasswordCached] = useState(false);
  const [vaultLoggedIn, setVaultLoggedIn] = useState(false);
  const [vaultLoading, setVaultLoading] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [autoUpdateEnabled, setAutoUpdateEnabled] = useState(true);
  const [openaiKeySet, setOpenaiKeySet] = useState(false);
  const [openaiKeyInput, setOpenaiKeyInput] = useState('');
  const [openaiKeySaving, setOpenaiKeySaving] = useState(false);
  const [replySuggestions, setReplySuggestions] = useState(false);
  const [osticketUrl, setOsticketUrl] = useState('');
  const [osticketKeySet, setOsticketKeySet] = useState(false);
  const [osticketKeyInput, setOsticketKeyInput] = useState('');
  const [osticketSaving, setOsticketSaving] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [diagLogs, setDiagLogs] = useState([]);
  const [diagLoading, setDiagLoading] = useState(false);

  const loadDiagLogs = async () => {
    setDiagLoading(true);
    try {
      const r = await fetch('/api/diag/logs?limit=500', {
        headers: { 'Authorization': `Bearer ${localStorage.getItem('token') || ''}` }
      });
      const d = await r.json();
      if (d.status === 'ok') setDiagLogs(d.logs);
    } catch (e) {}
    setDiagLoading(false);
  };
  const clearDiagLogs = async () => {
    if (!confirm('Clear all diagnostic logs?')) return;
    await fetch('/api/diag/logs', { method: 'DELETE', headers: { 'Authorization': `Bearer ${localStorage.getItem('token') || ''}` } });
    setDiagLogs([]);
  };
  const [adminUsers, setAdminUsers] = useState([]);
  const [adminLoading, setAdminLoading] = useState(false);
  const [resetPwUserId, setResetPwUserId] = useState(null);
  const [resetPwValue, setResetPwValue] = useState('');
  const [vaultEditDialog, setVaultEditDialog] = useState(null); // { mode: 'save'|'edit'|'delete'|'loading', item? }
  const [vaultEditFields, setVaultEditFields] = useState({ name: '', username: '', password: '', host: '', port: '', type: '', initialPath: '' });
  const [migrationPrompt, setMigrationPrompt] = useState(null); // { candidates: [...], uploading: bool }
  const [vaultActionLoading, setVaultActionLoading] = useState(false);
  const [vaultOrgLoading, setVaultOrgLoading] = useState(false);
  const [vaultItems, setVaultItems] = useState([]);
  const [vaultItemsLoading, setVaultItemsLoading] = useState(false);
  const [vaultLoginOpen, setVaultLoginOpen] = useState(false);
  const [vaultServerUrl, setVaultServerUrl] = useState(() => localStorage.getItem('vault_url') || '');
  const [vaultClientId, setVaultClientId] = useState(() => localStorage.getItem('vault_email') || '');
  const [vaultClientSecret, setVaultClientSecret] = useState('');
  const [vaultMasterPassword, setVaultMasterPassword] = useState('');
  const [credentialSource, setCredentialSource] = useState('manual');
  const [vaultOrgs, setVaultOrgs] = useState([]);
  const [vaultCollections, setVaultCollections] = useState([]);
  const [selectedOrg, setSelectedOrg] = useState(() => localStorage.getItem('vault_org') || '');
  const [vaultTimeout, setVaultTimeout] = useState(() => parseInt(localStorage.getItem('vault_timeout')) || 30);
  const [selectedCollection, setSelectedCollection] = useState(() => localStorage.getItem('vault_collection') || '');
  const [selectedVaultItem, setSelectedVaultItem] = useState(null);
  const [vaultSearch, setVaultSearch] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarFilter, setSidebarFilter] = useState('');
  // Idle time and memory per terminal: the machine runs out of RAM before
  // anything else, and a session untouched for days still holds its share.
  const [usage, setUsage] = useState({ terminals: {}, mem: null });
  const [sidebarIdleOnly, setSidebarIdleOnly] = useState(false);
  const IDLE_SEC = 24 * 3600;
  useEffect(() => {
    if (isMobile) return;
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch('/api/terminals/usage', { headers: { Authorization: `Bearer ${localStorage.getItem('token') || ''}` } });
        const d = await r.json();
        if (alive && d.status === 'ok') setUsage({ terminals: d.terminals || {}, mem: d.mem || null });
      } catch (e) {}
    };
    load();
    const t = setInterval(load, sidebarOpen ? 15000 : 60000);
    return () => { alive = false; clearInterval(t); };
  }, [isMobile, sidebarOpen]);
  const fmtIdle = (sec) => {
    if (sec == null) return '';
    if (sec < 60) return 'ahora';
    if (sec < 3600) return `hace ${Math.floor(sec / 60)} min`;
    if (sec < 86400) return `hace ${Math.floor(sec / 3600)} h`;
    return `hace ${Math.floor(sec / 86400)} d`;
  };
  const fmtMB = (mb) => mb >= 1024 ? `${(mb / 1024).toFixed(1).replace('.', ',')} GB` : `${mb} MB`;
  const closeMinimizedPanel = (panel) => {
    if (panel.terminalId && socket) socket.emit('close-terminal', { terminalId: panel.terminalId });
    setMinimizedPanels(prev => prev.filter(p => p.id !== panel.id));
  };
  const confirmClose = (panel) => {
    const u = usage.terminals[panel.terminalId];
    const what = u && u.command === 'claude' ? 'la sesión de Claude y todo lo que cuelga de ella' : 'el terminal';
    return window.confirm(`¿Cerrar "${panel.displayName || panel.name || 'Terminal'}"? Se cierra ${what}${u ? ` (${fmtMB(u.rssMB)})` : ''}.`);
  };
  const sidebarTimeoutRef = React.useRef(null);
  const sidebarFilterRef = React.useRef(null);
  const sidebarBoxRef = React.useRef(null);

  // The sidebar used to close only from its own mouseleave, a click on one of
  // its items, or Escape. Opened by brushing the edge strip without the
  // pointer ever entering it, there was no leave to come; and a click on a
  // terminal lands inside an iframe, which the document never hears about.
  // While it is open: a press outside closes it, focus moving into an iframe
  // (the window's blur) closes it, and a pointer that wanders away closes it
  // after the usual pause — unless you are typing in the filter.
  useEffect(() => {
    if (!sidebarOpen || isMobile) return;
    const typing = () => sidebarFilterRef.current && sidebarFilterRef.current === document.activeElement;
    const close = () => { clearTimeout(sidebarTimeoutRef.current); setSidebarOpen(false); setSidebarFilter(''); };
    const onPointerDown = (e) => {
      if (sidebarBoxRef.current && sidebarBoxRef.current.contains(e.target)) return;
      close();
    };
    const onBlur = () => { if (!typing()) close(); };
    const onPointerMove = (e) => {
      const box = sidebarBoxRef.current && sidebarBoxRef.current.getBoundingClientRect();
      const inside = box && e.clientX <= box.right + 24 && e.clientY >= box.top - 24 && e.clientY <= box.bottom + 24;
      if (inside) { clearTimeout(sidebarTimeoutRef.current); return; }
      if (sidebarTimeoutRef.current) return;   // already counting down
      sidebarTimeoutRef.current = setTimeout(() => {
        sidebarTimeoutRef.current = null;
        if (typing()) return;
        setSidebarOpen(false); setSidebarFilter('');
      }, 400);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', onBlur);
    document.addEventListener('pointermove', onPointerMove);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('pointermove', onPointerMove);
    };
  }, [sidebarOpen, isMobile]);
  const [mobilePanelListOpen, setMobilePanelListOpen] = useState(false);
  const [mobileFilter, setMobileFilter] = useState('');
  const mobileSwipeRef = React.useRef({ startX: 0, startY: 0 });

  // Check vault status on mount — server is source of truth
  useEffect(() => {
    const token = localStorage.getItem('token');
    if (!token) return;
    fetch('/api/vault/status', { headers: { 'Authorization': `Bearer ${token}` } })
      .then(r => r.json())
      .then(data => {
        if (data.loggedIn) {
          setVaultLoggedIn(true);
          if (data.collectionId) setSelectedCollection(data.collectionId);
          if (data.organizationId) setSelectedOrg(data.organizationId);
          loadVaultOrgs();
          loadVaultItems();
        } else {
          // Server session expired — clear local state
          setVaultLoggedIn(false);
          setVaultItems([]);
          setVaultOrgs([]);
          setVaultCollections([]);
        }
      })
      .catch(() => {
        setVaultLoggedIn(false);
      });
  }, []);

  // Load SSH and RDP connections
  useEffect(() => {
    if (!socket) return;
    const handleSshConnections = (conns) => setSshConnections(conns);
    const handleRdpConnections = (conns) => setRdpConnections(conns);
    const handleVncConnections = (conns) => setVncConnections(conns);
    socket.on('ssh-connections', handleSshConnections);
    socket.on('rdp-connections', handleRdpConnections);
    socket.on('vnc-connections', handleVncConnections);
    socket.emit('get-ssh-connections');
    socket.emit('get-rdp-connections');
    socket.emit('get-vnc-connections');
    return () => {
      socket.off('ssh-connections', handleSshConnections);
      socket.off('rdp-connections', handleRdpConnections);
      socket.off('vnc-connections', handleVncConnections);
    };
  }, [socket]);

  // Mobile swipe between panels (only on panel headers, not on terminal/input areas)
  // Removed document-level touch handlers to avoid interfering with keyboard input

  // Detect mobile
  useEffect(() => {
    const checkMobile = () => {
      const isMobileDevice = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
      const isSmallScreen = window.innerWidth <= 768;
      setIsMobile(isMobileDevice && isSmallScreen);
    };

    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  // Page title carries how many sessions finished unseen, so it shows in
  // the browser tab even from another program.
  useEffect(() => {
    const n = Object.keys(unseen).length;
    document.title = n ? `(${n}) MuxTerm` : 'MuxTerm - Workspace';
  }, [unseen]);

  // The pane is on screen when its window is showing, the tab is visible and,
  // on a phone, it is the active pane.
  const panelVisible = (panel) => {
    if (!panel || !docVisible) return false;
    if ((panel.windowId || 'w1') !== activeWindowId) return false;
    if (isMobile && panel.id !== activePanel) return false;
    return true;
  };
  const panelVisibleRef = useRef(panelVisible);
  useEffect(() => { panelVisibleRef.current = panelVisible; });

  // Web Push rides on the same switch as the bell: on, and this browser is
  // subscribed so the phone hears about it with the tab closed; off, and the
  // subscription goes.
  const syncPush = async (enabled) => {
    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      const headers = { Authorization: `Bearer ${localStorage.getItem('token') || ''}`, 'Content-Type': 'application/json' };
      if (!enabled) {
        if (existing) {
          fetch('/api/push/unsubscribe', { method: 'POST', headers, body: JSON.stringify({ endpoint: existing.endpoint }) }).catch(() => {});
          await existing.unsubscribe();
        }
        return;
      }
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      const r = await fetch('/api/push/vapid-public-key', { headers });
      const d = await r.json();
      if (d.status !== 'ok') return;
      const raw = atob(d.key.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(d.key.length / 4) * 4, '='));
      const key = Uint8Array.from(raw, c => c.charCodeAt(0));
      const sub = existing || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      await fetch('/api/push/subscribe', { method: 'POST', headers, body: JSON.stringify({ subscription: sub.toJSON() }) });
    } catch (e) { logger.warn('push subscription failed: ' + (e && e.message)); }
  };
  useEffect(() => { if (notifyPref) syncPush(true); }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const toggleNotify = async () => {
    const next = !notifyPref;
    if (next && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try { await Notification.requestPermission(); } catch (e) {}
    }
    setNotifyPref(next);
    try { localStorage.setItem('muxterm-notify', next ? '1' : '0'); } catch (e) {}
    syncPush(next);
  };

  const notify = (title, body) => {
    if (!notifyPref) return;
    try { new Audio(toneUri(880, 140, 0.3)).play().catch(() => {}); } catch (e) {}
    try {
      if (window.muxtermNative && window.muxtermNative.notify) { window.muxtermNative.notify(title, body); return; }
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const n = new Notification(title, { body, tag: 'muxterm-' + title, silent: true });
        n.onclick = () => { try { window.focus(); } catch (e) {} n.close(); };
      }
    } catch (e) {}
  };

  // Claude status: initial snapshot, then live changes.
  useEffect(() => {
    if (!socket) return;
    const load = async () => {
      try {
        const r = await fetch('/api/claude/status', { headers: { Authorization: `Bearer ${localStorage.getItem('token') || ''}` } });
        const d = await r.json();
        if (d.status === 'ok') { claudeStatusRef.current = d.sessions || {}; setClaudeStatus(d.sessions || {}); }
      } catch (e) {}
    };
    load();
    socket.on('connect', load);
    const onStatus = (st) => {
      if (!st || !st.terminalId) return;
      const prev = claudeStatusRef.current[st.terminalId] || {};
      claudeStatusRef.current = { ...claudeStatusRef.current, [st.terminalId]: st };
      setClaudeStatus(claudeStatusRef.current);
      const finished = prev.busy && !st.busy && !st.waiting;
      const asked = st.waiting && !prev.waiting;
      if (!finished && !asked) return;
      const panel = [...panelsRef.current, ...minimizedRef.current].find(p => p.terminalId === st.terminalId);
      const name = (panel && panel.name) || 'Terminal';
      const text = (st.lastText || '').replace(/\s+/g, ' ').slice(0, 140);
      if (panel && panelVisibleRef.current(panel) && document.hasFocus()) return;   // you are looking at it
      notify(asked ? (st.permission ? `${name}: Claude pide permiso` : `${name}: Claude te pregunta`) : `${name}: Claude terminó`, st.permission || text);
    };
    socket.on('claude-status', onStatus);
    return () => { socket.off('connect', load); socket.off('claude-status', onStatus); };
  }, [socket, notifyPref]);
  const panelsRef = useRef([]);
  const minimizedRef = useRef([]);
  useEffect(() => { panelsRef.current = panels; minimizedRef.current = minimizedPanels; }, [panels, minimizedPanels]);

  // A mark clears only when you select that pane while it is on screen:
  // opening a window with four panes must not clear all four at once, or
  // you would not know which one finished.
  useEffect(() => {
    if (!Object.keys(unseen).length) return;
    if (!document.hasFocus()) return;
    for (const id of Object.keys(unseen)) {
      const panel = panels.find(p => p.terminalId === id);
      if (panel && panel.id === activePanel && panelVisible(panel)) activity.markSeen({ terminalId: id });
    }
  }, [activeWindowId, activePanel, docVisible, panels, unseen]);

  // Modo voz: the panes it can go to, for its large list. Grouped by window
  // in layout order, like the phone's own list. The pane you land on says its
  // name and state out loud (see ClaudeChatView).
  const voiceTargets = (() => {
    const order = windows.map(w => w.id);
    const at = (p) => { const i = order.indexOf(p.windowId || 'w1'); return i < 0 ? order.length : i; };
    // Only where the conversation actually shows: modo conversación on and
    // Claude running (if it exited, the pane is a plain terminal).
    return panels.filter(p => p.chatView && p.terminalId && (claudeStatus[p.terminalId] || {}).claude)
      .map((p, i) => ({ p, i })).sort((a, b) => (at(a.p) - at(b.p)) || (a.i - b.i)).map(x => x.p);
  })();
  // The panes you were on, latest last (a few): Volver in modo voz goes to
  // the latest one that is still a conversation and is not the one in view.
  // Going there makes the one you left the latest, so it toggles between two.
  const [panelTrail, setPanelTrail] = useState([]);
  useEffect(() => {
    if (!activePanel) return;
    setPanelTrail(prev => (prev[prev.length - 1] === activePanel ? prev
      : [...prev.filter(id => id !== activePanel), activePanel].slice(-12)));
  }, [activePanel]);
  const voiceStateOf = (p) => {
    const cs = claudeStatus[p.terminalId] || {};
    return cs.waiting ? 'waiting' : cs.busy ? 'busy' : 'idle';
  };
  const voiceNav = {
    tickets: ticketsEnabled ? { fresh: newTickets.count, seen: newTickets.seen, onSeen: newTickets.markSeen } : null,
    targets: voiceTargets.map(p => ({
      id: p.id,
      name: p.name || 'Conversación',
      windowId: p.windowId || 'w1',
      windowName: windows.length > 1 ? ((windows.find(w => w.id === (p.windowId || 'w1')) || {}).name || '') : '',
      state: voiceStateOf(p),
      here: p.id === activePanel
    })),
    back: (() => {
      for (let i = panelTrail.length - 1; i >= 0; i--) {
        const id = panelTrail[i];
        if (id === activePanel) continue;
        const p = voiceTargets.find(x => x.id === id);
        if (p) return { id: p.id, name: p.name || 'Conversación', state: voiceStateOf(p) };
      }
      return null;
    })(),
    goTo: (panelId) => {
      const next = voiceTargets.find(p => p.id === panelId);
      if (!next || next.id === activePanel) return;
      const cs = claudeStatus[next.terminalId] || {};
      const state = cs.waiting ? 'espera tu respuesta' : cs.busy ? 'trabajando' : 'lista';
      window.__muxtermVoiceArrive = { panelId: next.id, at: Date.now(), text: `${next.name || 'Conversación'}, ${state}.` };
      const win = next.windowId || 'w1';
      if (win !== activeWindowId) setActiveWindowId(win);
      setActivePanel(next.id);
    }
  };

  // Modo voz is one switch for the device (ClaudeChatView keeps it). While it
  // fills the pane in view, the special keys and the pill under it are of no
  // use: tiny, and for typing into a terminal that is not there.
  const [voiceOn, setVoiceOn] = useState(() => {
    try { return localStorage.getItem('muxterm-voicemode') === '1'; } catch (e) { return false; }
  });
  useEffect(() => {
    const onChange = (e) => setVoiceOn(!!e.detail);
    window.addEventListener('muxterm-voicemode', onChange);
    return () => window.removeEventListener('muxterm-voicemode', onChange);
  }, []);
  const voiceShown = voiceOn && voiceTargets.some(p => p.id === activePanel);

  // Jump to the pane a tray entry points at, restoring it if minimized.
  const goToTerminal = (terminalId) => {
    const panel = panels.find(p => p.terminalId === terminalId);
    if (panel) {
      const win = panel.windowId || 'w1';
      if (win !== activeWindowId) setActiveWindowId(win);
      setActivePanel(panel.id);
      return;
    }
    const mini = minimizedPanels.find(p => p.terminalId === terminalId);
    if (mini) handleRestorePanel(mini);
  };
  // A tap on a push notification lands here with the pane to show.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onMsg = (ev) => {
      const d = ev.data || {};
      if (d.type === 'muxterm-goto' && d.terminalId) goToTerminal(d.terminalId);
      if (d.type === 'muxterm-new-ui') setNewUi(true);
    };
    navigator.serviceWorker.addEventListener('message', onMsg);
    return () => navigator.serviceWorker.removeEventListener('message', onMsg);
  });

  const terminalName = (terminalId) => {
    const p = panels.find(x => x.terminalId === terminalId) || minimizedPanels.find(x => x.terminalId === terminalId);
    return (p && p.name) || 'Terminal cerrado';
  };
  // The window a pane lives in, when there is more than one: "Terminal 1"
  // alone says nothing when three windows each have one.
  const terminalWhere = (terminalId) => {
    if (windows.length < 2) return '';
    const p = panels.find(x => x.terminalId === terminalId) || minimizedPanels.find(x => x.terminalId === terminalId);
    const w = p && windows.find(x => x.id === (p.windowId || 'w1'));
    return (w && w.name) || '';
  };

  // Where a ticket can go: every pane where Claude is running, with or
  // without modo conversación, grouped by window like the layout.
  const ticketTargets = (() => {
    const order = windows.map(w => w.id);
    const at = (p) => { const i = order.indexOf(p.windowId || 'w1'); return i < 0 ? order.length : i; };
    return panels.filter(p => p.terminalId && (claudeStatus[p.terminalId] || {}).claude)
      .map((p, i) => ({ p, i })).sort((a, b) => (at(a.p) - at(b.p)) || (a.i - b.i))
      .map(({ p }) => {
        const cs = claudeStatus[p.terminalId] || {};
        return { terminalId: p.terminalId, name: p.name || 'Conversación', where: terminalWhere(p.terminalId),
          state: cs.waiting ? 'waiting' : cs.busy ? 'busy' : 'idle' };
      });
  })();

  const activePanelRef = useRef(activePanel);
  useEffect(() => { activePanelRef.current = activePanel; }, [activePanel]);

  // When you last used each pane, for the minimized ones offered first. A
  // pane you only pass through (cleaning up one after another) is not used.
  useEffect(() => {
    if (!activePanel || !docVisible) return;
    const mark = () => { const m = markUsed(activePanel); if (m && socket && socket.connected) socket.emit('panes-used', m); };
    const dwell = setTimeout(mark, 3000);
    const t = setInterval(() => {
      if (Date.now() - (window.__muxtermLastTouch || 0) < 15000) mark();
    }, 15000);
    return () => { clearTimeout(dwell); clearInterval(t); };
  }, [activePanel, docVisible, socket]);
  // What you used on another device counts here too. All of it is told on
  // each connect, so the server needs to keep nothing.
  useEffect(() => {
    if (!socket) return;
    const tell = () => socket.emit('panes-used', allUsed());
    socket.on('panes-used', learnUsed);
    socket.on('connect', tell);
    if (socket.connected) tell();
    return () => { socket.off('panes-used', learnUsed); socket.off('connect', tell); };
  }, [socket]);
  // Claude finished something you have not seen there, or waits for you.
  const needsYou = (p) => !!(p.terminalId && (unseen[p.terminalId] || (claudeStatus[p.terminalId] || {}).waiting));
  const paneWhere = (p) => (windows.length > 1 ? (windows.find(w => w.id === (p.windowId || 'w1')) || {}).name || '' : '');
  const recentLine = (p) => [
    p.terminalId && (claudeStatus[p.terminalId] || {}).waiting ? 'espera tu respuesta' : needsYou(p) ? 'terminó' : '',
    p.usedAt ? fmtIdle((Date.now() - p.usedAt) / 1000) : '', paneWhere(p)
  ].filter(Boolean).join(' · ');

  // Where this device stands with the saved workspace: the version it last
  // got (`base`, `seen`), one on its way in, and panes another device is
  // still creating (`held`: not shown, but not missing either).
  const syncRef = useRef({ base: null, seen: null, incoming: null, held: [], applied: null, timer: null, receive: null });
  const liveRef = useRef({});
  liveRef.current = { panels, minimizedPanels, windows, activePanel, activeWindowId };
  const [resend, setResend] = useState(0);

  // Load workspace on mount
  useEffect(() => {
    if (!socket) return;

    let workspaceReceived = false;
    const sync = syncRef.current;

    // What another device changed, or what changed while this one was away.
    // Only what it changed: this device keeps its own edits, the pane it is
    // on and how it shows each one.
    const merge = () => {
      const here = liveRef.current;
      const mine = new Map(flat(here).map(p => [p.id, p]));
      const out = mergeWorkspace(sync.base, { ...here, panels: [...here.panels, ...sync.held] }, sync.incoming);
      const held = [];
      const settle = (list) => list.filter(p => {
        // Still being created over there: mounting it would make a second one.
        const unborn = !p.terminalId && (!p.type || p.type === 'local' || p.type === 'ssh');
        if (unborn && !mine.has(p.id)) { held.push(p); return false; }
        return true;
      });
      const own = (p) => {
        const m = mine.get(p.id);
        if (!m) return p;
        const q = { ...p };
        for (const k of ['chatView', 'sftpPath', '_restoreKey']) { if (m[k] === undefined) delete q[k]; else q[k] = m[k]; }
        return q;
      };
      return { panels: settle(out.panels).map(own), minimizedPanels: settle(out.minimizedPanels).map(own), windows: out.windows, held, out };
    };
    const apply = () => {
      clearTimeout(sync.timer);
      sync.timer = null;
      if (!sync.incoming) return;
      const here = liveRef.current;
      const next = merge();
      if (!next.panels.length) { sync.incoming = null; return; }   // the last one stays, as when closing by hand
      const behind = shared(next.out) !== shared(sync.incoming);
      sync.base = sync.incoming;
      sync.seen = sync.incoming._rev;
      sync.held = next.held;
      sync.incoming = null;
      const same = shared(next) === shared(here);
      if (!same) {
        sync.applied = behind ? null : next;
        setPanels(next.panels);
        setMinimizedPanels(next.minimizedPanels);
        setWindows(next.windows);
        const at = next.panels.find(p => p.id === here.activePanel);
        const win = next.windows.some(w => w.id === here.activeWindowId) ? here.activeWindowId : (next.windows[0] || {}).id;
        if (win && win !== here.activeWindowId) setActiveWindowId(win);
        if (!at) setActivePanel((next.panels.find(p => p.windowId === win) || next.panels[0]).id);
      } else if (behind) setResend(n => n + 1);
    };
    const receive = (data) => {
      if (!data || !Array.isArray(data.panels) || !data.panels.length) return;
      sync.incoming = data;
      // Closed over there: let its frame go before taking it out, as
      // handleClosePanel does, or the renderer may crash.
      const stay = new Set(merge().panels.map(p => p.id));
      const going = liveRef.current.panels.filter(p => !stay.has(p.id));
      if (!going.length) { apply(); return; }
      for (const p of going) {
        try { const f = document.querySelector(`[data-panel-id="${p.id}"] iframe`); if (f) f.src = 'about:blank'; } catch (e) {}
      }
      clearTimeout(sync.timer);
      sync.timer = setTimeout(apply, 150);
    };
    sync.receive = receive;

    const handleWorkspace = (data) => {
      if (workspaceReceived) { receive(data); return; }
      workspaceReceived = true;
      sync.seen = (data && data._rev) || null;
      sync.base = data && data.panels && data.panels.length ? data : null;
      setWsReady(true);
      if (data && data.panels && data.panels.length > 0) {
        // Ensure all panels have a windowId (migration from old format)
        const defaultWin = data.windows && data.windows.length > 0 ? data.windows[0].id : 'w1';
        const migrated = data.panels.map(p => p.windowId ? p : { ...p, windowId: defaultWin });
        setPanels(migrated);
        // Opened from the device's copy, you are already looking at a pane:
        // stay on it unless it is gone.
        const here = bootWs && migrated.find(p => p.id === activePanelRef.current);
        setActivePanel(here ? here.id : data.activePanel || migrated[0].id);
        if (data.lastActiveByWindow && typeof data.lastActiveByWindow === 'object') setLastActiveByWindow(data.lastActiveByWindow);
        // Load windows or create default
        if (data.windows && data.windows.length > 0) {
          setWindows(data.windows);
          setActiveWindowId((here && data.windows.some(w => w.id === here.windowId) && here.windowId) || data.activeWindowId || data.windows[0].id);
        } else {
          setWindows([{ id: 'w1', name: 'Window 1' }]);
          setActiveWindowId('w1');
        }
        const allRestored = [...migrated];
        if (data.minimizedPanels && Array.isArray(data.minimizedPanels)) {
          const seen = new Set();
          const dedupedMinimized = data.minimizedPanels
            .filter(p => { if (seen.has(p.id)) return false; seen.add(p.id); return true; })
            .map(p => p.windowId ? p : { ...p, windowId: defaultWin });
          setMinimizedPanels(dedupedMinimized);
          allRestored.push(...dedupedMinimized);
        }
        const maxNum = allRestored.reduce((max, p) => {
          const match = (p.name || '').match(/^Terminal (\d+)$/);
          return match ? Math.max(max, parseInt(match[1])) : max;
        }, 0);
        setTerminalCounter(maxNum + 1);
      } else {
        const initialPanel = { id: uuidv4(), terminalId: null, name: 'Terminal 1', windowId: 'w1' };
        setPanels([initialPanel]);
        setActivePanel(initialPanel.id);
        setTerminalCounter(2);
      }
    };

    // Asked on each connect until it comes: a link that drops in between
    // would otherwise leave the page waiting for good.
    const ask = () => { if (!workspaceReceived) socket.emit('get-workspace'); };
    const onSync = (data) => { if (workspaceReceived) receive(data); };
    socket.on('workspace', handleWorkspace);
    socket.on('workspace-sync', onSync);
    socket.on('connect', ask);
    if (socket.connected) ask();

    return () => {
      clearTimeout(sync.timer);
      socket.off('workspace', handleWorkspace);
      socket.off('workspace-sync', onSync);
      socket.off('connect', ask);
    };
  }, [socket]);

  // Save workspace whenever panels/windows change
  useEffect(() => {
    if (socket && wsReady && panels.length > 0) {
      const data = { panels, activePanel, minimizedPanels, windows, activeWindowId, lastActiveByWindow };
      saveWorkspace(data);
      const sync = syncRef.current;
      const a = sync.applied;
      // It came from the server just now: nothing to tell it.
      if (a && a.panels === panels && a.minimizedPanels === minimizedPanels && a.windows === windows) { sync.applied = null; return; }
      sync.applied = null;
      const sent = { ...data, panels: [...panels, ...sync.held] };
      socket.emit('update-workspace', { ...sent, _seen: sync.seen || undefined }, (r) => {
        if (!r) return;
        if (r.layout) { sync.receive && sync.receive({ ...r.layout, _rev: r.rev }); return; }
        clearTimeout(sync.timer);
        sync.incoming = null;
        sync.base = sent;
        sync.seen = r.rev;
      });
    }
  }, [wsReady, panels, activePanel, socket, minimizedPanels, windows, activeWindowId, lastActiveByWindow, resend]);

  // Update overflow state on tabs (show/hide arrow buttons)
  useEffect(() => {
    const updateOverflow = () => {
      const el = tabsScrollRef.current;
      if (!el) { setTabsOverflow({ canLeft: false, canRight: false }); return; }
      const canLeft = el.scrollLeft > 2;
      const canRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
      setTabsOverflow(prev => (prev.canLeft === canLeft && prev.canRight === canRight) ? prev : { canLeft, canRight });
    };
    updateOverflow();
    const el = tabsScrollRef.current;
    if (!el) return;
    el.addEventListener('scroll', updateOverflow, { passive: true });
    window.addEventListener('resize', updateOverflow);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateOverflow) : null;
    if (ro) ro.observe(el);
    return () => {
      el.removeEventListener('scroll', updateOverflow);
      window.removeEventListener('resize', updateOverflow);
      if (ro) ro.disconnect();
    };
  }, [windows.length, isMobile]);

  const scrollTabs = (delta) => {
    const el = tabsScrollRef.current;
    if (!el) return;
    el.scrollBy({ left: delta, behavior: 'smooth' });
  };

  // Global terminal-activity listener — track activity across all windows
  useEffect(() => {
    if (!socket) return;
    const handler = (data) => {
      if (!data?.terminalId) return;
      setActivityMap(prev => ({ ...prev, [data.terminalId]: Date.now() }));
    };
    socket.on('terminal-activity', handler);

    // Auto-update: show non-blocking toast, track progress
    const autoUpdateHandler = (data) => {
      setUpdateStatus({ state: 'in-progress', target: data.latest });
    };
    socket.on('auto-update-starting', autoUpdateHandler);

    // Track when the UpdateProgress modal is open so we can suppress the toast.
    const modalHandler = (e) => setUpdateModalOpen(!!e.detail?.open);
    window.addEventListener('muxterm:update-modal', modalHandler);

    // Server version: track to detect when update has been applied
    const serverInfoHandler = (data) => {
      if (!data?.version) return;
      setServerVersion(data.version);
      // If client was tracking an update and server now has a new version → applied
      setUpdateStatus(prev => {
        if (prev.state === 'in-progress' && clientVersion && data.version !== clientVersion) {
          return { state: 'applied', target: data.version };
        }
        return prev;
      });
    };
    socket.on('server-info', serverInfoHandler);

    // Refresh UI every 2s to re-evaluate stale activity timestamps
    const tick = setInterval(() => setActivityMap(prev => ({ ...prev })), 2000);
    return () => {
      socket.off('terminal-activity', handler);
      socket.off('auto-update-starting', autoUpdateHandler);
      window.removeEventListener('muxterm:update-modal', modalHandler);
      socket.off('server-info', serverInfoHandler);
      clearInterval(tick);
    };
  }, [socket]);

  // Ensure activePanel belongs to the active window
  useEffect(() => {
    const visiblePanels = panels.filter(p => (p.windowId || 'w1') === activeWindowId);
    if (visiblePanels.length === 0) return;
    const currentValid = visiblePanels.some(p => p.id === activePanel);
    if (currentValid) {
      setLastActiveByWindow(prev => prev[activeWindowId] === activePanel ? prev : { ...prev, [activeWindowId]: activePanel });
      return;
    }
    const remembered = lastActiveByWindow[activeWindowId];
    setActivePanel(visiblePanels.some(p => p.id === remembered) ? remembered : visiblePanels[0].id);
  }, [activeWindowId, panels, activePanel]);

  // Keyboard shortcut Ctrl+B to toggle sidebar
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.ctrlKey && e.key === 'b' && !isMobile && (panels.length + minimizedPanels.length) > 1) {
        e.preventDefault();
        setSidebarOpen(prev => {
          const next = !prev;
          if (next) {
            setTimeout(() => sidebarFilterRef.current?.focus(), 100);
          } else {
            setSidebarFilter('');
          }
          return next;
        });
      }
      if (e.key === 'Escape' && sidebarOpen) {
        setSidebarOpen(false);
        setSidebarFilter('');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isMobile, panels.length, minimizedPanels.length, sidebarOpen]);



  const getToken = () => localStorage.getItem('token') || '';

  const vaultLogin = async () => {
    setVaultLoading(true);
    try {
      const res = await fetch('/api/vault/login', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverUrl: vaultServerUrl, email: vaultClientId, password: vaultMasterPassword })
      });
      const data = await res.json();
      if (data.status === 'ok') {
        localStorage.setItem('vault_url', vaultServerUrl);
        localStorage.setItem('vault_email', vaultClientId);
        setVaultLoggedIn(true);
        setVaultLoginOpen(false);
        if (data.organizations) setVaultOrgs(data.organizations);
        // Restore saved timeout
        const savedTimeout = parseInt(localStorage.getItem('vault_timeout')) || 30;
        setVaultTimeout(savedTimeout);
        fetch('/api/vault/timeout', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ minutes: savedTimeout })
        }).catch(() => {});
        // Auto-select saved org and precache items
        const savedOrg = localStorage.getItem('vault_org');
        if (savedOrg) {
          selectOrganization(savedOrg);
        } else {
          // No org saved, precache items anyway
          loadVaultItems();
        }
      } else {
        alert('Bitwarden login failed: ' + data.message);
      }
    } catch (e) {
      alert('Bitwarden error: ' + e.message);
    }
    setVaultLoading(false);
  };

  // Helper: check vault response for expired session
  const vaultSessionCheck = (res) => {
    if (res.status === 401) {
      setVaultLoggedIn(false);
      setVaultItems([]);
      setVaultOrgs([]);
      setVaultCollections([]);
      return false;
    }
    return true;
  };

  const selectOrganization = async (orgId) => {
    setSelectedOrg(orgId);
    localStorage.setItem('vault_org', orgId);
    setVaultOrgLoading(true);
    try {
      const res = await fetch('/api/vault/select-org', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizationId: orgId })
      });
      if (!vaultSessionCheck(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        setSelectedCollection(data.collectionId || '');
        loadVaultItems();
      }
    } catch (e) {}
    setVaultOrgLoading(false);
  };

  const loadVaultOrgs = async () => {
    setVaultOrgLoading(true);
    try {
      const res = await fetch('/api/vault/organizations', { headers: { 'Authorization': `Bearer ${getToken()}` } });
      if (!vaultSessionCheck(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        setVaultOrgs(data.items);
        if (selectedOrg) await loadVaultCollections(selectedOrg);
      }
    } catch (e) {}
    setVaultOrgLoading(false);
  };

  const loadVaultCollections = async (orgId) => {
    setVaultOrgLoading(true);
    try {
      const res = await fetch(`/api/vault/collections?organizationId=${orgId}`, { headers: { 'Authorization': `Bearer ${getToken()}` } });
      if (!vaultSessionCheck(res)) return;
      const data = await res.json();
      if (data.status === 'ok') setVaultCollections(data.items);
    } catch (e) {}
    setVaultOrgLoading(false);
  };

  // One-time prompt: if vault is connected and there are local SSH connections
  // that aren't mirrored in Bitwarden, offer to upload them in bulk.
  // Dismissable permanently via localStorage.
  useEffect(() => {
    if (!vaultLoggedIn) return;
    if (migrationPrompt) return;
    if (localStorage.getItem('muxterm_vault_migration_dismissed') === 'true') return;
    if (!Array.isArray(vaultItems) || !Array.isArray(sshConnections)) return;
    // Only makes sense once we've at least attempted to load items once
    if (vaultItemsLoading) return;
    const vaultKeys = new Set();
    vaultItems.forEach(item => {
      (item.connections || []).forEach(c => {
        if (c.scheme === 'ssh') vaultKeys.add(`${c.host}:${c.port || 22}:${item.username || ''}`);
      });
    });
    const candidates = sshConnections.filter(conn =>
      !vaultKeys.has(`${conn.host}:${conn.port || 22}:${conn.username || ''}`)
    );
    if (candidates.length > 0) {
      setMigrationPrompt({ candidates, uploading: false });
    }
  }, [vaultLoggedIn, vaultItems, sshConnections, vaultItemsLoading]);

  const uploadMigrationCandidates = async () => {
    if (!migrationPrompt || !migrationPrompt.candidates) return;
    setMigrationPrompt(p => ({ ...p, uploading: true }));
    try {
      for (const conn of migrationPrompt.candidates) {
        await fetch('/api/vault/create', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: conn.name || `${conn.username}@${conn.host}`,
            type: 'ssh',
            host: conn.host,
            port: conn.port,
            username: conn.username,
            password: '', // backend falls back to encrypted local cache
            initialPath: conn.initial_path || ''
          })
        }).catch(() => {});
      }
      await loadVaultItems(newTerminalType);
    } finally {
      setMigrationPrompt(null);
    }
  };

  const loadVaultItems = async (type) => {
    setVaultItemsLoading(true);
    setVaultItems([]);
    try {
      let url = type ? `/api/vault/items?type=${type}` : '/api/vault/items';
      if (selectedCollection) url += `${url.includes('?') ? '&' : '?'}collectionId=${selectedCollection}`;
      const res = await fetch(url, { headers: { 'Authorization': `Bearer ${getToken()}` } });
      if (!vaultSessionCheck(res)) { setVaultItemsLoading(false); return; }
      const data = await res.json();
      if (data.status === 'ok') setVaultItems(data.items);
    } catch (e) {}
    setVaultItemsLoading(false);
  };

  const applyVaultItem = (item) => {
    setSelectedVaultItem(item);
    setLocalPasswordCached(false);
    const conn = item.connections[0];
    if (conn.scheme === 'ssh' && newTerminalType === 'sftp') {
      // SSH credential used for SFTP - same credentials, keep SFTP type
      setSftpHost(conn.host);
      setSftpPort(String(conn.port || 22));
      setSftpUsername(item.username || '');
      setSftpPassword(item.password || '');
      setSftpInitialPath(item.initialPath || '');
    } else if (conn.scheme === 'ssh') {
      setNewTerminalType('ssh');
      setSshHost(conn.host);
      setSshPort(String(conn.port || 22));
      setSshUsername(item.username || '');
      setSshPassword(item.password || '');
      setSshInitialPath(item.initialPath || '');
    } else if (conn.scheme === 'rdp') {
      setNewTerminalType('rdp');
      setRdpHost(conn.host);
      setRdpPort(String(conn.port || 3389));
      // Parse DOMAIN\user format
      const rawUser = item.username || '';
      const bsIdx = rawUser.indexOf('\\');
      if (bsIdx > 0) {
        setRdpDomain(rawUser.substring(0, bsIdx));
        setRdpUsername(rawUser.substring(bsIdx + 1));
      } else {
        setRdpUsername(rawUser);
        setRdpDomain('');
      }
      setRdpPassword(item.password || '');
    } else if (conn.scheme === 'vnc') {
      setNewTerminalType('vnc');
      setVncHost(conn.host);
      setVncPort(String(conn.port || 5900));
      setVncPassword(item.password || '');
    } else if (conn.scheme === 'sftp') {
      setNewTerminalType('sftp');
      setSftpHost(conn.host);
      setSftpPort(String(conn.port || 22));
      setSftpUsername(item.username || '');
      setSftpPassword(item.password || '');
      setSftpInitialPath(item.initialPath || '');
    }
  };

  const saveToVault = async () => {
    if (!vaultLoggedIn) { alert('Connect to Bitwarden first'); return; }
    const type = newTerminalType;
    const host = type === 'rdp' ? rdpHost : type === 'vnc' ? vncHost : type === 'sftp' ? sftpHost : sshHost;
    const port = type === 'rdp' ? rdpPort : type === 'vnc' ? vncPort : type === 'sftp' ? sftpPort : sshPort;
    const username = type === 'rdp' ? rdpUsername : type === 'sftp' ? sftpUsername : sshUsername;
    const password = type === 'rdp' ? rdpPassword : type === 'vnc' ? vncPassword : type === 'sftp' ? sftpPassword : sshPassword;
    if (!host) { alert('Fill in at least the host'); return; }
    const initialPath = type === 'ssh' ? sshInitialPath : '';
    setVaultEditFields({ name: `${username || ''}@${host}`, username, password, host, port, type, initialPath });
    // Check for duplicate in vault
    const duplicate = vaultItems.find(item =>
      item.username === username &&
      item.connections.some(c => c.host === host && (c.scheme === type || (type === 'sftp' && c.scheme === 'ssh')))
    );
    if (duplicate) {
      setVaultEditDialog({ mode: 'save-duplicate', duplicateItem: duplicate });
    } else {
      setVaultEditDialog({ mode: 'save' });
    }
    return;
  };

  const executeVaultSave = async () => {
    const { name, username, password, host, port, type, initialPath } = vaultEditFields;
    setVaultActionLoading(true);
    try {
      const res = await fetch('/api/vault/create', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, type, host, port, username, password, initialPath })
      });
      if (!vaultSessionCheck(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        setVaultEditDialog(null);
        loadVaultItems(newTerminalType);
      } else {
        alert('Failed: ' + data.message);
      }
    } catch (e) {
      alert('Error: ' + e.message);
    } finally {
      setVaultActionLoading(false);
    }
  };

  // Whether the Tickets button shows: asked again whenever Ajustes closes,
  // which is where osTicket gets set up.
  useEffect(() => {
    if (settingsOpen) return;
    fetch('/api/tickets/status', { headers: { 'Authorization': `Bearer ${getToken()}` } })
      .then(r => r.json()).then(d => setTicketsEnabled(!!(d && d.enabled))).catch(() => {});
  }, [settingsOpen]);

  // Admin: fetch users when settings open
  useEffect(() => {
    if (settingsOpen && isAdmin) {
      fetchAdminUsers();
      // Load system settings (auto-update toggle)
      fetch('/api/system-settings', { headers: { 'Authorization': `Bearer ${getToken()}` } })
        .then(r => r.json())
        .then(d => { if (d.status === 'ok' && d.settings) { setAutoUpdateEnabled(!!d.settings.autoUpdateEnabled); setOpenaiKeySet(!!d.settings.openaiApiKeySet); setReplySuggestions(d.settings.replySuggestions === true); setOsticketUrl(d.settings.osticketMcpUrl || ''); setOsticketKeySet(!!d.settings.osticketMcpKeySet); } })
        .catch(() => {});
    }
  }, [settingsOpen, isAdmin]);

  const fetchAdminUsers = async () => {
    setAdminLoading(true);
    try {
      const res = await fetch('/api/auth/admin/users', { headers: { 'Authorization': `Bearer ${getToken()}` } });
      if (res.ok) setAdminUsers(await res.json());
    } catch (e) {}
    setAdminLoading(false);
  };

  const handleNewTerminal = () => {
    const panelsInActiveWindow = panels.filter(p => (p.windowId || 'w1') === activeWindowId).length;
    if (panelsInActiveWindow >= 8) {
      alert('Maximum 8 panels supported');
      return;
    }
    setNewTerminalType('local');
    setSelectedSshConnection('');
    setSshHost('');
    setSshPort('22');
    setSshUsername('');
    setSshPassword('');
    setSshInitialPath('');
    setSelectedRdpConnection('');
    setRdpHost('');
    setRdpPort('3389');
    setRdpUsername('');
    setRdpPassword('');
    setRdpDomain('');
    setSelectedVncConnection('');
    setVncHost('');
    setVncPort('5900');
    setVncPassword('');
    setSftpHost('');
    setSftpPort('22');
    setSftpUsername('');
    setSftpPassword('');
    setSftpInitialPath('');
    setLocalPasswordCached(false);
    setNewTerminalDialogOpen(true);
  };

  const handleCreateTerminal = () => {
    let termName = `Terminal ${terminalCounter}`;
    let newPanel;

    if (newTerminalType === 'ssh') {
      if (selectedSshConnection) {
        const conn = sshConnections.find(c => c.id === parseInt(selectedSshConnection));
        newPanel = { id: uuidv4(), terminalId: null, name: conn?.name || termName, type: 'ssh', sshConnectionId: parseInt(selectedSshConnection) };
      } else if (sshHost) {
        socket.emit('create-ssh-connection', {
          name: selectedVaultItem?.name || `${sshUsername}@${sshHost}`, host: sshHost, port: parseInt(sshPort) || 22,
          username: sshUsername, authType: 'password', password: sshPassword,
          initialPath: sshInitialPath || null
        });
        socket.once('ssh-connection-created', (conn) => {
          const p = { id: uuidv4(), terminalId: null, name: conn.name, type: 'ssh', sshConnectionId: conn.id, windowId: activeWindowId };
          setTerminalCounter(prev => prev + 1);
          setPanels(prev => [...prev, p]);
          setActivePanel(p.id);
        });
        setNewTerminalDialogOpen(false);
        return;
      } else {
        return;
      }
    } else if (newTerminalType === 'rdp') {
      if (selectedRdpConnection) {
        const conn = rdpConnections.find(c => c.id === parseInt(selectedRdpConnection));
        newPanel = { id: uuidv4(), terminalId: null, name: conn?.name || termName, type: 'rdp', rdpConnectionId: parseInt(selectedRdpConnection), displayMode: 'fit' };
      } else if (rdpHost) {
        socket.emit('create-rdp-connection', {
          name: selectedVaultItem?.name || `${rdpUsername}@${rdpHost}`, host: rdpHost, port: parseInt(rdpPort) || 3389,
          username: rdpUsername, password: rdpPassword, domain: rdpDomain
        });
        socket.once('rdp-connection-created', (conn) => {
          const p = { id: uuidv4(), terminalId: null, name: conn.name, type: 'rdp', rdpConnectionId: conn.id, displayMode: 'fit', windowId: activeWindowId };
          setTerminalCounter(prev => prev + 1);
          setPanels(prev => [...prev, p]);
          setActivePanel(p.id);
        });
        setNewTerminalDialogOpen(false);
        return;
      } else {
        return;
      }
    } else if (newTerminalType === 'vnc') {
      if (selectedVncConnection) {
        const conn = vncConnections.find(c => c.id === parseInt(selectedVncConnection));
        newPanel = { id: uuidv4(), terminalId: null, name: conn?.name || termName, type: 'vnc', vncConnectionId: parseInt(selectedVncConnection) };
      } else if (vncHost) {
        socket.emit('create-vnc-connection', {
          name: selectedVaultItem?.name || `VNC ${vncHost}`, host: vncHost, port: parseInt(vncPort) || 5900, password: vncPassword
        });
        socket.once('vnc-connection-created', (conn) => {
          const p = { id: uuidv4(), terminalId: null, name: conn.name, type: 'vnc', vncConnectionId: conn.id, windowId: activeWindowId };
          setTerminalCounter(prev => prev + 1);
          setPanels(prev => [...prev, p]);
          setActivePanel(p.id);
        });
        setNewTerminalDialogOpen(false);
        return;
      } else {
        return;
      }
    } else if (newTerminalType === 'sftp') {
      if (!sftpHost) return;
      newPanel = {
        id: uuidv4(), terminalId: null,
        name: selectedVaultItem?.name || `${sftpUsername}@${sftpHost}`,
        type: 'sftp',
        sftpConfig: { host: sftpHost, port: parseInt(sftpPort) || 22, username: sftpUsername, password: sftpPassword },
        sftpPath: sftpInitialPath || undefined
      };
    } else {
      newPanel = { id: uuidv4(), terminalId: null, name: termName, type: 'local' };
    }

    setTerminalCounter(prev => prev + 1);
    setPanels(prev => [...prev, { ...newPanel, windowId: activeWindowId }]);
    setActivePanel(newPanel.id);
    setNewTerminalDialogOpen(false);
  };

  const closeInProgressRef = useRef(false);
  const handleClosePanel = (panelId) => {
    // Prevent rapid consecutive closes that saturate the main thread
    if (closeInProgressRef.current) return;
    closeInProgressRef.current = true;

    const panel = panels.find(p => p.id === panelId);

    // Defuse iframe: set src to about:blank to close websocket cleanly
    // Prevents Chrome renderer crashes when closing active terminals.
    try {
      const panelEl = document.querySelector(`[data-panel-id="${panelId}"]`);
      if (panelEl) {
        const iframe = panelEl.querySelector('iframe');
        if (iframe) iframe.src = 'about:blank';
      }
    } catch (e) {}

    if (panel && panel.terminalId && socket) {
      socket.emit('close-terminal', { terminalId: panel.terminalId });
    }

    // Wait longer for iframe cleanup (xterm.js teardown can take >1s)
    setTimeout(() => {
      setPanels(prev => {
        const newPanels = prev.filter(p => p.id !== panelId);
        if (activePanel === panelId && newPanels.length > 0) {
          setActivePanel(newPanels[0].id);
        }
        return newPanels;
      });
      // Release lock after state update
      setTimeout(() => { closeInProgressRef.current = false; }, 400);
    }, 150);
  };


  
  const handleRenamePanel = (panelId) => {
    const panel = [...panels, ...minimizedPanels].find(p => p.id === panelId);
    if (panel) {
      setRenamingPanel(panelId);
      setNewPanelName(panel.name || '');
      setRenameDialogOpen(true);
    }
  };

  const confirmRenamePanel = () => {
    if (renamingPanel && newPanelName.trim()) {
      setPanels(panels.map(p =>
        p.id === renamingPanel ? { ...p, name: newPanelName.trim() } : p
      ));
      setMinimizedPanels(minimizedPanels.map(p =>
        p.id === renamingPanel ? { ...p, name: newPanelName.trim() } : p
      ));
    }
    setRenameDialogOpen(false);
    setRenamingPanel(null);
    setNewPanelName('');
  };

  const handlePanelSettings = (panelId) => {
    const panel = [...panels, ...minimizedPanels].find(p => p.id === panelId);
    if (panel) {
      setSettingsPanel(panelId);
      setSettingsPanelName(panel.name || '');
      setSettingsStartupCommand(panel.startupCommand || '');
      setSettingsPanelType(panel.type || 'local');
      const res = panel.rdpResolution || 'fit';
      setSettingsRdpResolution(res === 'fit' || RDP_PRESETS.includes(res) ? res : 'custom');
      setSettingsRdpCustom(res !== 'fit' && !RDP_PRESETS.includes(res) ? res : '');
      setSettingsRdpDpi(panel.rdpDpi || 96);
      setSettingsDialogOpen(true);
    }
  };

  const confirmPanelSettings = () => {
    if (settingsPanel) {
      const updates = { name: settingsPanelName.trim(), startupCommand: settingsStartupCommand.trim() || undefined };
      if (settingsPanelType === 'rdp') {
        const custom = settingsRdpCustom.trim().toLowerCase().replace(/\s+/g, '').replace('×', 'x');
        const res = settingsRdpResolution === 'custom' ? (/^\d{3,5}x\d{3,5}$/.test(custom) ? custom : 'fit') : settingsRdpResolution;
        updates.rdpResolution = res;
        updates.rdpDpi = Number(settingsRdpDpi) || 96;
      }
      setPanels(panels.map(p => p.id === settingsPanel ? { ...p, ...updates } : p));
      setMinimizedPanels(minimizedPanels.map(p => p.id === settingsPanel ? { ...p, ...updates } : p));
    }
    setSettingsDialogOpen(false);
    setSettingsPanel(null);
  };
  
  const handleMinimizePanel = (panelId) => {
    const panel = panels.find(p => p.id === panelId);
    if (panel) {
      // Agregar a minimizados (prevenir duplicados)
      setMinimizedPanels(prev =>
        prev.some(p => p.id === panelId) ? prev : [...prev, { ...panel, usedAt: usedAt(panel) || undefined }]
      );

      // Remover de paneles activos
      const newPanels = panels.filter(p => p.id !== panelId);
      setPanels(newPanels);

      // Si era el panel activo, seleccionar otro
      if (activePanel === panelId && newPanels.length > 0) {
        setActivePanel(newPanels[0].id);
      }
    }
  };

  const handleRestorePanel = (panel) => {
    // Remover de minimizados
    setMinimizedPanels(prev => prev.filter(p => p.id !== panel.id));

    // Restore to original window if it exists, otherwise to active window
    const targetWindowId = (panel.windowId && windows.some(w => w.id === panel.windowId))
      ? panel.windowId : activeWindowId;

    const restoredPanel = { ...panel, _restoreKey: Date.now(), windowId: targetWindowId };
    setPanels(prev => prev.some(p => p.id === panel.id) ? prev : [...prev, restoredPanel]);

    // Switch to the window where the panel was restored
    if (targetWindowId !== activeWindowId) setActiveWindowId(targetWindowId);
    setActivePanel(panel.id);

    // Force restore-terminal emit for terminals
    if (panel.terminalId && socket) {
      socket.emit('restore-terminal', { terminalId: panel.terminalId, sshConnectionId: panel.sshConnectionId || null });
    }
  };



  const activePanelsCount = panels.filter(p => (p.windowId || 'w1') === activeWindowId).length;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100dvh', maxHeight: '100dvh', overflow: 'hidden' }}>
      <UpdateNotification />
      <CertBanner />
      <AppHeader
        mode="terminal"
        sessionName="Workspace"
        panelCount={activePanelsCount}
        centerContent={!isMobile && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0, maxWidth: '100%' }}>
            {tabsOverflow.canLeft && (
              <Box onClick={() => scrollTabs(-200)} title="Scroll left"
                sx={{
                  flexShrink: 0, px: 0.8, py: 0.5, cursor: 'pointer',
                  color: 'rgba(255,255,255,0.7)', fontSize: 14, userSelect: 'none',
                  '&:hover': { color: '#fff', backgroundColor: 'rgba(255,255,255,0.08)', borderRadius: '4px' }
                }}
              >◀</Box>
            )}
          <Box ref={tabsScrollRef} sx={{
            display: 'flex', alignItems: 'center', gap: '2px', flex: 1, minWidth: 0,
            overflowX: 'auto', overflowY: 'hidden',
            scrollbarWidth: 'none',
            '&::-webkit-scrollbar': { display: 'none' }
          }}>
            {windows.map(win => {
              const isActive = win.id === activeWindowId;
              const winPanels = panels.filter(p => (p.windowId || 'w1') === win.id);
              const panelCount = winPanels.length;
              const isRenaming = renamingWindowId === win.id;
              const isDropTarget = dragOverWindowTab === win.id && draggingPanelForWindow;
              // Has recent activity (within 2s) on any panel of this window?
              const now = Date.now();
              const hasActivity = winPanels.some(p => { const cs = p.terminalId && claudeStatus[p.terminalId]; return cs && (cs.command || (cs.agents && cs.agents.length) || cs.shells); });
              const winBusy = winPanels.some(p => p.terminalId && claudeStatus[p.terminalId] && claudeStatus[p.terminalId].busy && !claudeStatus[p.terminalId].waiting);
              const winWaiting = winPanels.some(p => p.terminalId && claudeStatus[p.terminalId] && claudeStatus[p.terminalId].waiting);
              const winUnseen = winPanels.filter(p => p.terminalId && unseen[p.terminalId]);
              const isTabDragTarget = dragOverTabId === win.id && draggingTabId && draggingTabId !== win.id;
              const isBeingDraggedTab = draggingTabId === win.id;
              return (
                <Box key={win.id}
                  draggable={!isRenaming}
                  onDragStart={(e) => {
                    if (isRenaming) { e.preventDefault(); return; }
                    setDraggingTabId(win.id);
                    e.dataTransfer.effectAllowed = 'move';
                    // Lightweight drag ghost (prevents renderer crashes)
                    try {
                      const g = document.createElement('div');
                      g.textContent = win.name;
                      g.style.cssText = 'position:absolute;top:-1000px;padding:4px 10px;background:#1a1a1a;color:#00ff00;border:1px solid #00ff00;border-radius:4px;font-size:11px;white-space:nowrap;font-family:monospace';
                      document.body.appendChild(g);
                      e.dataTransfer.setDragImage(g, 10, 10);
                      setTimeout(() => { try { document.body.removeChild(g); } catch (_) {} }, 0);
                    } catch (_) {}
                  }}
                  onDragEnd={() => { setDraggingTabId(null); setDragOverTabId(null); }}
                  onClick={() => {
                    if (isRenaming) return;
                    if (isActive) { setRenamingWindowId(win.id); setRenameWindowValue(win.name); }
                    else setActiveWindowId(win.id);
                  }}
                  onDragOver={(e) => {
                    if (draggingPanelForWindow || draggingTabId) {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (draggingTabId && draggingTabId !== win.id) {
                        if (dragOverTabId !== win.id) setDragOverTabId(win.id);
                      } else if (draggingPanelForWindow && dragOverWindowTab !== win.id) {
                        setDragOverWindowTab(win.id);
                      }
                    }
                  }}
                  onDragLeave={() => {
                    if (dragOverWindowTab === win.id) setDragOverWindowTab(null);
                    if (dragOverTabId === win.id) setDragOverTabId(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    // Tab reorder: swap dragged tab with this tab
                    if (draggingTabId && draggingTabId !== win.id) {
                      setWindows(prev => {
                        const arr = [...prev];
                        const fromIdx = arr.findIndex(w => w.id === draggingTabId);
                        const toIdx = arr.findIndex(w => w.id === win.id);
                        if (fromIdx < 0 || toIdx < 0) return prev;
                        const [moved] = arr.splice(fromIdx, 1);
                        arr.splice(toIdx, 0, moved);
                        return arr;
                      });
                      setDraggingTabId(null);
                      setDragOverTabId(null);
                      return;
                    }
                    if (draggingPanelForWindow) movePanelToWindow(draggingPanelForWindow, win.id);
                    setDraggingPanelForWindow(null);
                    setDragOverWindowTab(null);
                  }}
                  title={isActive ? 'Click to rename · drag to reorder' : 'Click to switch · drag to reorder · drop a panel here to move it'}
                  sx={{
                    display: 'flex', alignItems: 'center', gap: 0.5,
                    padding: '2px 10px', borderRadius: '4px',
                    backgroundColor: isDropTarget ? 'rgba(0,255,0,0.3)' :
                      isTabDragTarget ? 'rgba(100,180,255,0.25)' :
                      isActive ? 'rgba(0,255,0,0.15)' : 'transparent',
                    border: isDropTarget ? '1px solid #00ff00' :
                      isTabDragTarget ? '1px dashed #64b4ff' :
                      isActive ? '1px solid #00ff00' : '1px solid transparent',
                    color: isActive ? '#00ff00' : 'rgba(255,255,255,0.7)',
                    cursor: isRenaming ? 'text' : 'pointer',
                    fontSize: '11px', whiteSpace: 'nowrap',
                    opacity: isBeingDraggedTab ? 0.4 : 1,
                    transition: 'background-color 0.1s, opacity 0.1s',
                    '&:hover': !isActive && !isRenaming ? { backgroundColor: 'rgba(255,255,255,0.08)' } : {}
                  }}
                >
                  {isRenaming ? (
                    <input
                      autoFocus value={renameWindowValue}
                      onChange={(e) => setRenameWindowValue(e.target.value)}
                      onBlur={() => {
                        setWindows(ws => ws.map(w => w.id === win.id ? { ...w, name: renameWindowValue.trim() || w.name } : w));
                        setRenamingWindowId(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') e.target.blur();
                        if (e.key === 'Escape') setRenamingWindowId(null);
                      }}
                      style={{ background: '#000', color: '#0f0', border: '1px solid #333', outline: 'none', fontSize: '11px', padding: '1px 4px', width: '80px' }}
                    />
                  ) : (
                    <>
                      {/* Amber: Claude is asking or finished unseen; green: working.
                          Both can hold at once in one window (one pane finished
                          while another works), so each gets its own dot: an amber
                          mark must not hide that something is still running. */}
                      {(winWaiting || winUnseen.length > 0) && (
                        <span style={{
                          width: 7, height: 7, borderRadius: '50%', backgroundColor: '#ffa726',
                          animation: winWaiting ? 'muxpulse 1s ease-in-out infinite' : 'none', marginRight: 2,
                          boxShadow: '0 0 4px #ffa726'
                        }} title={winWaiting ? 'Claude te pregunta algo' : winUnseen.map(p => `${p.name || 'Terminal'} terminó y no lo has visto`).join(' · ')} />
                      )}
                      {(hasActivity || winBusy) && (
                        <span style={{
                          // Only Claude at work pulses. A shell, agent or program left
                          // running in the background (a browser Claude opened days ago)
                          // gets a steady, dimmer dot so it does not read as "working".
                          width: 6, height: 6, borderRadius: '50%', backgroundColor: winBusy ? '#00ff00' : '#2e7d32',
                          animation: winBusy ? 'muxpulse 1s ease-in-out infinite' : 'none', marginRight: 2
                        }} title={winBusy ? 'Claude está trabajando' : 'Claude está quieto; queda algo corriendo en segundo plano (un shell, agentes o un programa)'} />
                      )}
                      <style>{`@keyframes muxpulse { 0%,100% { opacity: 1; } 50% { opacity: 0.3; } }`}</style>
                      <span style={winUnseen.length > 0 && !isActive ? { color: '#ffa726' } : undefined}>{win.name}</span>
                      {windows.length > 1 && (
                        <span onClick={(e) => {
                          e.stopPropagation();
                          if (panelCount > 0 && !confirm(`Close ${win.name} with ${panelCount} panel(s)? Panels will move to first window.`)) return;
                          const fallback = windows.find(w => w.id !== win.id).id;
                          setPanels(prev => prev.map(p => p.windowId === win.id ? { ...p, windowId: fallback } : p));
                          setMinimizedPanels(prev => prev.map(p => p.windowId === win.id ? { ...p, windowId: fallback } : p));
                          const remaining = windows.filter(w => w.id !== win.id);
                          setWindows(remaining);
                          if (activeWindowId === win.id) setActiveWindowId(remaining[0].id);
                        }}
                        style={{ marginLeft: 6, cursor: 'pointer', fontSize: '10px', opacity: 0.6 }}
                        title="Close window"
                        >✕</span>
                      )}
                    </>
                  )}
                </Box>
              );
            })}
          </Box>
          {tabsOverflow.canRight && (
            <Box onClick={() => scrollTabs(200)} title="Scroll right"
              sx={{
                flexShrink: 0, px: 0.8, py: 0.5, cursor: 'pointer',
                color: 'rgba(255,255,255,0.7)', fontSize: 14, userSelect: 'none',
                '&:hover': { color: '#fff', backgroundColor: 'rgba(255,255,255,0.08)', borderRadius: '4px' }
              }}
            >▶</Box>
          )}
          <Box onClick={() => {
            const newId = 'w' + Date.now();
            setWindows(ws => [...ws, { id: newId, name: `Window ${ws.length + 1}` }]);
            setActiveWindowId(newId);
          }}
          onDragOver={(e) => {
            if (!draggingPanelForWindow) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (!dragOverNewWindow) setDragOverNewWindow(true);
          }}
          onDragLeave={() => setDragOverNewWindow(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOverNewWindow(false);
            const panelId = draggingPanelForWindow;
            setDraggingPanelForWindow(null);
            setDragOverWindowTab(null);
            if (!panelId) return;
            const moving = panels.find(p => p.id === panelId) || minimizedPanels.find(p => p.id === panelId);
            const newId = 'w' + Date.now();
            setWindows(ws => [...ws, { id: newId, name: (moving && moving.name) || `Window ${ws.length + 1}` }]);
            movePanelToWindow(panelId, newId);
          }}
          title={draggingPanelForWindow ? 'Drop here to move the panel to a new window' : 'New window · drop a panel here to move it to a new window'}
          sx={{
            flexShrink: 0,
            padding: '2px 10px', cursor: 'pointer', fontSize: '14px', borderRadius: '4px',
            color: dragOverNewWindow ? '#00ff00' : 'rgba(255,255,255,0.5)',
            backgroundColor: dragOverNewWindow ? 'rgba(0,255,0,0.3)' : 'transparent',
            border: dragOverNewWindow ? '1px solid #00ff00' : draggingPanelForWindow ? '1px dashed rgba(0,255,0,0.5)' : '1px solid transparent',
            '&:hover': { color: '#00ff00', backgroundColor: 'rgba(0,255,0,0.08)' }
          }}
          >+</Box>
          </Box>
        )}
        onLogout={() => { logout(); navigate('/login'); }}
        rightContent={
          <>
            {!isMobile ? (
                <Button
                  color="inherit"
                  size="small"
                  startIcon={<AddIcon />}
                  onClick={handleNewTerminal}
                  disabled={activePanelsCount >= 8}
                  title={activePanelsCount >= 8 ? 'Maximum 8 panels' : 'New terminal'}
                  sx={{ mr: 1, opacity: activePanelsCount >= 8 ? 0.4 : 1 }}
                >
                  Terminal
                </Button>
              ) : (
                <IconButton
                  color="inherit"
                  size="small"
                  onClick={handleNewTerminal}
                  disabled={activePanelsCount >= 8}
                  sx={{ ml: 1, opacity: activePanelsCount >= 8 ? 0.4 : 1 }}
                >
                  <AddIcon />
                </IconButton>
              )}

            {ticketsEnabled && (
              <IconButton
                color="inherit"
                size="small"
                onClick={() => { setTrayOpen(false); setTicketsOpen(v => !v); }}
                sx={{ ml: 1, position: 'relative', color: ticketsOpen ? '#8ab4f8' : 'inherit' }}
                title={newTickets.count ? `Tickets abiertos de osTicket: ${newTickets.count} nuevo${newTickets.count > 1 ? 's' : ''}` : 'Tickets abiertos de osTicket'}
              >
                <TicketIcon sx={{ fontSize: 18 }} />
                {newTickets.count > 0 && (
                  <Box sx={{
                    position: 'absolute', top: 0, right: 0, minWidth: 16, height: 16, px: '4px', borderRadius: 8,
                    backgroundColor: '#8ab4f8', color: '#000', fontSize: 10, fontWeight: 700, lineHeight: '16px', textAlign: 'center'
                  }}>{newTickets.count}</Box>
                )}
              </IconButton>
            )}

            <IconButton
              color="inherit"
              size="small"
              onClick={() => { setTicketsOpen(false); setTrayOpen(v => !v); }}
              sx={{ ml: 1, position: 'relative', color: trayOpen ? '#ffa726' : 'inherit' }}
              title="Actividad de las sesiones Claude"
            >
              <InboxIcon sx={{ fontSize: 18 }} />
              {(activity.unseenCount > 0 || activity.pending.length > 0) && (
                <Box sx={{
                  position: 'absolute', top: 0, right: 0, minWidth: 16, height: 16, px: '4px', borderRadius: 8,
                  backgroundColor: activity.pending.length ? '#ffa726' : '#2e8b45', color: '#000',
                  fontSize: 10, fontWeight: 700, lineHeight: '16px', textAlign: 'center'
                }}>{activity.pending.length || activity.unseenCount}</Box>
              )}
            </IconButton>

            <IconButton
              color="inherit"
              size="small"
              onClick={toggleNotify}
              sx={{ ml: 1, color: notifyPref ? '#ffa726' : 'inherit', opacity: notifyPref ? 1 : 0.6 }}
              title={notifyPref ? 'Avisos activados: suena y notifica cuando un Claude termina o pregunta' : 'Avisos desactivados: activar para enterarte cuando un Claude termina'}
            >
              {notifyPref ? <BellOnIcon sx={{ fontSize: 18 }} /> : <BellOffIcon sx={{ fontSize: 18 }} />}
            </IconButton>

            {/* Vault status + Settings */}
            <IconButton
              color="inherit"
              size="small"
              onClick={() => setSettingsOpen(true)}
              sx={{ ml: 1 }}
              title={vaultLoggedIn ? 'Vault connected' : 'Settings'}
            >
              <Typography sx={{ fontSize: '16px' }}>{vaultLoggedIn ? '🔐' : '⚙️'}</Typography>
            </IconButton>
          </>
        }
      />

      <Box sx={{
        flex: 1,
        overflow: 'hidden',
        minHeight: 0,
        position: 'relative'
      }}>
         <TicketsPanel
           open={ticketsOpen && ticketsEnabled}
           onClose={() => setTicketsOpen(false)}
           getToken={getToken}
           targets={ticketTargets}
           activeTerminalId={(panels.find(p => p.id === activePanel) || {}).terminalId}
           onGoTo={goToTerminal}
           isMobile={isMobile}
           seenBefore={newTickets.seen}
           onSeen={newTickets.markSeen}
         />
         <ActivityTray
           open={trayOpen}
           onClose={() => setTrayOpen(false)}
           events={activity.events}
           pending={activity.pending}
           unseenCount={activity.unseenCount}
           nameOf={terminalName}
           whereOf={terminalWhere}
           onGoTo={goToTerminal}
           markSeen={activity.markSeen}
           markAllSeen={activity.markAllSeen}
           isMobile={isMobile}
         />
         {/* Every window stays mounted; only the active one is shown. Switching
             used to unmount the panes you left and remount them on return,
             so each terminal reloaded and reconnected (2-3 s) and fought
             over the cursor while doing so. Hidden windows keep their size
             so their terminals stay correctly fitted. */}
         {panels.length > 0 ? windows.map(win => {
           if (!panels.some(p => (p.windowId || 'w1') === win.id)) return null;
           const shown = win.id === activeWindowId;
           // A phone shows one pane at a time and gains nothing from keeping
           // the other windows alive; worse, every hidden terminal it holds
           // is another tmux client whose size competes with the one on
           // screen. Mount only what it shows.
           if (isMobile && !shown) return null;
           return (
             <Box key={`win-${win.id}`} sx={{
               position: 'absolute', inset: 0,
               visibility: shown ? 'visible' : 'hidden',
               pointerEvents: shown ? 'auto' : 'none',
               zIndex: shown ? 1 : 0
             }}>
           <PanelManager
             key={`panel-manager-${win.id}`}
             windowId={win.id}
             onPanelDragStart={(id) => setDraggingPanelForWindow(id)}
             onPanelDragEnd={() => { setDraggingPanelForWindow(null); setDragOverWindowTab(null); }}
             panels={panels.filter(p => (p.windowId || 'w1') === win.id)}
             activePanel={activePanel}
             ready={wsReady}
             claudeStatus={claudeStatus}
             unseen={unseen}
             voiceNav={voiceNav}
                  onPanelSelect={setActivePanel}
                  onPanelClose={handleClosePanel}
                  onRenamePanel={handleRenamePanel}
                  onPanelSettings={handlePanelSettings}
                  onMinimizePanel={handleMinimizePanel}
                  onReorderPanels={(fromId, toId) => {
                    setPanels(prev => {
                      const arr = [...prev];
                      const fromIdx = arr.findIndex(p => p.id === fromId);
                      const toIdx = arr.findIndex(p => p.id === toId);
                      if (fromIdx < 0 || toIdx < 0) return prev;
                      [arr[fromIdx], arr[toIdx]] = [arr[toIdx], arr[fromIdx]];
                      return arr;
                    });
                  }}
                  onPanelChatView={(panelId, enabled) => {
                    // Stored on the panel so it rides along to the workspace
                    // layout and survives reloads and restarts.
                    setPanels(prev => prev.map(p =>
                      p.id === panelId ? { ...p, chatView: enabled } : p
                    ));
                  }}
                  onSftpPathChange={(panelId, newPath) => {
                    setPanels(prev => prev.map(p =>
                      p.id === panelId ? { ...p, sftpPath: newPath } : p
                    ));
                  }}
                  onTerminalCreated={(panelId, newTerminalId) => {
                    setPanels(prev => prev.map(p =>
                      p.id === panelId ? { ...p, terminalId: newTerminalId } : p
                    ));
                  }}
                />
             </Box>
           );
         }) : null}
      </Box>

      {/* Mobile bottom bars - fixed */}
      {isMobile && !voiceShown && (
        <Box
          sx={{
            flexShrink: 0,
            paddingBottom: 'env(safe-area-inset-bottom, 0px)',
            backgroundColor: '#111'
          }}
        >
          {/* Special keys toolbar - adapts to panel type */}
          <SpecialKeysToolbar
            panelType={(() => { const ap = panels.find(p => p.id === activePanel); return ap ? ap.type || 'local' : 'local'; })()}
            onKeyPress={(seq) => {
              if (socket && activePanel) {
                const panel = panels.find(p => p.id === activePanel);
                if (panel && panel.terminalId) {
                  if (seq === 'scroll-up' || seq === 'scroll-down') {
                    socket.emit('terminal-scroll', { terminalId: panel.terminalId, direction: seq === 'scroll-up' ? 'up' : 'down' });
                  } else {
                    socket.emit('send-keys', { terminalId: panel.terminalId, keys: seq });
                  }
                }
              }
            }}
            onGuacKey={(keysym, mods) => {
              const guacClient = document.querySelector(`[data-panel-id="${activePanel}"]`)?.__guacClient;
              if (!guacClient) return;
              mods.forEach(m => guacClient.sendKeyEvent(1, m));
              guacClient.sendKeyEvent(1, keysym);
              guacClient.sendKeyEvent(0, keysym);
              mods.forEach(m => guacClient.sendKeyEvent(0, m));
            }}
            onToggleKeyboard={() => {
              const textarea = document.querySelector(`[data-panel-id="${activePanel}"] textarea`);
              if (textarea) {
                if (document.activeElement === textarea) textarea.blur();
                else textarea.focus();
              }
            }}
            isVisible={true}
          />
          {/* Spacer for mobile pill indicator */}
          {isMobile && (panels.length + minimizedPanels.length) > 1 && (
            <div style={{ height: 20 }} />
          )}
          {/* Panel dots (desktop only, mobile uses pill) */}
          {!isMobile && panels.length > 1 && (
            <div style={{ display: 'flex', alignItems: 'center', height: 28, borderTop: '1px solid #222', padding: '0 8px' }}>
              <div style={{ display: 'flex', gap: 6, flex: 1, justifyContent: 'center' }}>
                {panels.map(function(panel) {
                  return (
                    <div key={'dot-' + panel.id}
                      onClick={function() { setActivePanel(panel.id); }}
                      style={{
                        width: panel.id === activePanel ? 16 : 6, height: 6, borderRadius: 3,
                        backgroundColor: panel.id === activePanel ? '#00ff00' : '#444',
                        cursor: 'pointer', transition: 'all 0.2s'
                      }}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </Box>
      )}

      {/* Phone: pill with the current window's panes; tap opens the list. */}
      {isMobile && !voiceShown && (panels.length + minimizedPanels.length) > 1 && !mobilePanelListOpen ? (() => {
        const here = panels.filter(p => (p.windowId || 'w1') === activeWindowId);
        const winName = windows.length > 1 ? ((windows.find(w => w.id === activeWindowId) || {}).name || '') : '';
        return (
          <div onClick={() => setMobilePanelListOpen(true)}
            style={{ position: 'fixed', bottom: 2, left: '50%', transform: 'translateX(-50%)',
              height: 16, padding: '0 10px', borderRadius: 8, maxWidth: '80vw',
              backgroundColor: 'rgba(30,30,30,0.9)', display: 'flex', alignItems: 'center', justifyContent: 'center',
              gap: 5, zIndex: 1000, cursor: 'pointer' }}>
            {winName ? (
              <span style={{ fontSize: 9, color: '#9c9', textTransform: 'uppercase', letterSpacing: 0.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '45vw', marginRight: 2 }}>{winName}</span>
            ) : null}
            {here.map(p => (
              <div key={'pill-' + p.id} style={{
                width: p.id === activePanel ? 10 : 4, height: 4, borderRadius: 2, flexShrink: 0,
                backgroundColor: p.id === activePanel ? '#00ff00' : '#555', transition: 'all 0.2s'
              }} />
            ))}
          </div>
        );
      })() : null}

      {/* Phone: every pane, grouped by window like the desktop sidebar. */}
      {isMobile && mobilePanelListOpen ? (() => {
        const close = () => { setMobilePanelListOpen(false); setMobileFilter(''); };
        const f = mobileFilter.trim().toLowerCase();
        const match = (p) => !f || (p.name || '').toLowerCase().includes(f);
        // A minimized pane whose window is gone comes back to the current one.
        const winOf = (p) => {
          const wid = p.windowId || 'w1';
          return windows.some(w => w.id === wid) ? wid : activeWindowId;
        };
        // Filtering looks through all of them alike. An open pane also stays
        // in its window; a minimized one is only listed once.
        const recents = f ? [] : recentPanes(panels, minimizedPanels, activePanel, needsYou);
        const onTop = new Set(recents.filter(r => r.minimized).map(r => r.panel.id));
        const { recent, rest } = splitMinimized(minimizedPanels, needsYou);
        const others = [...recent, ...rest].filter(p => !onTop.has(p.id));
        // The current window first, the rest in tab order.
        const ordered = [...windows.filter(w => w.id === activeWindowId), ...windows.filter(w => w.id !== activeWindowId)];
        const groups = ordered.map(win => {
          const all = panels.filter(p => winOf(p) === win.id);
          const allMin = others.filter(p => winOf(p) === win.id);
          return { win, active: all.filter(match), minimized: allMin.filter(match), total: all.length + allMin.length };
        }).filter(g => g.active.length + g.minimized.length > 0);
        const showHeaders = windows.length > 1;
        const dotFor = (p) => {
          const cs = p.terminalId && claudeStatus[p.terminalId];
          if ((cs && cs.waiting) || (p.terminalId && unseen[p.terminalId])) return '#ffa726';
          if (cs && cs.busy) return '#00ff00';
          return null;
        };
        const icon = (p) => p.type === 'rdp' || p.type === 'vnc' ? '🖥️' : p.type === 'sftp' ? '📁' : '⬛';
        const row = (panel, minimized, line) => {
          const isActive = !minimized && panel.id === activePanel;
          const dot = dotFor(panel);
          return (
            <div key={(minimized ? 'mpm-' : 'mp-') + panel.id}
              onClick={() => {
                if (minimized) handleRestorePanel(panel);
                else {
                  const wid = panel.windowId || 'w1';
                  if (wid !== activeWindowId) setActiveWindowId(wid);
                  setActivePanel(panel.id);
                }
                close();
              }}
              style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 16px 8px ' + (showHeaders ? 24 : 16) + 'px',
                opacity: minimized && !line ? 0.6 : 1,
                backgroundColor: isActive ? 'rgba(0,255,0,0.08)' : 'transparent',
                borderLeft: isActive ? '3px solid #00ff00' : '3px solid transparent' }}>
              <span style={{ fontSize: 16 }}>{icon(panel)}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, color: isActive ? '#00ff00' : minimized && !line ? '#888' : '#ccc', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{panel.name || 'Terminal'}</div>
                <div style={{ fontSize: 10, color: '#555' }}>
                  {line ? <span style={{ color: needsYou(panel) ? '#ffa726' : '#888' }}>{line}</span> : (panel.type || 'local') === 'local' ? 'TERMINAL' : (panel.type || '').toUpperCase()}
                  {minimized && !line ? ' · minimizado' : ''}
                </div>
              </div>
              {dot ? <span style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dot, flexShrink: 0 }} /> : null}
            </div>
          );
        };
        return (
          <div>
            <div onClick={close}
              style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 999 }} />
            <div style={{ position: 'fixed', bottom: 0, left: 0, right: 0, maxHeight: '70vh', backgroundColor: '#1a1a1a',
              borderTop: '2px solid #00ff00', borderRadius: '16px 16px 0 0', overflow: 'auto', zIndex: 1001, padding: '12px 0' }}>
              <div style={{ padding: '0 16px 8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 12, color: '#666', textTransform: 'uppercase', letterSpacing: 1 }}>Terminales</span>
                <span style={{ fontSize: 10, color: '#444' }}>
                  {panels.length} {panels.length === 1 ? 'activo' : 'activos'}
                  {minimizedPanels.length ? ' · ' + minimizedPanels.length + (minimizedPanels.length === 1 ? ' minimizado' : ' minimizados') : ''}
                </span>
              </div>
              <div style={{ padding: '0 12px 8px' }}>
                <input
                  type="text"
                  placeholder="Filtrar…"
                  value={mobileFilter}
                  onChange={(e) => setMobileFilter(e.target.value)}
                  style={{
                    width: '100%', padding: '8px 12px', backgroundColor: 'rgba(255,255,255,0.06)',
                    border: '1px solid #333', borderRadius: 6, color: '#ccc', fontSize: 13,
                    outline: 'none', fontFamily: 'inherit', boxSizing: 'border-box'
                  }}
                />
              </div>
              {recents.length > 0 ? (
                <div data-recents style={{ marginBottom: 4 }}>
                  <div style={{ padding: '4px 16px', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: '#888' }}>Usados recientemente</div>
                  {recents.map(({ panel: p, minimized: m }) => row(p, m, [recentLine(p), m ? 'minimizado' : ''].filter(Boolean).join(' · ')))}
                </div>
              ) : null}
              {groups.length === 0 && recents.length === 0 ? (
                <div style={{ padding: '12px 16px', fontSize: 12, color: '#555', textAlign: 'center' }}>Nada coincide con «{mobileFilter}»</div>
              ) : groups.map(g => {
                const isWinActive = g.win.id === activeWindowId;
                return (
                  <div key={'mg-' + g.win.id} style={{ marginBottom: 4 }}>
                    {showHeaders ? (
                      <div onClick={() => { setActiveWindowId(g.win.id); close(); }}
                        style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 16px 4px',
                          borderTop: '1px solid #262626', cursor: 'pointer' }}>
                        <span style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, fontWeight: isWinActive ? 700 : 400,
                          color: isWinActive ? '#00ff00' : '#888', flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {g.win.name}
                        </span>
                        {isWinActive ? <span style={{ fontSize: 9, color: '#6a6' }}>actual</span> : null}
                        <span style={{ fontSize: 10, color: '#555' }}>{g.total}</span>
                      </div>
                    ) : null}
                    {g.active.map(p => row(p, false))}
                    {g.minimized.map(p => row(p, true))}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })() : null}

      {/* Sidebar colapsable izquierdo - navegación de terminales */}
      {!isMobile && (panels.length + minimizedPanels.length) > 1 && (() => {
        const winName = (wid) => {
          const w = windows.find(x => x.id === (wid || 'w1'));
          return w ? w.name : 'Window 1';
        };
        const winShort = (wid) => {
          const w = windows.find(x => x.id === (wid || 'w1'));
          if (!w) return 'W1';
          // Build short badge from window name: "Window 2" → "W2", "Proyecto A" → "PA", "Work" → "Wo"
          const words = w.name.trim().split(/\s+/);
          if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
          const match = w.name.match(/(\D*)(\d+)/);
          if (match) return (match[1][0] || 'W').toUpperCase() + match[2];
          return w.name.slice(0, 2).toUpperCase();
        };
        const minSplit = splitMinimized(minimizedPanels, needsYou);
        const allPanels = [
          ...panels.map((p, i) => ({
            ...p, status: 'active',
            displayName: p.name || `Terminal ${i + 1}`,
            windowShort: winShort(p.windowId),
            windowFullName: winName(p.windowId),
            usage: usage.terminals[p.terminalId] || null
          })),
          ...[...minSplit.recent, ...minSplit.rest].map(p => ({
            ...p, status: 'minimized',
            displayName: p.name || 'Terminal',
            windowShort: winShort(p.windowId),
            windowFullName: winName(p.windowId),
            usage: usage.terminals[p.terminalId] || null
          }))
        ];
        const isIdle = (p) => !!(p.usage && p.usage.idleSec >= IDLE_SEC);
        const idlePanels = allPanels.filter(isIdle);
        const idleMB = idlePanels.reduce((a, p) => a + p.usage.rssMB, 0);
        let filtered = sidebarFilter
          ? allPanels.filter(p => p.displayName.toLowerCase().includes(sidebarFilter.toLowerCase()))
          : allPanels;
        if (sidebarIdleOnly) filtered = filtered.filter(isIdle);
        const mem = usage.mem;
        const memTight = !!(mem && mem.totalMB && mem.availableMB / mem.totalMB < 0.1);
        const usageLine = (p) => p.usage
          ? `${fmtIdle(p.usage.idleSec)} · ${fmtMB(p.usage.rssMB)}`
          : null;
        const filteredActive = filtered.filter(p => p.status === 'active');
        // On top only in the plain list: a filter looks through all alike.
        const recentIds = new Set(sidebarFilter || sidebarIdleOnly ? [] : minSplit.recent.map(p => p.id));
        const sidebarRecents = filtered.filter(p => p.status === 'minimized' && recentIds.has(p.id));
        const filteredMinimized = filtered.filter(p => p.status === 'minimized' && !recentIds.has(p.id));

        return (
          <>
            {/* Indicador visual - pestaña visible cuando cerrado */}
            {!sidebarOpen && (
              <Box
                onMouseEnter={() => {
                  clearTimeout(sidebarTimeoutRef.current);
                  setSidebarOpen(true);
                }}
                onClick={() => setSidebarOpen(true)}
                sx={{
                  position: 'fixed',
                  top: '50%',
                  left: 0,
                  transform: 'translateY(-50%)',
                  width: '14px',
                  height: '48px',
                  backgroundColor: 'rgba(30, 30, 30, 0.9)',
                  borderRadius: '0 6px 6px 0',
                  border: '1px solid #333',
                  borderLeft: 'none',
                  zIndex: 1001,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  transition: 'all 0.15s ease',
                  '&:hover': {
                    width: '18px',
                    backgroundColor: 'rgba(0, 255, 0, 0.15)',
                    borderColor: '#00ff00',
                    '& .tab-indicator': { backgroundColor: '#00ff00' }
                  }
                }}
              >
                <Box
                  className="tab-indicator"
                  sx={{
                    width: '3px',
                    height: '20px',
                    backgroundColor: '#555',
                    borderRadius: '2px',
                    transition: 'background-color 0.15s ease'
                  }}
                />
              </Box>
            )}

            {/* Zona de activación - franja invisible en el borde izquierdo.
                Solo existe con el sidebar cerrado: su z-index es mayor que el
                del panel, así que dejarla montada lo tapaba por la izquierda y
                al salir por ese borde cancelaba el cierre, dejándolo pegado. */}
            {!sidebarOpen && (
              <Box
                onMouseEnter={() => {
                  clearTimeout(sidebarTimeoutRef.current);
                  setSidebarOpen(true);
                }}
                sx={{
                  position: 'fixed',
                  top: 64,
                  left: 0,
                  bottom: 0,
                  width: '6px',
                  zIndex: 1002,
                  cursor: 'pointer'
                }}
              />
            )}

            {/* Sidebar expandido - altura auto, centrado vertical */}
            {sidebarOpen && (
              <Box
                ref={sidebarBoxRef}
                onMouseEnter={() => {
                  clearTimeout(sidebarTimeoutRef.current);
                  sidebarTimeoutRef.current = null;
                }}
                onMouseLeave={() => {
                  // Re-arm instead of giving up: bailing out once meant that
                  // focusing the filter and then clicking elsewhere left the
                  // sidebar open with nothing scheduled to close it.
                  const scheduleClose = () => {
                    sidebarTimeoutRef.current = setTimeout(() => {
                      sidebarTimeoutRef.current = null;
                      if (sidebarFilterRef.current && sidebarFilterRef.current === document.activeElement) {
                        scheduleClose();
                        return;
                      }
                      setSidebarOpen(false);
                      setSidebarFilter('');
                    }, 400);
                  };
                  clearTimeout(sidebarTimeoutRef.current);
                  scheduleClose();
                }}
                sx={{
                  position: 'fixed',
                  top: '50%',
                  left: 0,
                  transform: 'translateY(-50%)',
                  width: '220px',
                  maxHeight: 'calc(100vh - 100px)',
                  backgroundColor: 'rgba(18, 18, 18, 0.97)',
                  backdropFilter: 'blur(16px)',
                  border: '1px solid #333',
                  borderLeft: 'none',
                  borderRadius: '0 10px 10px 0',
                  boxShadow: '4px 0 24px rgba(0, 0, 0, 0.5)',
                  zIndex: 1000,
                  display: 'flex',
                  flexDirection: 'column',
                  animation: 'slideIn 0.15s ease-out',
                  '@keyframes slideIn': {
                    from: { opacity: 0, transform: 'translateY(-50%) translateX(-10px)' },
                    to: { opacity: 1, transform: 'translateY(-50%) translateX(0)' }
                  }
                }}
              >
                {/* Header con título y atajo */}
                <Box sx={{ padding: '10px 12px 6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Typography variant="caption" sx={{ color: '#666', fontSize: '10px', textTransform: 'uppercase', letterSpacing: '1px' }}>
                    Terminals
                  </Typography>
                  <Typography variant="caption" sx={{ color: '#444', fontSize: '9px', fontFamily: 'monospace' }}>
                    Ctrl+B
                  </Typography>
                </Box>

                {/* Which terminals are idle and what they hold. Only spoken
                    when there is something to do about it. */}
                {(idlePanels.length > 0 || memTight) && (
                  <Box
                    onClick={() => idlePanels.length > 0 && setSidebarIdleOnly(v => !v)}
                    title={idlePanels.length > 0 ? (sidebarIdleOnly ? 'Mostrar todos' : 'Mostrar solo los que llevan más de un día sin uso') : undefined}
                    sx={{
                      mx: '8px', mb: '8px', px: '8px', py: '5px', borderRadius: '4px',
                      cursor: idlePanels.length > 0 ? 'pointer' : 'default',
                      fontSize: '10px', lineHeight: 1.35,
                      color: memTight ? '#ffa726' : '#8a8a8a',
                      backgroundColor: sidebarIdleOnly ? 'rgba(255,167,38,0.16)' : 'rgba(255,255,255,0.05)',
                      border: `1px solid ${sidebarIdleOnly ? '#ffa726' : '#2a2a2a'}`
                    }}
                  >
                    {idlePanels.length > 0 && (
                      <div>{idlePanels.length} sin uso hace más de 1 día · {fmtMB(idleMB)}</div>
                    )}
                    {mem && (
                      <div style={{ color: memTight ? '#ffa726' : '#555' }}>
                        RAM libre {fmtMB(mem.availableMB)} de {fmtMB(mem.totalMB)}
                      </div>
                    )}
                  </Box>
                )}

                {/* Buscador */}
                <Box sx={{ padding: '0 8px 8px' }}>
                  <input
                    ref={sidebarFilterRef}
                    type="text"
                    placeholder="Filter..."
                    value={sidebarFilter}
                    onChange={(e) => setSidebarFilter(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && filtered.length === 1) {
                        const item = filtered[0];
                        if (item.status === 'active') {
                          setActivePanel(item.id);
                        } else {
                          handleRestorePanel(item);
                        }
                        setSidebarOpen(false);
                        setSidebarFilter('');
                      }
                      if (e.key === 'Escape') {
                        setSidebarOpen(false);
                        setSidebarFilter('');
                      }
                      e.stopPropagation();
                    }}
                    style={{
                      width: '100%',
                      padding: '5px 8px',
                      backgroundColor: 'rgba(255, 255, 255, 0.06)',
                      border: '1px solid #333',
                      borderRadius: '4px',
                      color: '#ccc',
                      fontSize: '11px',
                      outline: 'none',
                      fontFamily: 'inherit',
                      boxSizing: 'border-box'
                    }}
                  />
                </Box>

                {/* Lista de paneles */}
                <Box sx={{
                  overflowY: 'auto',
                  padding: '2px 0',
                  '&::-webkit-scrollbar': { width: '3px' },
                  '&::-webkit-scrollbar-thumb': { backgroundColor: '#444', borderRadius: '3px' }
                }}>
                  {sidebarRecents.length > 0 && (
                    <Box data-recents sx={{ pb: '6px', mb: '4px', borderBottom: '1px solid #262626' }}>
                      <Typography variant="caption" sx={{ display: 'block', px: '10px', pt: '4px', pb: '2px', color: '#777', fontSize: '9px', textTransform: 'uppercase', letterSpacing: '1px' }}>
                        Minimizados recientes
                      </Typography>
                      {sidebarRecents.map(panel => (
                        <Box
                          key={`sidebar-recent-${panel.id}`}
                          onClick={() => { handleRestorePanel(minimizedPanels.find(p => p.id === panel.id)); setSidebarOpen(false); setSidebarFilter(''); }}
                          sx={{
                            display: 'flex', alignItems: 'center', gap: '8px', padding: '5px 12px', cursor: 'pointer',
                            '&:hover': { backgroundColor: 'rgba(255,255,255,0.06)', '& .sidebar-minimize': { opacity: 1 } }
                          }}
                        >
                          <DotIcon sx={{ fontSize: 7, color: needsYou(panel) ? '#ffa726' : '#666' }} />
                          <Typography variant="caption" sx={{ flex: 1, minWidth: 0, fontSize: '11.5px', color: '#ccc', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={panel.displayName}>
                            {panel.displayName}
                            <Box component="span" sx={{ display: 'block', fontSize: '9px', color: needsYou(panel) ? '#ffa726' : '#777', lineHeight: 1.2, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {recentLine(panel)}
                            </Box>
                          </Typography>
                          <RestoreIcon sx={{ fontSize: 10, color: '#777' }} />
                          <IconButton
                            className="sidebar-minimize" size="small" title="Cerrar terminal"
                            onClick={(e) => { e.stopPropagation(); if (confirmClose(panel)) closeMinimizedPanel(panel); }}
                            sx={{ opacity: 0, padding: '2px', color: '#666', transition: 'opacity 0.1s', '&:hover': { color: '#ff6b6b' } }}
                          >
                            <CloseIcon sx={{ fontSize: 12 }} />
                          </IconButton>
                        </Box>
                      ))}
                    </Box>
                  )}
                  {/* Actives — grouped by window */}
                  {(() => {
                    // Group panels by window
                    const grouped = {};
                    for (const p of filteredActive) {
                      const wid = p.windowId || 'w1';
                      if (!grouped[wid]) grouped[wid] = [];
                      grouped[wid].push(p);
                    }
                    // A window whose panes are all minimized still gets its
                    // group, or those panes would vanish from the list.
                    for (const p of filteredMinimized) {
                      const wid = p.windowId || 'w1';
                      if (!grouped[wid]) grouped[wid] = [];
                    }
                    // Sort windows by their natural order
                    const winOrder = windows.map(w => w.id);
                    const sortedWids = Object.keys(grouped).sort((a, b) => {
                      const ai = winOrder.indexOf(a), bi = winOrder.indexOf(b);
                      return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
                    });
                    const showHeaders = sortedWids.length > 1 && !sidebarFilter;
                    return sortedWids.map(wid => {
                      const wPanels = grouped[wid];
                      const winObj = windows.find(w => w.id === wid);
                      const winLabel = winObj ? winObj.name : 'Window';
                      return (
                        <React.Fragment key={`grp-${wid}`}>
                          {showHeaders && (
                            <Box sx={{ px: '10px', pt: '6px', pb: '2px' }}>
                              <Typography variant="caption" sx={{ color: '#555', fontSize: '9px', textTransform: 'uppercase', letterSpacing: '1px' }}>
                                {winLabel}
                              </Typography>
                            </Box>
                          )}
                          {wPanels.map(panel => (
                    <Box
                      key={`sidebar-active-${panel.id}`}
                      draggable
                      onDragStart={(e) => {
                        setDragPanelId(panel.id);
                        setDraggingPanelForWindow(panel.id);
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onDragOver={(e) => {
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                        if (dragPanelId && panel.id !== dragPanelId) setDragOverPanelId(panel.id);
                      }}
                      onDragLeave={() => { if (dragOverPanelId === panel.id) setDragOverPanelId(null); }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (dragPanelId && dragPanelId !== panel.id) {
                          setPanels(prev => {
                            const arr = [...prev];
                            const fromIdx = arr.findIndex(p => p.id === dragPanelId);
                            const toIdx = arr.findIndex(p => p.id === panel.id);
                            if (fromIdx < 0 || toIdx < 0) return prev;
                            [arr[fromIdx], arr[toIdx]] = [arr[toIdx], arr[fromIdx]];
                            return arr;
                          });
                        }
                        setDragPanelId(null);
                        setDragOverPanelId(null);
                        setDraggingPanelForWindow(null);
                      }}
                      onDragEnd={() => { setDragPanelId(null); setDragOverPanelId(null); setDraggingPanelForWindow(null); setDragOverWindowTab(null); }}
                      onClick={() => {
                        const panelWin = panel.windowId || 'w1';
                        if (panelWin !== activeWindowId) setActiveWindowId(panelWin);
                        setActivePanel(panel.id);
                        setSidebarOpen(false);
                        setSidebarFilter('');
                      }}
                      sx={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        padding: '7px 12px',
                        cursor: dragPanelId ? 'grabbing' : 'pointer',
                        backgroundColor: dragOverPanelId === panel.id ? 'rgba(0, 255, 0, 0.15)' :
                          panel.id === activePanel ? 'rgba(0, 255, 0, 0.08)' : 'transparent',
                        borderLeft: panel.id === activePanel ? '2px solid #00ff00' : '2px solid transparent',
                        borderTop: dragOverPanelId === panel.id ? '2px solid #00ff00' : '2px solid transparent',
                        opacity: dragPanelId === panel.id ? 0.4 : isIdle(panel) ? 0.55 : 1,
                        transition: 'background-color 0.1s ease, opacity 0.1s ease',
                        '&:hover': {
                          backgroundColor: 'rgba(255, 255, 255, 0.06)',
                          opacity: 1,
                          '& .sidebar-minimize': { opacity: 1 }
                        }
                      }}
                    >
                      <DotIcon sx={{ fontSize: 8, color: '#00ff00' }} />
                      <Typography variant="caption" sx={{ fontSize: '9px', color: panel.id === activePanel ? '#00aa00' : '#666', minWidth: '28px', textTransform: 'uppercase', fontFamily: 'monospace' }}>
                        {(panel.type || 'local').replace('local', 'term')}
                      </Typography>
                      {!showHeaders && windows.length > 1 && (
                        <Box title={panel.windowFullName} sx={{
                          fontSize: '8px', color: panel.id === activePanel ? '#00aa00' : '#888',
                          backgroundColor: panel.id === activePanel ? 'rgba(0,255,0,0.1)' : 'rgba(255,255,255,0.05)',
                          padding: '1px 4px', borderRadius: '3px', fontFamily: 'monospace', flexShrink: 0
                        }}>{panel.windowShort}</Box>
                      )}
                      <Typography
                        variant="caption"
                        sx={{
                          flex: 1,
                          fontSize: '12px',
                          color: panel.id === activePanel ? '#00ff00' : (panel.terminalId && unseen[panel.terminalId]) ? '#ffa726' : '#ddd',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis'
                        }}
                        title={panel.displayName}
                      >
                        {panel.displayName}
                        {usageLine(panel) && (
                          <Box component="span" sx={{ display: 'block', fontSize: '9px', color: isIdle(panel) ? '#b08040' : '#666', lineHeight: 1.2 }}>
                            {usageLine(panel)}
                          </Box>
                        )}
                      </Typography>
                      {panels.length > 1 && (
                        <IconButton
                          className="sidebar-minimize"
                          size="small"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMinimizePanel(panel.id);
                          }}
                          sx={{ opacity: 0, padding: '2px', color: '#666', transition: 'opacity 0.1s', '&:hover': { color: '#fff' } }}
                        >
                          <MinimizeIcon sx={{ fontSize: 12 }} />
                        </IconButton>
                      )}
                      <IconButton
                        className="sidebar-minimize"
                        size="small"
                        title="Cerrar terminal"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (confirmClose(panel)) handleClosePanel(panel.id);
                        }}
                        sx={{ opacity: 0, padding: '2px', color: '#666', transition: 'opacity 0.1s', '&:hover': { color: '#ff6b6b' } }}
                      >
                        <CloseIcon sx={{ fontSize: 12 }} />
                      </IconButton>
                    </Box>
                          ))}
                          {/* Minimized panels within this window */}
                          {filteredMinimized.filter(p => (p.windowId || 'w1') === wid).map(panel => (
                            <Box
                              key={`sidebar-min-${panel.id}`}
                              onClick={() => { handleRestorePanel(panel); setSidebarOpen(false); setSidebarFilter(''); }}
                              sx={{
                                display: 'flex', alignItems: 'center', gap: '8px',
                                padding: '5px 12px', cursor: 'pointer',
                                borderLeft: '2px solid transparent', opacity: 0.45,
                                '&:hover': { backgroundColor: 'rgba(255,255,255,0.06)', opacity: 0.75, '& .sidebar-minimize': { opacity: 1 } }
                              }}
                            >
                              <DotIcon sx={{ fontSize: 6, color: '#555' }} />
                              <Typography variant="caption" sx={{ flex: 1, fontSize: '11px', color: '#888', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {panel.displayName}
                                {usageLine(panel) && (
                                  <Box component="span" sx={{ display: 'block', fontSize: '9px', color: isIdle(panel) ? '#b08040' : '#666', lineHeight: 1.2 }}>
                                    {usageLine(panel)}
                                  </Box>
                                )}
                              </Typography>
                              <Box component="span" sx={{ fontSize: '8px', color: '#666', border: '1px solid #3a3a3a', borderRadius: '3px', px: '3px', flexShrink: 0 }}>minimizado</Box>
                              <RestoreIcon sx={{ fontSize: 10, color: '#555' }} />
                              <IconButton
                                className="sidebar-minimize"
                                size="small"
                                title="Cerrar terminal"
                                onClick={(e) => { e.stopPropagation(); if (confirmClose(panel)) closeMinimizedPanel(panel); }}
                                sx={{ opacity: 0, padding: '2px', color: '#666', transition: 'opacity 0.1s', '&:hover': { color: '#ff6b6b' } }}
                              >
                                <CloseIcon sx={{ fontSize: 12 }} />
                              </IconButton>
                            </Box>
                          ))}
                        </React.Fragment>
                      );
                    });
                  })()}

                  {/* Sin resultados */}
                  {filtered.length === 0 && sidebarFilter && (
                    <Box sx={{ padding: '12px', textAlign: 'center' }}>
                      <Typography variant="caption" sx={{ color: '#555', fontSize: '11px' }}>
                        No matches
                      </Typography>
                    </Box>
                  )}
                </Box>

                {/* Footer */}
                <Box sx={{ padding: '6px 12px', borderTop: '1px solid #222', display: 'flex', justifyContent: 'space-between' }}>
                  <Typography variant="caption" sx={{ color: '#444', fontSize: '10px' }}>
                    {panels.length} active{minimizedPanels.length > 0 ? ` · ${minimizedPanels.length} min` : ''}
                  </Typography>
                </Box>
              </Box>
            )}
          </>
        );
      })()}

      <Dialog
        open={renameDialogOpen}
        onClose={() => setRenameDialogOpen(false)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>Rename Panel</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            margin="dense"
            label="Panel Name"
            fullWidth
            variant="outlined"
            value={newPanelName}
            onChange={(e) => setNewPanelName(e.target.value)}
            onKeyPress={(e) => {
              if (e.key === 'Enter') {
                confirmRenamePanel();
              }
            }}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRenameDialogOpen(false)}>Cancel</Button>
          <Button onClick={confirmRenamePanel} variant="contained">
            Rename
          </Button>
        </DialogActions>
      </Dialog>

      {/* Panel Settings Dialog */}
      <Dialog open={settingsDialogOpen} onClose={() => setSettingsDialogOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ fontSize: '16px' }}>Panel Settings</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus margin="dense" label="Panel Name" fullWidth variant="outlined"
            value={settingsPanelName} onChange={(e) => setSettingsPanelName(e.target.value)}
          />
          {settingsPanelType !== 'rdp' && settingsPanelType !== 'vnc' && settingsPanelType !== 'sftp' && (
          <TextField
            margin="dense" label="Startup command (runs on reboot)" fullWidth variant="outlined" size="small"
            placeholder="e.g. claude --dangerously-skip-permissions --continue"
            value={settingsStartupCommand} onChange={(e) => setSettingsStartupCommand(e.target.value)}
            helperText="This command will execute automatically when the terminal is restored after a reboot"
            sx={{ mt: 2 }}
          />
          )}
          {settingsPanelType === 'rdp' && (
            <Box sx={{ display: 'flex', gap: 1.5, mt: 2, flexWrap: 'wrap' }}>
              <TextField
                select margin="dense" label="Resolución" size="small" sx={{ minWidth: 200 }}
                SelectProps={{ native: true }}
                value={settingsRdpResolution} onChange={(e) => setSettingsRdpResolution(e.target.value)}
                helperText={settingsRdpResolution === 'fit' ? 'El escritorio sigue el tamaño del panel, también al redimensionarlo' : 'Tamaño fijo; la imagen se escala al panel'}
              >
                <option value="fit">Ajustar al panel</option>
                {RDP_PRESETS.map(r => <option key={r} value={r}>{r.replace('x', ' × ')}</option>)}
                <option value="custom">Personalizada…</option>
              </TextField>
              {settingsRdpResolution === 'custom' && (
                <TextField
                  margin="dense" label="Ancho × alto" size="small" sx={{ width: 140 }}
                  placeholder="1440x900"
                  value={settingsRdpCustom} onChange={(e) => setSettingsRdpCustom(e.target.value)}
                />
              )}
              <TextField
                select margin="dense" label="Escala" size="small" sx={{ minWidth: 120 }}
                SelectProps={{ native: true }}
                value={settingsRdpDpi} onChange={(e) => setSettingsRdpDpi(Number(e.target.value))}
                helperText="Tamaño de texto e iconos en Windows"
              >
                <option value={96}>100 %</option>
                <option value={120}>125 %</option>
                <option value={144}>150 %</option>
              </TextField>
              <Box sx={{ width: '100%', fontSize: '11px', color: '#777' }}>Al guardar, la sesión RDP se reconecta con la nueva configuración.</Box>
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setSettingsDialogOpen(false)}>Cancel</Button>
          <Button onClick={confirmPanelSettings} variant="contained">Save</Button>
        </DialogActions>
      </Dialog>

      {/* New Connection Dialog */}
      <Dialog
        open={newTerminalDialogOpen}
        onClose={() => { setNewTerminalDialogOpen(false); setSelectedVaultItem(null); }}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>New Connection</DialogTitle>
        <DialogContent>
          {/* Type selector */}
          <Box sx={{ display: 'flex', gap: 0.5, mt: 1, flexWrap: 'wrap' }}>
            {[
              { value: 'local', label: 'Local' },
              { value: 'ssh', label: 'SSH' },
              { value: 'rdp', label: 'RDP' },
              { value: 'vnc', label: 'VNC' },
              { value: 'sftp', label: 'SFTP' }
            ].map(t => (
              <Button key={t.value} size="small"
                variant={newTerminalType === t.value ? 'contained' : 'outlined'}
                onClick={() => { setNewTerminalType(t.value); if (vaultLoggedIn) loadVaultItems(t.value); }}
                sx={{ flex: 1, minWidth: '50px', fontSize: '12px' }}
              >
                {t.label}
              </Button>
            ))}
          </Box>

          {/* Connection fields (hidden for local) */}
          {newTerminalType !== 'local' && (
            <Box sx={{ mt: 1 }}>
              {/* Host + Port */}
              <Box sx={{ display: 'flex', gap: 1 }}>
                <TextField margin="dense" label="Host" variant="outlined" size="small"
                  value={newTerminalType === 'rdp' ? rdpHost : newTerminalType === 'vnc' ? vncHost : newTerminalType === 'sftp' ? sftpHost : sshHost}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (newTerminalType === 'rdp') setRdpHost(v);
                    else if (newTerminalType === 'vnc') setVncHost(v);
                    else if (newTerminalType === 'sftp') setSftpHost(v);
                    else setSshHost(v);
                  }}
                  sx={{ flex: 3 }} placeholder="192.168.1.100"
                />
                <TextField margin="dense" label="Port" variant="outlined" size="small"
                  value={newTerminalType === 'rdp' ? rdpPort : newTerminalType === 'vnc' ? vncPort : newTerminalType === 'sftp' ? sftpPort : sshPort}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (newTerminalType === 'rdp') setRdpPort(v);
                    else if (newTerminalType === 'vnc') setVncPort(v);
                    else if (newTerminalType === 'sftp') setSftpPort(v);
                    else setSshPort(v);
                  }}
                  sx={{ flex: 1 }}
                />
              </Box>

              {/* Username (not for VNC) */}
              {newTerminalType !== 'vnc' && (
                <TextField margin="dense" label="Username" fullWidth variant="outlined" size="small"
                  value={newTerminalType === 'rdp' ? rdpUsername : newTerminalType === 'sftp' ? sftpUsername : sshUsername}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (newTerminalType === 'rdp') setRdpUsername(v);
                    else if (newTerminalType === 'sftp') setSftpUsername(v);
                    else setSshUsername(v);
                  }}
                  placeholder="root"
                />
              )}

              {/* Password */}
              <TextField margin="dense" label="Password" type="password" fullWidth variant="outlined" size="small"
                value={newTerminalType === 'rdp' ? rdpPassword : newTerminalType === 'vnc' ? vncPassword : newTerminalType === 'sftp' ? sftpPassword : sshPassword}
                placeholder={localPasswordCached ? '••••••••  (stored locally)' : ''}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v) setLocalPasswordCached(false);
                  if (newTerminalType === 'rdp') setRdpPassword(v);
                  else if (newTerminalType === 'vnc') setVncPassword(v);
                  else if (newTerminalType === 'sftp') setSftpPassword(v);
                  else setSshPassword(v);
                }}
                helperText={localPasswordCached ? 'Password stored locally — leave empty to use it' : ''}
                onKeyPress={(e) => { if (e.key === 'Enter') handleCreateTerminal(); }}
              />

              {/* Domain (RDP only) */}
              {newTerminalType === 'rdp' && (
                <TextField margin="dense" label="Domain (optional)" fullWidth variant="outlined" size="small"
                  value={rdpDomain} onChange={(e) => setRdpDomain(e.target.value)}
                />
              )}

              {/* Initial path (SSH only) */}
              {newTerminalType === 'ssh' && (
                <TextField margin="dense" label="Initial path (optional)" fullWidth variant="outlined" size="small"
                  value={sshInitialPath} onChange={(e) => setSshInitialPath(e.target.value)}
                  placeholder="/var/www/myproject"
                  helperText="Runs `cd <path>` once the SSH session is ready (~2.5s after connect)"
                />
              )}

              {/* Initial path (SFTP only) */}
              {newTerminalType === 'sftp' && (
                <TextField margin="dense" label="Initial path (optional)" fullWidth variant="outlined" size="small"
                  value={sftpInitialPath} onChange={(e) => setSftpInitialPath(e.target.value)}
                  placeholder="/var/www/myproject"
                  helperText="Opens the file browser in this folder instead of the home directory"
                />
              )}

              {/* Unified credential search */}
              {newTerminalType !== 'local' && (
                <Box sx={{ mt: 2, pt: 1, borderTop: '1px solid #333' }}>
                  <TextField
                    fullWidth size="small" margin="dense"
                    label="🔍 Search credentials"
                    placeholder="Type to filter..."
                    value={vaultSearch}
                    onChange={(e) => setVaultSearch(e.target.value)}
                  />
                  <Box sx={{ maxHeight: '180px', overflow: 'auto', border: '1px solid #333', borderRadius: 1, mt: 0.5 }}>
                    {/* Local saved connections */}
                    {(() => {
                      const localConns = newTerminalType === 'rdp' ? rdpConnections
                        : newTerminalType === 'vnc' ? vncConnections
                        : sshConnections; // ssh and sftp use ssh connections
                      // Build a Set of vault keys to detect locals that are also stored in Bitwarden.
                      const scheme = newTerminalType === 'sftp' ? 'ssh' : newTerminalType;
                      const vaultKeys = new Set();
                      (vaultItems || []).forEach(item => {
                        (item.connections || []).forEach(c => {
                          vaultKeys.add(`${c.scheme}:${c.host}:${c.port || ''}:${item.username || ''}`);
                        });
                      });
                      const isInVault = (conn) => vaultKeys.has(`${scheme}:${conn.host}:${conn.port || ''}:${conn.username || ''}`);
                      return localConns
                        .filter(c => !vaultSearch || c.name?.toLowerCase().includes(vaultSearch.toLowerCase()) || c.host?.includes(vaultSearch))
                        .map(conn => (
                          <Box key={`local-${conn.id}`}
                            onClick={() => {
                              if (newTerminalType === 'rdp') setSelectedRdpConnection(String(conn.id));
                              else if (newTerminalType === 'vnc') setSelectedVncConnection(String(conn.id));
                              else setSelectedSshConnection(String(conn.id));
                              if (newTerminalType === 'ssh') {
                                setSshHost(conn.host); setSshPort(String(conn.port || 22)); setSshUsername(conn.username || '');
                                setSshInitialPath(conn.initial_path || '');
                              } else if (newTerminalType === 'sftp') {
                                setSftpHost(conn.host); setSftpPort(String(conn.port || 22)); setSftpUsername(conn.username || '');
                                setSftpInitialPath(conn.initial_path || '');
                              } else if (newTerminalType === 'rdp') {
                                setRdpHost(conn.host); setRdpPort(String(conn.port || 3389)); setRdpUsername(conn.username || '');
                              } else if (newTerminalType === 'vnc') {
                                setVncHost(conn.host); setVncPort(String(conn.port || 5900));
                              }
                              setLocalPasswordCached(true);
                              setVaultSearch('');
                            }}
                            sx={{
                              p: 0.8, cursor: 'pointer', borderBottom: '1px solid #222',
                              '&:hover': { backgroundColor: 'rgba(255,255,255,0.05)' },
                              display: 'flex', alignItems: 'center', justifyContent: 'space-between'
                            }}>
                            <Box sx={{ flex: 1 }}>
                              <Box sx={{ fontSize: '12px', color: '#ccc' }}>
                                💾 {conn.name || `${conn.username}@${conn.host}`}
                                {isInVault(conn) && (
                                  <Box component="span" sx={{ ml: 0.5, color: '#00aa55', fontSize: '11px' }} title="Also stored in Bitwarden">🔗</Box>
                                )}
                              </Box>
                              <Box sx={{ fontSize: '10px', color: '#666' }}>{conn.host}:{conn.port} {conn.username && `• ${conn.username}`}</Box>
                            </Box>
                            <Box sx={{ display: 'flex', gap: 0.3, ml: 0.5 }}>
                              {/* Edit local */}
                              <Box onClick={(e) => {
                                e.stopPropagation();
                                const connType = newTerminalType === 'sftp' ? 'ssh' : newTerminalType;
                                setVaultEditFields({ name: conn.name || `${conn.username || ''}@${conn.host}`, username: conn.username || '', password: '', host: conn.host || '', port: String(conn.port || ''), type: connType, initialPath: conn.initial_path || '' });
                                setVaultEditDialog({ mode: 'edit-local', connId: conn.id, connType });
                              }} sx={{ p: 0.3, cursor: 'pointer', color: '#555', fontSize: '11px', '&:hover': { color: '#aaa' } }} title="Edit">✏️</Box>
                              {/* Delete local */}
                              <Box onClick={(e) => {
                                e.stopPropagation();
                                const connType = newTerminalType === 'sftp' ? 'ssh' : newTerminalType;
                                setVaultEditDialog({ mode: 'delete-local', connId: conn.id, connType, item: { name: conn.name || `${conn.username || ''}@${conn.host}` } });
                              }}
                                sx={{ p: 0.3, cursor: 'pointer', color: '#555', fontSize: '11px', '&:hover': { color: '#f44' } }} title="Delete">🗑️</Box>
                            </Box>
                          </Box>
                        ));
                    })()}
                    {/* Bitwarden vault items */}
                    {vaultLoggedIn && vaultItems
                      .filter(i => i.connections.some(c => c.scheme === newTerminalType || (newTerminalType === 'sftp' && c.scheme === 'ssh')))
                      .filter(i => !vaultSearch || i.name.toLowerCase().includes(vaultSearch.toLowerCase()) || i.connections.some(c => c.host.includes(vaultSearch)))
                      .map(item => (
                        <Box key={`vault-${item.id}`}
                          sx={{
                            p: 0.8, cursor: 'pointer', borderBottom: '1px solid #222',
                            backgroundColor: selectedVaultItem?.id === item.id ? 'rgba(0,255,0,0.1)' : 'transparent',
                            '&:hover': { backgroundColor: 'rgba(255,255,255,0.05)' },
                            display: 'flex', alignItems: 'center', justifyContent: 'space-between'
                          }}>
                          <Box onClick={() => { applyVaultItem(item); setVaultSearch(''); }} sx={{ flex: 1 }}>
                            <Box sx={{ fontSize: '12px', color: '#ccc' }}>🔐 {item.name}</Box>
                            <Box sx={{ fontSize: '10px', color: '#666' }}>
                              {item.connections.map(c => `${c.scheme}://${c.host}${c.port ? ':' + c.port : ''}`).join(', ')}
                              {item.username && ` • ${item.username}`}
                            </Box>
                          </Box>
                          <Box sx={{ display: 'flex', gap: 0.3, ml: 0.5 }}>
                            <Box onClick={async (e) => {
                              e.stopPropagation();
                              setVaultEditDialog({ mode: 'loading' });
                              try {
                                const res = await fetch(`/api/vault/item/${item.id}`, { headers: { 'Authorization': `Bearer ${getToken()}` } });
                                if (!vaultSessionCheck(res)) { setVaultEditDialog(null); return; }
                                const data = await res.json();
                                if (data.status !== 'ok') { setVaultEditDialog(null); return; }
                                const conn = item.connections[0] || {};
                                setVaultEditFields({ name: data.item.name, username: data.item.username || '', password: data.item.password || '', host: conn.host || '', port: String(conn.port || ''), type: conn.scheme || newTerminalType, initialPath: data.item.initialPath || '' });
                                setVaultEditDialog({ mode: 'edit', item });
                              } catch (err) { setVaultEditDialog(null); }
                            }} sx={{ p: 0.3, cursor: 'pointer', color: '#555', fontSize: '11px', '&:hover': { color: '#aaa' } }} title="Edit">✏️</Box>
                            <Box onClick={(e) => { e.stopPropagation(); setVaultEditDialog({ mode: 'delete', item }); }}
                              sx={{ p: 0.3, cursor: 'pointer', color: '#555', fontSize: '11px', '&:hover': { color: '#f44' } }} title="Delete">🗑️</Box>
                          </Box>
                        </Box>
                      ))
                    }
                    {vaultItemsLoading && (
                      <Box sx={{ p: 1.5, textAlign: 'center', color: '#888', fontSize: '11px' }}>🔄 Loading...</Box>
                    )}
                    {(() => {
                      const localConns = newTerminalType === 'rdp' ? rdpConnections : newTerminalType === 'vnc' ? vncConnections : sshConnections;
                      const vaultCount = vaultLoggedIn ? vaultItems.filter(i => i.connections.some(c => c.scheme === newTerminalType || (newTerminalType === 'sftp' && c.scheme === 'ssh'))).length : 0;
                      if (!vaultItemsLoading && localConns.length === 0 && vaultCount === 0) {
                        return <Box sx={{ p: 1.5, textAlign: 'center', color: '#555', fontSize: '11px' }}>
                          No saved credentials{!vaultLoggedIn ? ' — connect Bitwarden in ⚙️ Settings' : ''}
                        </Box>;
                      }
                      return null;
                    })()}
                  </Box>
                </Box>
              )}
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setNewTerminalDialogOpen(false)}>Cancel</Button>
          {vaultLoggedIn && newTerminalType !== 'local' && (
            <Button onClick={saveToVault} size="small" sx={{ fontSize: '11px', textTransform: 'none' }}>
              🔐 Save to Vault
            </Button>
          )}
          {vaultLoggedIn && newTerminalType !== 'local' && <Box sx={{ flex: 1 }} />}
          <Button
            onClick={handleCreateTerminal}
            variant="contained"
            disabled={newTerminalType !== 'local' && !(
              (newTerminalType === 'ssh' && (selectedSshConnection || sshHost)) ||
              (newTerminalType === 'rdp' && (selectedRdpConnection || rdpHost)) ||
              (newTerminalType === 'vnc' && (selectedVncConnection || vncHost)) ||
              (newTerminalType === 'sftp' && sftpHost)
            )}
          >
            {newTerminalType === 'local' ? 'Create' : 'Connect'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Vault migration prompt — first time vault is connected with pending local creds */}
      <Dialog open={!!migrationPrompt} onClose={() => setMigrationPrompt(null)} maxWidth="sm" fullWidth>
        <DialogTitle>☁️ Subir credenciales locales a Bitwarden</DialogTitle>
        <DialogContent>
          <Typography sx={{ fontSize: '13px', color: '#ccc', mb: 1.5 }}>
            Se detectaron <b>{migrationPrompt?.candidates?.length || 0}</b> credenciales SSH guardadas localmente que no existen en tu vault.
            ¿Las subo a Bitwarden?
          </Typography>
          <Box sx={{ maxHeight: 220, overflow: 'auto', border: '1px solid #333', borderRadius: 1, p: 1 }}>
            {(migrationPrompt?.candidates || []).map(conn => (
              <Box key={conn.id} sx={{ fontSize: '12px', color: '#aaa', py: 0.3, display: 'flex', alignItems: 'center', gap: 0.5, '&:hover .del-btn': { opacity: 1 } }}>
                <Box sx={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  💾 {conn.name || `${conn.username}@${conn.host}`} <Box component="span" sx={{ color: '#666' }}>— {conn.host}:{conn.port}</Box>
                </Box>
                <Box
                  className="del-btn"
                  component="span"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (migrationPrompt?.uploading) return;
                    const label = conn.name || `${conn.username || ''}@${conn.host}`;
                    if (!window.confirm(`Eliminar credencial local "${label}"?\nNo se subirá a Bitwarden y se borra del vault local. No se puede deshacer.`)) return;
                    socket.emit('delete-ssh-connection', { id: conn.id });
                    setMigrationPrompt(p => {
                      if (!p) return null;
                      const remaining = p.candidates.filter(c => c.id !== conn.id);
                      if (remaining.length === 0) return null;
                      return { ...p, candidates: remaining };
                    });
                  }}
                  sx={{
                    cursor: 'pointer', color: '#888', fontSize: '13px', px: 0.5, opacity: 0, transition: 'opacity 0.1s',
                    '&:hover': { color: '#f44' }
                  }}
                  title="Eliminar credencial local (no subirla a Bitwarden)"
                >🗑️</Box>
              </Box>
            ))}
          </Box>
          <Typography sx={{ fontSize: '11px', color: '#777', mt: 1 }}>
            Los passwords se toman del caché local encriptado. Si alguno no existe en caché, el item se creará sin password (lo pedirá al conectar). Hacé hover en cada ítem para eliminarlo del local sin subirlo.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => { localStorage.setItem('muxterm_vault_migration_dismissed', 'true'); setMigrationPrompt(null); }}
            disabled={migrationPrompt?.uploading}
            title="Dejar de mostrar este diálogo, incluso si agregás credenciales locales nuevas más adelante."
            sx={{ color: '#888' }}
          >
            No volver a preguntar
          </Button>
          <Button
            onClick={() => setMigrationPrompt(null)}
            disabled={migrationPrompt?.uploading}
            title="Volver a preguntar la próxima vez que te conectes a Bitwarden."
          >
            Más tarde
          </Button>
          <Button variant="contained" onClick={uploadMigrationCandidates} disabled={migrationPrompt?.uploading}>
            {migrationPrompt?.uploading ? <CircularProgress size={16} /> : `Subir las ${migrationPrompt?.candidates?.length || 0}`}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Settings Dialog */}
      <Dialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>Settings</DialogTitle>
        <DialogContent>
          {/* Auto-update */}
          {isAdmin && (
            <Box sx={{ mb: 2, p: 1.5, border: '1px solid #333', borderRadius: 1 }}>
              <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <Box>
                  <Typography sx={{ fontSize: '13px', color: '#ccc' }}>⬆️ Automatic updates</Typography>
                  <Typography sx={{ fontSize: '11px', color: '#666' }}>
                    Checks for updates every 6 hours and applies them in the background.
                  </Typography>
                </Box>
                <Button size="small" variant={autoUpdateEnabled ? 'contained' : 'outlined'}
                  color={autoUpdateEnabled ? 'success' : 'inherit'}
                  onClick={async () => {
                    const next = !autoUpdateEnabled;
                    setAutoUpdateEnabled(next);
                    try {
                      await fetch('/api/system-settings', {
                        method: 'POST',
                        headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ autoUpdateEnabled: next })
                      });
                    } catch (e) {}
                  }}
                >{autoUpdateEnabled ? 'ON' : 'OFF'}</Button>
              </Box>
            </Box>
          )}

          {/* Version, channel, available update (docs/design/actualizaciones.md) */}
          <UpdaterPanel getToken={getToken} isAdmin={isAdmin} socket={socket} />

          {/* OpenAI API key for voice transcription */}
          {isAdmin && (
            <Box sx={{ mb: 2, p: 1.5, border: '1px solid #333', borderRadius: 1 }}>
              <Typography sx={{ fontSize: '13px', color: '#ccc' }}>🎤 Voice transcription (OpenAI)</Typography>
              <Typography sx={{ fontSize: '11px', color: '#666', mb: 1 }}>
                API key used to transcribe voice messages (Whisper) before sending them into a terminal.
                {openaiKeySet ? ' A key is currently configured.' : ' No key configured yet.'}
              </Typography>
              <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                <TextField
                  type="password" size="small" fullWidth
                  placeholder={openaiKeySet ? '•••••••••• (leave blank to keep)' : 'sk-...'}
                  value={openaiKeyInput}
                  onChange={(e) => setOpenaiKeyInput(e.target.value)}
                  InputProps={{ sx: { color: '#eee', fontSize: '12px' } }}
                />
                <Button size="small" variant="contained" color="success" disabled={openaiKeySaving || !openaiKeyInput.trim()}
                  onClick={async () => {
                    setOpenaiKeySaving(true);
                    try {
                      const r = await fetch('/api/system-settings', {
                        method: 'POST',
                        headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ openaiApiKey: openaiKeyInput.trim() })
                      });
                      const d = await r.json();
                      if (d.status === 'ok') { setOpenaiKeySet(!!d.settings?.openaiApiKeySet); setOpenaiKeyInput(''); }
                    } catch (e) {}
                    setOpenaiKeySaving(false);
                  }}
                >Save</Button>
                {openaiKeySet && (
                  <Button size="small" variant="outlined" color="error" disabled={openaiKeySaving}
                    onClick={async () => {
                      setOpenaiKeySaving(true);
                      try {
                        const r = await fetch('/api/system-settings', {
                          method: 'POST',
                          headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                          body: JSON.stringify({ openaiApiKey: '' })
                        });
                        const d = await r.json();
                        if (d.status === 'ok') { setOpenaiKeySet(!!d.settings?.openaiApiKeySet); setOpenaiKeyInput(''); }
                      } catch (e) {}
                      setOpenaiKeySaving(false);
                    }}
                  >Clear</Button>
                )}
              </Box>
              <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1, mt: 1.5 }}>
                <Box>
                  <Typography sx={{ fontSize: '12px', color: '#ccc' }}>Sugerir respuestas</Typography>
                  <Typography sx={{ fontSize: '11px', color: '#666' }}>
                    Cuando Claude Code no sugiere nada, OpenAI propone una respuesta a partir de lo que escribió Claude y de tus mensajes recientes en esa conversación. Nunca se envía sola.
                  </Typography>
                </Box>
                <Button size="small" variant={replySuggestions ? 'contained' : 'outlined'}
                  color={replySuggestions ? 'success' : 'inherit'} disabled={!openaiKeySet}
                  onClick={async () => {
                    const next = !replySuggestions;
                    setReplySuggestions(next);
                    try {
                      await fetch('/api/system-settings', {
                        method: 'POST',
                        headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ replySuggestions: next })
                      });
                    } catch (e) {}
                  }}
                >{replySuggestions && openaiKeySet ? 'ON' : 'OFF'}</Button>
              </Box>
            </Box>
          )}

          {/* osTicket for the Tickets panel */}
          {isAdmin && (
            <Box sx={{ mb: 2, p: 1.5, border: '1px solid #333', borderRadius: 1 }}>
              <Typography sx={{ fontSize: '13px', color: '#ccc' }}>🎫 Tickets (osTicket)</Typography>
              <Typography sx={{ fontSize: '11px', color: '#666', mb: 1 }}>
                An osTicket MCP server over HTTP (URL ending in /mcp and its X-API-Key). Shows the Tickets button, which lists
                the newest open tickets and sends "Revisa el ticket #N" to a Claude conversation. A read-only key is enough.
                {osticketKeySet ? ' A key is currently configured.' : ' No key configured yet.'}
              </Typography>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                <TextField
                  size="small" fullWidth placeholder="http://host/mcp"
                  value={osticketUrl}
                  onChange={(e) => setOsticketUrl(e.target.value)}
                  InputProps={{ sx: { color: '#eee', fontSize: '12px' } }}
                />
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                  <TextField
                    type="password" size="small" fullWidth
                    placeholder={osticketKeySet ? '•••••••••• (leave blank to keep)' : 'X-API-Key'}
                    value={osticketKeyInput}
                    onChange={(e) => setOsticketKeyInput(e.target.value)}
                    InputProps={{ sx: { color: '#eee', fontSize: '12px' } }}
                  />
                  <Button size="small" variant="contained" color="success" disabled={osticketSaving || !osticketUrl.trim() || (!osticketKeySet && !osticketKeyInput.trim())}
                    onClick={async () => {
                      setOsticketSaving(true);
                      try {
                        const body = { osticketMcpUrl: osticketUrl.trim() };
                        if (osticketKeyInput.trim()) body.osticketMcpKey = osticketKeyInput.trim();
                        const r = await fetch('/api/system-settings', {
                          method: 'POST',
                          headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                          body: JSON.stringify(body)
                        });
                        const d = await r.json();
                        if (d.status === 'ok') { setOsticketKeySet(!!d.settings?.osticketMcpKeySet); setOsticketUrl(d.settings?.osticketMcpUrl || ''); setOsticketKeyInput(''); }
                      } catch (e) {}
                      setOsticketSaving(false);
                    }}
                  >Save</Button>
                  {osticketKeySet && (
                    <Button size="small" variant="outlined" color="error" disabled={osticketSaving}
                      onClick={async () => {
                        setOsticketSaving(true);
                        try {
                          const r = await fetch('/api/system-settings', {
                            method: 'POST',
                            headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                            body: JSON.stringify({ osticketMcpUrl: '', osticketMcpKey: '' })
                          });
                          const d = await r.json();
                          if (d.status === 'ok') { setOsticketKeySet(false); setOsticketUrl(''); setOsticketKeyInput(''); }
                        } catch (e) {}
                        setOsticketSaving(false);
                      }}
                    >Clear</Button>
                  )}
                </Box>
              </Box>
            </Box>
          )}

          {/* Diagnostics */}
          <Box sx={{ mb: 2, p: 1.5, border: '1px solid #333', borderRadius: 1 }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <Box>
                <Typography sx={{ fontSize: '13px', color: '#ccc' }}>🩺 Diagnostics</Typography>
                <Typography sx={{ fontSize: '11px', color: '#666' }}>Collect events to help debug issues. Only enable if reporting a problem.</Typography>
              </Box>
              <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                <Button size="small" variant="outlined" onClick={() => { loadDiagLogs(); setDiagOpen(true); }}>View logs</Button>
                <Button size="small" variant={isDiagEnabled() ? 'contained' : 'outlined'}
                  color={isDiagEnabled() ? 'success' : 'inherit'}
                  onClick={() => { setDiagEnabled(!isDiagEnabled()); setSettingsOpen(false); setTimeout(() => setSettingsOpen(true), 100); }}
                >{isDiagEnabled() ? 'ON' : 'OFF'}</Button>
              </Box>
            </Box>
          </Box>

          {/* Bitwarden Integration */}
          <Typography variant="subtitle2" sx={{ mt: 1, mb: 1, color: '#aaa' }}>
            🔐 Bitwarden Integration
          </Typography>

          {vaultLoggedIn ? (
            <Box sx={{ p: 1.5, border: '1px solid #333', borderRadius: 1, backgroundColor: '#111' }}>
              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <Box>
                  <Typography sx={{ fontSize: '13px', color: '#00ff00' }}>✓ Connected</Typography>
                  <Typography sx={{ fontSize: '11px', color: '#666' }}>{vaultClientId}</Typography>
                </Box>
                <Button size="small" variant="outlined" color="error" onClick={async () => {
                  await fetch('/api/vault/lock', { method: 'POST', headers: { 'Authorization': `Bearer ${getToken()}` } });
                  setVaultLoggedIn(false);
                  setVaultItems([]);
                  setVaultOrgs([]);
                  setVaultCollections([]);
                }}>
                  Disconnect
                </Button>
              </Box>
              {/* Organization selector */}
              {vaultOrgs.length > 0 && (
                <Box sx={{ mt: 1.5 }}>
                  <Typography variant="caption" sx={{ color: '#888', fontSize: '10px' }}>Organization</Typography>
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 0.5 }}>
                    <Button size="small" variant={!selectedOrg ? 'contained' : 'outlined'} sx={{ fontSize: '11px', textTransform: 'none', py: 0.3 }}
                      onClick={() => selectOrganization('')}>
                      Personal
                    </Button>
                    {vaultOrgs.map(org => (
                      <Button key={org.id} size="small" variant={selectedOrg === org.id ? 'contained' : 'outlined'} sx={{ fontSize: '11px', textTransform: 'none', py: 0.3 }}
                        onClick={() => selectOrganization(org.id)}>
                        {org.name}
                      </Button>
                    ))}
                  </Box>
                  {vaultOrgLoading && (
                    <Box sx={{ mt: 0.5, fontSize: '11px', color: '#888' }}>Loading...</Box>
                  )}
                  {!vaultOrgLoading && selectedOrg && selectedCollection && (
                    <Box sx={{ mt: 0.5, fontSize: '11px', color: '#00ff00' }}>
                      ✓ Collection: Remote Access
                    </Box>
                  )}
                  {!vaultOrgLoading && selectedOrg && !selectedCollection && (
                    <Box sx={{ mt: 0.5, fontSize: '11px', color: '#ff8800' }}>
                      ⚠️ "Remote Access" collection not found — using all items
                    </Box>
                  )}
                </Box>
              )}
            </Box>
          ) : (
            <Box sx={{ p: 1.5, border: '1px solid #333', borderRadius: 1, backgroundColor: '#111' }}>
              <TextField margin="dense" label="Server URL" fullWidth variant="outlined" size="small"
                value={vaultServerUrl} onChange={(e) => setVaultServerUrl(e.target.value)}
                // Tidied on blur so a slip like "htts://" never reaches the login.
                onBlur={() => setVaultServerUrl(v => { const u = String(v || '').trim().replace(/^([a-z]*:\/\/\s*)+/i, '').replace(/\/+$/, ''); return u ? 'https://' + u : ''; })}
                placeholder="vault.tecnologicachile.cl"
                helperText={vaultServerUrl.trim()
                  ? `Se conectará a: https://${vaultServerUrl.trim().replace(/^([a-z]*:\/\/\s*)+/i, '').replace(/\/+$/, '')}`
                  : 'Sin https://, solo el dominio'}
                FormHelperTextProps={{ sx: { color: '#777', fontSize: '10px', ml: 0.5 } }}
              />
              <TextField margin="dense" label="Email" fullWidth variant="outlined" size="small"
                value={vaultClientId} onChange={(e) => setVaultClientId(e.target.value)}
                placeholder="user@example.com"
              />
              <TextField margin="dense" label="Master Password" type="password" fullWidth variant="outlined" size="small"
                value={vaultMasterPassword} onChange={(e) => setVaultMasterPassword(e.target.value)}
                onKeyPress={(e) => { if (e.key === 'Enter') vaultLogin(); }}
              />
              <Button fullWidth variant="contained" size="small" onClick={vaultLogin} disabled={vaultLoading} sx={{ mt: 1 }}>
                {vaultLoading ? 'Connecting...' : 'Unlock Vault'}
              </Button>
            </Box>
          )}

          {/* Session timeout */}
          {vaultLoggedIn && (
            <Box sx={{ mt: 1.5, display: 'flex', alignItems: 'center', gap: 1 }}>
              <Typography variant="caption" sx={{ color: '#888', fontSize: '11px', whiteSpace: 'nowrap' }}>
                Session timeout:
              </Typography>
              <TextField size="small" type="number" value={vaultTimeout}
                onChange={(e) => {
                  const v = Math.max(5, Math.min(9999, parseInt(e.target.value) || 30));
                  setVaultTimeout(v);
                  localStorage.setItem('vault_timeout', v);
                  fetch('/api/vault/timeout', {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ minutes: v })
                  }).catch(() => {});
                }}
                inputProps={{ min: 5, max: 9999, style: { width: '60px', textAlign: 'center' } }}
                sx={{ width: '90px' }}
              />
              <Typography variant="caption" sx={{ color: '#888', fontSize: '11px' }}>min</Typography>
            </Box>
          )}

          <Typography variant="caption" sx={{ display: 'block', mt: 1, color: '#555', fontSize: '10px' }}>
            Credentials are fetched from Bitwarden on demand. Nothing is stored in MuxTerm.
          </Typography>

          {/* Change Password */}
          <Typography variant="subtitle2" sx={{ mt: 3, mb: 1, color: '#aaa' }}>
            🔑 Change Password
          </Typography>
          <Box sx={{ p: 1.5, border: '1px solid #333', borderRadius: 1, backgroundColor: '#111' }}>
            <TextField margin="dense" label="Current Password" type="password" fullWidth variant="outlined" size="small"
              id="settings-current-password"
            />
            <TextField margin="dense" label="New Password" type="password" fullWidth variant="outlined" size="small"
              id="settings-new-password"
            />
            <TextField margin="dense" label="Confirm New Password" type="password" fullWidth variant="outlined" size="small"
              id="settings-confirm-password"
              onKeyPress={(e) => { if (e.key === 'Enter') document.getElementById('btn-change-password').click(); }}
            />
            <Button id="btn-change-password" fullWidth variant="contained" size="small" sx={{ mt: 1 }}
              onClick={async () => {
                const currentPw = document.getElementById('settings-current-password').value;
                const newPw = document.getElementById('settings-new-password').value;
                const confirmPw = document.getElementById('settings-confirm-password').value;
                if (!currentPw || !newPw) return alert('Fill in all fields');
                if (newPw !== confirmPw) return alert('New passwords do not match');
                if (newPw.length < 4) return alert('Password must be at least 4 characters');
                try {
                  const res = await fetch('/api/auth/change-password', {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ currentPassword: currentPw, newPassword: newPw })
                  });
                  const data = await res.json();
                  if (data.success) {
                    alert('Password changed successfully');
                    document.getElementById('settings-current-password').value = '';
                    document.getElementById('settings-new-password').value = '';
                    document.getElementById('settings-confirm-password').value = '';
                  } else {
                    alert(data.message || 'Failed to change password');
                  }
                } catch (e) { alert('Error changing password'); }
              }}
            >
              Change Password
            </Button>
          </Box>

          {/* Admin: User Management */}
          {isAdmin && (
            <>
              <Typography variant="subtitle2" sx={{ mt: 3, mb: 1, color: '#aaa' }}>
                👥 User Management
              </Typography>
              <Box sx={{ p: 1.5, border: '1px solid #333', borderRadius: 1, backgroundColor: '#111' }}>
                {adminLoading ? (
                  <Box sx={{ textAlign: 'center', color: '#888', fontSize: '12px', py: 1 }}>Loading users...</Box>
                ) : (
                  adminUsers.map(u => (
                    <Box key={u.id} sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', py: 0.5, borderBottom: '1px solid #222', '&:last-child': { borderBottom: 'none' } }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <Typography sx={{ fontSize: '13px', color: '#ccc' }}>{u.username}</Typography>
                        {u.is_admin === 1 && (
                          <Typography sx={{ fontSize: '10px', color: '#00ff00', border: '1px solid #00ff00', borderRadius: '4px', px: 0.5 }}>Admin</Typography>
                        )}
                        {u.id === 1 && (
                          <Typography sx={{ fontSize: '10px', color: '#666' }}>(root)</Typography>
                        )}
                      </Box>
                      <Box sx={{ display: 'flex', gap: 0.5 }}>
                        {resetPwUserId === u.id ? (
                          <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center' }}>
                            <TextField size="small" type="password" placeholder="New password" value={resetPwValue}
                              onChange={(e) => setResetPwValue(e.target.value)}
                              sx={{ width: '120px' }}
                              inputProps={{ style: { fontSize: '12px', padding: '4px 8px' } }}
                            />
                            <Button size="small" variant="contained" sx={{ fontSize: '10px', minWidth: '40px', py: 0.3 }}
                              onClick={async () => {
                                if (!resetPwValue) return;
                                const res = await fetch('/api/auth/admin/reset-password', {
                                  method: 'POST',
                                  headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                                  body: JSON.stringify({ userId: u.id, newPassword: resetPwValue })
                                });
                                const data = await res.json();
                                if (data.success) { setResetPwUserId(null); setResetPwValue(''); alert('Password reset'); }
                                else alert(data.message);
                              }}>OK</Button>
                            <Button size="small" sx={{ fontSize: '10px', minWidth: '30px', py: 0.3 }}
                              onClick={() => { setResetPwUserId(null); setResetPwValue(''); }}>✕</Button>
                          </Box>
                        ) : (
                          <>
                            <Button size="small" sx={{ fontSize: '10px', minWidth: 0, py: 0.2, textTransform: 'none' }}
                              onClick={() => setResetPwUserId(u.id)}>Reset PW</Button>
                            {u.id !== 1 && (
                              <Button size="small" sx={{ fontSize: '10px', minWidth: 0, py: 0.2, textTransform: 'none' }}
                                onClick={async () => {
                                  const res = await fetch('/api/auth/admin/toggle-admin', {
                                    method: 'POST',
                                    headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ userId: u.id, isAdmin: u.is_admin ? 0 : 1 })
                                  });
                                  if (res.ok) fetchAdminUsers();
                                }}>{u.is_admin ? 'Demote' : 'Promote'}</Button>
                            )}
                            {u.id !== 1 && (
                              <Button size="small" color="error" sx={{ fontSize: '10px', minWidth: 0, py: 0.2, textTransform: 'none' }}
                                onClick={async () => {
                                  if (!confirm(`Delete user "${u.username}"? All their data will be removed.`)) return;
                                  const res = await fetch(`/api/auth/admin/users/${u.id}`, {
                                    method: 'DELETE',
                                    headers: { 'Authorization': `Bearer ${getToken()}` }
                                  });
                                  if (res.ok) fetchAdminUsers();
                                  else { const d = await res.json(); alert(d.message); }
                                }}>Delete</Button>
                            )}
                          </>
                        )}
                      </Box>
                    </Box>
                  ))
                )}
              </Box>
            </>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setSettingsOpen(false)}>Close</Button>
        </DialogActions>
      </Dialog>

      {/* Forced password change dialog */}
      <Dialog open={forceChangePassword} maxWidth="xs" fullWidth
        onClose={(e, reason) => { if (reason) return; }}
        disableEscapeKeyDown
      >
        <DialogTitle>Change Password Required</DialogTitle>
        <DialogContent>
          <Typography sx={{ fontSize: '13px', color: '#aaa', mb: 2 }}>
            You must change your password before continuing.
          </Typography>
          <TextField margin="dense" label="New Password" type="password" fullWidth variant="outlined" size="small"
            id="force-new-password"
          />
          <TextField margin="dense" label="Confirm Password" type="password" fullWidth variant="outlined" size="small"
            id="force-confirm-password"
            onKeyPress={(e) => { if (e.key === 'Enter') document.getElementById('btn-force-change').click(); }}
          />
        </DialogContent>
        <DialogActions>
          <Button id="btn-force-change" variant="contained" onClick={async () => {
            const newPw = document.getElementById('force-new-password').value;
            const confirmPw = document.getElementById('force-confirm-password').value;
            if (!newPw || newPw.length < 4) return alert('Password must be at least 4 characters');
            if (newPw !== confirmPw) return alert('Passwords do not match');
            try {
              const res = await fetch('/api/auth/change-password', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ currentPassword: 'admin', newPassword: newPw })
              });
              const data = await res.json();
              if (data.success) {
                setForceChangePassword(false);
              } else {
                alert(data.message || 'Failed to change password');
              }
            } catch (e) { alert('Error changing password'); }
          }}>
            Change Password
          </Button>
        </DialogActions>
      </Dialog>

      {/* Vault Edit/Save/Delete Dialog */}
      <Dialog open={!!vaultEditDialog} onClose={() => vaultEditDialog?.mode !== 'loading' && setVaultEditDialog(null)} maxWidth="xs" fullWidth>
        {vaultEditDialog?.mode === 'loading' ? (
          <DialogContent sx={{ textAlign: 'center', py: 4 }}>
            <CircularProgress size={32} sx={{ color: '#00ff00' }} />
            <Typography sx={{ mt: 2, color: '#888', fontSize: '13px' }}>Loading credential...</Typography>
          </DialogContent>
        ) : vaultEditDialog?.mode === 'delete' || vaultEditDialog?.mode === 'delete-local' ? (
          <>
            <DialogTitle>Delete Credential</DialogTitle>
            <DialogContent>
              <Typography sx={{ fontSize: '13px' }}>
                Are you sure you want to delete <strong>{vaultEditDialog?.item?.name}</strong>?
              </Typography>
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setVaultEditDialog(null)} disabled={vaultActionLoading}>Cancel</Button>
              <Button color="error" variant="contained" disabled={vaultActionLoading} onClick={async () => {
                setVaultActionLoading(true);
                try {
                  if (vaultEditDialog.mode === 'delete-local') {
                    socket.emit(`delete-${vaultEditDialog.connType}-connection`, { id: vaultEditDialog.connId });
                    setVaultEditDialog(null);
                  } else {
                    const res = await fetch(`/api/vault/item/${vaultEditDialog.item.id}`, {
                      method: 'DELETE', headers: { 'Authorization': `Bearer ${getToken()}` }
                    });
                    if (!vaultSessionCheck(res)) return;
                    const data = await res.json();
                    if (data.status === 'ok') { setVaultEditDialog(null); loadVaultItems(newTerminalType); }
                    else alert(data.message);
                  }
                } catch (err) { alert(err.message); }
                finally { setVaultActionLoading(false); }
              }}>{vaultActionLoading ? <CircularProgress size={18} /> : 'Delete'}</Button>
            </DialogActions>
          </>
        ) : vaultEditDialog?.mode === 'save-duplicate' ? (
          <>
            <DialogTitle>Credential Already Exists</DialogTitle>
            <DialogContent>
              <Typography sx={{ fontSize: '13px', mb: 1 }}>
                A similar credential already exists in the vault:
              </Typography>
              <Box sx={{ backgroundColor: '#1a1a1a', border: '1px solid #333', borderRadius: '4px', p: 1.5, mb: 2 }}>
                <Typography sx={{ fontSize: '13px', color: '#00ff00', fontWeight: 500 }}>
                  {vaultEditDialog.duplicateItem?.name}
                </Typography>
                <Typography sx={{ fontSize: '11px', color: '#888', mt: 0.5 }}>
                  {vaultEditDialog.duplicateItem?.username} @ {vaultEditDialog.duplicateItem?.connections?.[0]?.host}
                </Typography>
              </Box>
              <Typography sx={{ fontSize: '12px', color: '#aaa' }}>
                What would you like to do?
              </Typography>
            </DialogContent>
            <DialogActions sx={{ flexDirection: 'column', gap: 1, p: 2, alignItems: 'stretch' }}>
              <Button variant="contained" size="small" disabled={vaultActionLoading} onClick={async () => {
                setVaultActionLoading(true);
                try {
                  const r = await fetch(`/api/vault/item/${vaultEditDialog.duplicateItem.id}`, {
                    method: 'PUT',
                    headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify(vaultEditFields)
                  });
                  if (!vaultSessionCheck(r)) return;
                  const rd = await r.json();
                  if (rd.status === 'ok') { setVaultEditDialog(null); loadVaultItems(newTerminalType); }
                  else alert(rd.message);
                } catch (err) { alert(err.message); }
                finally { setVaultActionLoading(false); }
              }} sx={{ textTransform: 'none' }}>
                {vaultActionLoading ? <CircularProgress size={18} /> : 'Update existing credential'}
              </Button>
              <Button variant="outlined" size="small" disabled={vaultActionLoading} onClick={() => {
                setVaultEditDialog({ mode: 'save' });
              }} sx={{ textTransform: 'none' }}>
                Create new credential
              </Button>
              <Button size="small" disabled={vaultActionLoading} onClick={() => setVaultEditDialog(null)} sx={{ textTransform: 'none', color: '#888' }}>
                Cancel
              </Button>
            </DialogActions>
          </>
        ) : (
          <>
            <DialogTitle>{vaultEditDialog?.mode === 'save' ? 'Save to Bitwarden' : 'Edit Credential'}</DialogTitle>
            <DialogContent>
              <TextField margin="dense" label="Name" fullWidth variant="outlined" size="small"
                value={vaultEditFields.name} onChange={(e) => setVaultEditFields(p => ({ ...p, name: e.target.value }))} />
              <TextField margin="dense" label="Host" fullWidth variant="outlined" size="small"
                value={vaultEditFields.host} onChange={(e) => setVaultEditFields(p => ({ ...p, host: e.target.value }))} />
              <TextField margin="dense" label="Port" fullWidth variant="outlined" size="small"
                value={vaultEditFields.port} onChange={(e) => setVaultEditFields(p => ({ ...p, port: e.target.value }))} />
              <TextField margin="dense" label="Username" fullWidth variant="outlined" size="small"
                value={vaultEditFields.username} onChange={(e) => setVaultEditFields(p => ({ ...p, username: e.target.value }))} />
              <TextField margin="dense" label="Password" type="password" fullWidth variant="outlined" size="small"
                value={vaultEditFields.password}
                placeholder={localPasswordCached && vaultEditDialog?.mode === 'save' ? '••••••••  (stored locally)' : ''}
                helperText={localPasswordCached && !vaultEditFields.password && vaultEditDialog?.mode === 'save' ? 'Password from local storage will be used' : ''}
                onChange={(e) => setVaultEditFields(p => ({ ...p, password: e.target.value }))} />
              {vaultEditFields.type === 'ssh' && (
                <TextField margin="dense" label="Initial path (optional)" fullWidth variant="outlined" size="small"
                  value={vaultEditFields.initialPath || ''}
                  placeholder="/var/www/myproject"
                  helperText="Runs `cd <path>` once the SSH session is ready (~2.5s after connect)"
                  onChange={(e) => setVaultEditFields(p => ({ ...p, initialPath: e.target.value }))} />
              )}
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setVaultEditDialog(null)} disabled={vaultActionLoading}>Cancel</Button>
              <Button variant="contained" disabled={vaultActionLoading} onClick={async () => {
                if (vaultEditDialog?.mode === 'save') {
                  executeVaultSave();
                } else if (vaultEditDialog?.mode === 'edit-local') {
                  setVaultActionLoading(true);
                  try {
                    const { name, host, port, username, password, type, initialPath } = vaultEditFields;
                    socket.emit(`update-${vaultEditDialog.connType}-connection`, {
                      id: vaultEditDialog.connId, name, host, port: parseInt(port), username, password,
                      initialPath: type === 'ssh' ? initialPath : undefined
                    });
                    // Cache password if provided
                    if (password) {
                      socket.emit('cache-credential', { type: vaultEditDialog.connType, host, port: parseInt(port), username, password });
                    }
                    setVaultEditDialog(null);
                  } catch (err) { alert(err.message); }
                  finally { setVaultActionLoading(false); }
                } else {
                  setVaultActionLoading(true);
                  try {
                    const r = await fetch(`/api/vault/item/${vaultEditDialog.item.id}`, {
                      method: 'PUT',
                      headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                      body: JSON.stringify(vaultEditFields)
                    });
                    if (!vaultSessionCheck(r)) return;
                    const rd = await r.json();
                    if (rd.status === 'ok') { setVaultEditDialog(null); loadVaultItems(newTerminalType); }
                    else alert(rd.message);
                  } catch (err) { alert(err.message); }
                  finally { setVaultActionLoading(false); }
                }
              }}>{vaultActionLoading ? <CircularProgress size={18} /> : (vaultEditDialog?.mode === 'save' ? 'Save' : 'Update')}</Button>
            </DialogActions>
          </>
        )}
      </Dialog>

      {/* Diagnostics logs modal */}
      <Dialog open={diagOpen} onClose={() => setDiagOpen(false)} maxWidth="md" fullWidth
        PaperProps={{ sx: { backgroundColor: '#1a1a1a', height: '80vh' } }}>
        <DialogTitle sx={{ fontSize: '14px', borderBottom: '1px solid #333', py: 1, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>🩺 Diagnostics ({diagLogs.length} events)</span>
          <Box sx={{ display: 'flex', gap: 1 }}>
            <Button size="small" onClick={loadDiagLogs}>Refresh</Button>
            <Button size="small" color="error" onClick={clearDiagLogs}>Clear</Button>
          </Box>
        </DialogTitle>
        <DialogContent sx={{ p: 0, fontFamily: 'monospace', fontSize: '11px' }}>
          {diagLoading ? <Box sx={{ p: 2, textAlign: 'center', color: '#888' }}>Loading...</Box> : (
            <Box sx={{ overflow: 'auto', height: '100%' }}>
              {diagLogs.length === 0 ? (
                <Box sx={{ p: 3, textAlign: 'center', color: '#555' }}>No events yet</Box>
              ) : diagLogs.map((log) => {
                let data = null;
                try { data = JSON.parse(log.data); } catch (e) { data = log.data; }
                const date = new Date(log.ts);
                const time = date.toLocaleTimeString('es-CL', { hour12: false }) + '.' + String(date.getMilliseconds()).padStart(3, '0');
                const color = log.kind === 'js-error' || log.kind === 'promise-reject' ? '#f44'
                  : log.kind === 'metrics' ? '#888' : '#0f0';
                return (
                  <Box key={log.id} sx={{ display: 'flex', gap: 1, p: '2px 8px', borderBottom: '1px solid #1e1e1e', '&:hover': { backgroundColor: '#222' } }}>
                    <span style={{ color: '#666', width: 90, flexShrink: 0 }}>{time}</span>
                    <span style={{ color, width: 120, flexShrink: 0 }}>{log.kind}</span>
                    <span style={{ color: '#ccc', wordBreak: 'break-all', whiteSpace: 'pre-wrap' }}>
                      {typeof data === 'object' ? JSON.stringify(data) : String(data || '')}
                    </span>
                  </Box>
                );
              })}
            </Box>
          )}
        </DialogContent>
      </Dialog>

      {/* Auto-update non-blocking toast (hidden while the UpdateProgress modal is open) */}
      {updateStatus.state === 'in-progress' && !updateModalOpen && (
        <Box sx={{
          position: 'fixed', top: 70, right: 16, zIndex: 2000,
          backgroundColor: 'rgba(30, 30, 30, 0.95)', backdropFilter: 'blur(8px)',
          border: '1px solid #333', borderRadius: 2, padding: '10px 14px',
          display: 'flex', alignItems: 'center', gap: 1.5, maxWidth: 320,
          boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
          animation: 'slideInRight 0.25s ease-out',
          '@keyframes slideInRight': { from: { opacity: 0, transform: 'translateX(20px)' }, to: { opacity: 1, transform: 'translateX(0)' } }
        }}>
          <CircularProgress size={18} sx={{ color: '#00ff00' }} />
          <Box sx={{ flex: 1 }}>
            <Typography sx={{ fontSize: '12px', color: '#fff', fontWeight: 500 }}>
              Actualizando muxterm{updateStatus.target ? ` a v${updateStatus.target}` : ''}...
            </Typography>
            <Typography sx={{ fontSize: '10px', color: '#888' }}>
              Se aplicará sin interrumpir tu trabajo
            </Typography>
          </Box>
          <IconButton size="small" sx={{ color: '#666', p: 0.3 }}
            onClick={() => setUpdateStatus({ state: 'idle' })}
            title="Ocultar">
            <Typography sx={{ fontSize: 14 }}>✕</Typography>
          </IconButton>
        </Box>
      )}

      {newUi && updateStatus.state !== 'applied' && (
        // The page opened from the copy on this device and the server has a
        // newer one, already downloaded.
        <Box sx={{
          position: 'fixed', top: 70, right: 16, zIndex: 2000, backgroundColor: 'rgba(20,20,20,0.97)',
          border: '1px solid #2e6b45', borderRadius: 2, padding: '8px 12px', display: 'flex', alignItems: 'center', gap: 1
        }}>
          <Typography sx={{ fontSize: '12px', color: '#ddd' }}>Hay una versión nueva de muxterm</Typography>
          <Button size="small" color="success" onClick={() => window.location.reload()} sx={{ fontSize: '11px', textTransform: 'none' }}>Actualizar</Button>
          <IconButton size="small" sx={{ color: '#888', p: 0.3 }} onClick={() => setNewUi(false)} title="Después">
            <CloseIcon sx={{ fontSize: 14 }} />
          </IconButton>
        </Box>
      )}

      {updateStatus.state === 'applied' && (
        <Box sx={{
          position: 'fixed', top: 70, right: 16, zIndex: 2000,
          backgroundColor: 'rgba(20, 40, 20, 0.97)', backdropFilter: 'blur(8px)',
          border: '1px solid #00aa00', borderRadius: 2, padding: '12px 16px',
          display: 'flex', alignItems: 'center', gap: 1.5, maxWidth: 360,
          boxShadow: '0 8px 24px rgba(0,255,0,0.15)'
        }}>
          <Typography sx={{ fontSize: '18px' }}>✅</Typography>
          <Box sx={{ flex: 1 }}>
            <Typography sx={{ fontSize: '12px', color: '#fff', fontWeight: 500 }}>
              muxterm actualizado a v{updateStatus.target}
            </Typography>
            <Typography sx={{ fontSize: '10px', color: '#aaa' }}>
              Recarga la página para usar la nueva versión
            </Typography>
          </Box>
          <Button size="small" variant="contained" color="success"
            onClick={() => window.location.reload()}
            sx={{ fontSize: '11px', textTransform: 'none' }}>
            Recargar
          </Button>
          <IconButton size="small" sx={{ color: '#888', p: 0.3 }}
            onClick={() => setUpdateStatus({ state: 'idle' })}
            title="Después">
            <Typography sx={{ fontSize: 14 }}>✕</Typography>
          </IconButton>
        </Box>
      )}

    </Box>
  );
}

export default TerminalView;