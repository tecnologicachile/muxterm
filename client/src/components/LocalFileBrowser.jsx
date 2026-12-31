import React, { useState, useEffect, useRef } from 'react';
import { saveFile } from '../utils/saveFile';
import {
  Dialog, DialogTitle, DialogContent, DialogActions, Button, IconButton,
  Box, Typography, TextField, CircularProgress, Breadcrumbs, Link, LinearProgress
} from '@mui/material';
import {
  Folder as FolderIcon, InsertDriveFile as FileIcon,
  ArrowUpward as UpIcon, Refresh as RefreshIcon, Close as CloseIcon,
  CreateNewFolder as NewFolderIcon, Upload as UploadIcon, Delete as DeleteIcon,
  Download as DownloadIcon, Edit as EditIcon
} from '@mui/icons-material';
import { uploadFile, formatBytes } from '../utils/upload';

function LocalFileBrowser({ open, onClose, terminalId, mode = 'local', sshConnectionId = null }) {
  const [currentPath, setCurrentPath] = useState('');
  const [files, setFiles] = useState([]);
  const [filter, setFilter] = useState('');
  // Typing a path: the text while the bar is being edited, null otherwise.
  const [pathEdit, setPathEdit] = useState(null);
  const [pathError, setPathError] = useState('');
  const [pathBusy, setPathBusy] = useState(false);
  const pathInputRef = useRef(null);
  const pendingFilterRef = useRef('');   // a typed file: filter its folder to it
  const filterInputRef = useRef(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [renameDialog, setRenameDialog] = useState(null);
  const [renameValue, setRenameValue] = useState('');
  const [newFolderDialog, setNewFolderDialog] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [sftpSessionId, setSftpSessionId] = useState(null);
  const fileInputRef = useRef(null);
  // The upload going on: { name, loaded, total, abort }. The browser is
  // mounted afresh each time it opens, so closing it would leave the upload
  // running with nothing to show it: closing asks, and leaving cancels.
  const [upload, setUpload] = useState(null);
  const uploadRef = useRef(null);
  useEffect(() => { uploadRef.current = upload; }, [upload]);
  useEffect(() => () => { if (uploadRef.current) uploadRef.current.abort(); }, []);
  const handleClose = () => {
    if (upload) {
      if (!window.confirm(`Se está subiendo "${upload.name}". ¿Cancelar la subida y cerrar?`)) return;
      upload.abort();
    }
    onClose();
  };

  const getToken = () => { try { return localStorage.getItem('token') || ''; } catch (e) { return ''; } };
  const apiBase = mode === 'ssh' ? '/api/sftp' : '/api/localfs';

  const loadCwd = async () => {
    setLoading(true);
    setError(null);
    try {
      if (mode === 'ssh') {
        if (!sshConnectionId) { setError('No SSH connection'); return; }
        const r = await fetch('/api/sftp/connect-by-id', {
          method: 'POST',
          headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ sshConnectionId })
        });
        const d = await r.json();
        if (d.status === 'ok') {
          setSftpSessionId(d.sessionId);
          setCurrentPath(d.path);
          setFiles(d.files);
        } else {
          setError(d.message || 'Failed to connect');
        }
      } else {
        if (!terminalId) return;
        const r = await fetch(`/api/localfs/cwd/${terminalId}?_=${Date.now()}`, {
          headers: { Authorization: `Bearer ${getToken()}` },
          cache: 'no-store'
        });
        const d = await r.json();
        if (d.status === 'ok') {
          setCurrentPath(d.cwd);
          listDir(d.cwd);
        } else {
          setError(d.message || 'Could not get CWD');
        }
      }
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  };

  const listDir = async (dirPath) => {
    setLoading(true);
    setError(null);
    try {
      const body = mode === 'ssh'
        ? { sessionId: sftpSessionId, path: dirPath }
        : { path: dirPath, _: Date.now() };
      const r = await fetch(`${apiBase}/list`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(body)
      });
      const d = await r.json();
      if (d.status === 'ok') {
        setFiles(d.files);
        setCurrentPath(d.path || dirPath);
      } else {
        setError(d.message);
      }
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  };

  useEffect(() => {
    if (open) loadCwd();
  }, [open, terminalId, sshConnectionId]);

  useEffect(() => {
    if (currentPath) listDir(currentPath);
  }, [currentPath]);

  // Clear filter when changing directories (or show the file a typed path named)
  useEffect(() => { setFilter(pendingFilterRef.current); pendingFilterRef.current = ''; }, [currentPath]);

  const editPath = () => { setPathError(''); setPathEdit(currentPath || '/'); };
  const cancelPath = () => { setPathEdit(null); setPathError(''); };
  const editPathRef = useRef(editPath);
  editPathRef.current = editPath;
  useEffect(() => {
    if (pathEdit === null) return;
    const el = pathInputRef.current;
    if (el) { el.focus(); el.select(); }
  }, [pathEdit === null]);

  const goToPath = async () => {
    let p = (pathEdit || '').trim();
    if (!p) return;
    // Relative to the folder shown; /, ~ and ~/… as they are.
    if (!p.startsWith('/') && p !== '~' && !p.startsWith('~/')) p = `${(currentPath || '').replace(/\/+$/, '')}/${p}`;
    if (p.length > 1) p = p.replace(/\/+$/, '');
    setPathBusy(true);
    setPathError('');
    try {
      const body = mode === 'ssh' ? { sessionId: sftpSessionId, path: p } : { path: p, _: Date.now() };
      const r = await fetch(`${apiBase}/list`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(body)
      });
      const d = await r.json().catch(() => ({}));
      if (d.status !== 'ok') { setPathError(d.message || `No se pudo abrir ${p}`); return; }
      setPathEdit(null);
      setError(null);
      setFiles(d.files);
      if (d.path === currentPath) setFilter(d.selected || '');
      else { pendingFilterRef.current = d.selected || ''; setCurrentPath(d.path); }
    } catch (e) {
      setPathError(e.message);
    } finally {
      setPathBusy(false);
    }
  };

  // Keyboard shortcut: "/" or Ctrl+F focuses the filter
  useEffect(() => {
    if (!open) return;
    const onKey = (e) => {
      // Skip if user is typing in an input/textarea
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        editPathRef.current();
        return;
      }
      if (e.key === '/' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f')) {
        e.preventDefault();
        filterInputRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  const goUp = () => {
    const parent = currentPath.replace(/\/[^/]+\/?$/, '') || '/';
    setCurrentPath(parent);
  };

  const enterFolder = (file) => {
    if (file.type === 'folder') setCurrentPath(file.path);
  };

  const withSession = (obj) => mode === 'ssh' ? { ...obj, sessionId: sftpSessionId } : obj;

  const downloadFile = (file) => {
    const qs = mode === 'ssh'
      ? `?sessionId=${encodeURIComponent(sftpSessionId)}&path=${encodeURIComponent(file.path)}`
      : `?path=${encodeURIComponent(file.path)}`;
    fetch(`${apiBase}/download${qs}`, {
      headers: { Authorization: `Bearer ${getToken()}` }
    }).then(r => {
      if (!r.ok) throw new Error(`No se pudo descargar "${file.name}"`);
      return r.blob();
    }).then(blob => saveFile(blob, file.name)).catch(e => alert(e.message));
  };

  const deleteFile = async (file) => {
    if (!confirm(`Delete ${file.name}?`)) return;
    try {
      const r = await fetch(`${apiBase}/delete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(withSession({ path: file.path, isDir: file.type === 'folder' }))
      });
      const d = await r.json();
      if (d.status === 'ok') listDir(currentPath);
      else alert(d.message);
    } catch (e) { alert(e.message); }
  };

  const doRename = async () => {
    if (!renameDialog || !renameValue.trim()) return;
    const to = renameDialog.path.replace(/\/[^/]+$/, '/' + renameValue.trim());
    try {
      const r = await fetch(`${apiBase}/rename`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(withSession({ from: renameDialog.path, to }))
      });
      const d = await r.json();
      if (d.status === 'ok') { setRenameDialog(null); setRenameValue(''); listDir(currentPath); }
      else alert(d.message);
    } catch (e) { alert(e.message); }
  };

  const doMkdir = async () => {
    if (!newFolderName.trim()) return;
    try {
      const r = await fetch(`${apiBase}/mkdir`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(withSession({ path: `${currentPath}/${newFolderName.trim()}` }))
      });
      const d = await r.json();
      if (d.status === 'ok') { setNewFolderDialog(false); setNewFolderName(''); listDir(currentPath); }
      else alert(d.message);
    } catch (e) { alert(e.message); }
  };

  const handleUpload = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    // Prevent silent overwrite: warn the user when a file with the same name
    // already exists in the current listing.
    const exists = files.some(f => f.name === file.name && f.type === 'file');
    if (exists && !window.confirm(`El archivo "${file.name}" ya existe. ¿Sobrescribirlo?`)) {
      e.target.value = '';
      return;
    }
    const dir = currentPath;
    const fd = new FormData();
    // Fields before the file, so the server has them when the file arrives.
    fd.append('path', `${dir}/${file.name}`);
    if (mode === 'ssh') fd.append('sessionId', sftpSessionId);
    fd.append('file', file);
    e.target.value = '';
    const job = uploadFile(`${apiBase}/upload`, fd, getToken(), (loaded, total) =>
      setUpload(u => u && { ...u, loaded, total }));
    setUpload({ name: file.name, loaded: 0, total: file.size, abort: job.abort });
    try {
      await job.promise;
      setUpload(null);
      listDir(dir);
    } catch (err) {
      setUpload(null);
      if (!err.aborted) alert(`No se pudo subir "${file.name}": ${err.message}`);
    }
  };

  const formatSize = (bytes) => {
    if (!bytes) return '';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const formatDate = (d) => {
    if (!d) return '';
    const dt = new Date(d);
    if (isNaN(dt.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  };

  const pathParts = currentPath ? currentPath.split('/').filter(Boolean) : [];

  return (
    <>
      <Dialog open={open} onClose={handleClose} maxWidth="md" fullWidth PaperProps={{ sx: { backgroundColor: '#1a1a1a', height: '70vh' } }}>
        <DialogTitle sx={{ color: '#ccc', fontSize: '14px', borderBottom: '1px solid #333', display: 'flex', justifyContent: 'space-between', alignItems: 'center', py: 1 }}>
          <span>📁 File Browser</span>
          <IconButton size="small" onClick={handleClose} sx={{ color: '#888' }}><CloseIcon fontSize="small" /></IconButton>
        </DialogTitle>
        <DialogContent sx={{ p: 0, display: 'flex', flexDirection: 'column' }}>
          {/* Toolbar */}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, p: 1, borderBottom: '1px solid #333', backgroundColor: '#222' }}>
            <IconButton size="small" onClick={goUp} sx={{ color: '#888' }} title="Up"><UpIcon fontSize="small" /></IconButton>
            <IconButton size="small" onClick={() => listDir(currentPath)} sx={{ color: '#888' }} title="Refresh"><RefreshIcon fontSize="small" /></IconButton>
            <IconButton size="small" onClick={() => setNewFolderDialog(true)} sx={{ color: '#888' }} title="New Folder"><NewFolderIcon fontSize="small" /></IconButton>
            <IconButton size="small" onClick={() => fileInputRef.current?.click()} disabled={!!upload} sx={{ color: '#888' }} title="Upload"><UploadIcon fontSize="small" /></IconButton>
            <input ref={fileInputRef} type="file" style={{ display: 'none' }} onChange={handleUpload} />
            {pathEdit === null ? (
              <Box onClick={editPath} title="Escribir una ruta (Ctrl+L)"
                sx={{ flex: 1, minWidth: 0, ml: 1, display: 'flex', alignItems: 'center', gap: 0.5, cursor: 'text',
                  fontSize: '11px', color: '#888', fontFamily: 'monospace', border: '1px solid transparent', borderRadius: '3px', px: 0.5, py: 0.25,
                  '&:hover': { borderColor: '#444', color: '#bbb' } }}>
                <Box sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', direction: 'rtl', textAlign: 'left' }}>
                  <bdi>{currentPath || '/'}</bdi>
                </Box>
                <EditIcon sx={{ fontSize: 13, opacity: 0.6, flexShrink: 0 }} />
              </Box>
            ) : (
              <Box component="form" onSubmit={(e) => { e.preventDefault(); goToPath(); }}
                sx={{ flex: 1, minWidth: 0, ml: 1, display: 'flex', alignItems: 'center', gap: 0.5 }}>
                <input
                  ref={pathInputRef}
                  value={pathEdit}
                  onChange={(e) => { setPathEdit(e.target.value); if (pathError) setPathError(''); }}
                  onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelPath(); } }}
                  placeholder="/ruta/a/la/carpeta  o  ~/carpeta"
                  enterKeyHint="go" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                  style={{ flex: 1, minWidth: 0, background: '#111', color: '#ddd', border: `1px solid ${pathError ? '#f44' : '#555'}`,
                    borderRadius: '3px', outline: 'none', padding: '3px 6px', fontFamily: 'monospace',
                    fontSize: window.matchMedia && window.matchMedia('(pointer: coarse)').matches ? '16px' : '12px' }}
                />
                <Button type="submit" size="small" disabled={pathBusy} sx={{ minWidth: 0, px: 1, py: 0, fontSize: '11px', color: '#8f8' }}>
                  {pathBusy ? <CircularProgress size={12} /> : 'Ir'}
                </Button>
                <IconButton size="small" onClick={cancelPath} sx={{ color: '#888', p: 0.25 }} title="Cancelar (Esc)"><CloseIcon sx={{ fontSize: 16 }} /></IconButton>
              </Box>
            )}
          </Box>
          {pathError && (
            <Box sx={{ px: 1.5, py: 0.5, fontSize: '12px', color: '#f66', backgroundColor: '#2a1616', borderBottom: '1px solid #333' }}>{pathError}</Box>
          )}

          {upload && (() => {
            const pct = upload.total ? Math.min(100, Math.round(upload.loaded * 100 / upload.total)) : 0;
            const saving = upload.total && upload.loaded >= upload.total;
            return (
              <Box sx={{ px: 1.5, py: 0.75, borderBottom: '1px solid #333', backgroundColor: '#1d2a1d' }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <Typography sx={{ flex: 1, minWidth: 0, fontSize: '12px', color: '#ccc', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {saving ? `Guardando ${upload.name}…` : `Subiendo ${upload.name} · ${formatBytes(upload.loaded)} de ${formatBytes(upload.total)} (${pct} %)`}
                  </Typography>
                  {!saving && <Button size="small" onClick={upload.abort} sx={{ color: '#aaa', fontSize: '11px', minWidth: 0, py: 0 }}>Cancelar</Button>}
                </Box>
                <LinearProgress variant={saving ? 'indeterminate' : 'determinate'} value={pct} sx={{ mt: 0.5, height: 4, borderRadius: 2 }} />
              </Box>
            );
          })()}

          {/* Filter bar */}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.5, borderBottom: '1px solid #222', backgroundColor: '#1a1a1a' }}>
            <Typography sx={{ fontSize: '11px', color: '#666' }}>🔍</Typography>
            <input
              ref={filterInputRef}
              type="text"
              placeholder="Filter files and folders... (try 'report' or '.pdf')"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setFilter(''); }}
              style={{
                flex: 1, background: 'transparent', border: 'none', outline: 'none',
                color: '#ccc', fontSize: '12px', fontFamily: 'inherit', padding: '4px 0'
              }}
            />
            {filter && (() => {
              const total = files.length;
              const matching = files.filter(f => {
                const q = filter.toLowerCase();
                if (q.startsWith('.')) return f.name.toLowerCase().endsWith(q);
                return f.name.toLowerCase().includes(q);
              }).length;
              return (
                <>
                  <Typography sx={{ fontSize: '10px', color: '#888' }}>{matching} / {total}</Typography>
                  <IconButton size="small" onClick={() => { setFilter(''); filterInputRef.current?.focus(); }} sx={{ p: 0.3, color: '#666' }} title="Clear">
                    <CloseIcon sx={{ fontSize: 12 }} />
                  </IconButton>
                </>
              );
            })()}
          </Box>

          {/* File list */}
          <Box sx={{ flex: 1, overflow: 'auto' }}>
            {loading && <Box sx={{ p: 2, textAlign: 'center' }}><CircularProgress size={20} /></Box>}
            {error && <Box sx={{ p: 2, color: '#f44', fontSize: '12px' }}>{error}</Box>}
            {!loading && !error && files.filter(file => {
              if (!filter) return true;
              const q = filter.toLowerCase();
              const name = file.name.toLowerCase();
              if (q.startsWith('.')) return name.endsWith(q);
              return name.includes(q);
            }).map(file => (
              <Box key={file.path}
                onDoubleClick={() => enterFolder(file)}
                sx={{
                  display: 'flex', alignItems: 'center', gap: 1, padding: '4px 12px',
                  borderBottom: '1px solid #222',
                  cursor: file.type === 'folder' ? 'pointer' : 'default',
                  '&:hover': { backgroundColor: 'rgba(255,255,255,0.05)', '& .file-actions': { opacity: 1 } }
                }}>
                {file.type === 'folder'
                  ? <FolderIcon sx={{ fontSize: 16, color: '#00aaff' }} />
                  : <FileIcon sx={{ fontSize: 16, color: '#888' }} />}
                <Typography sx={{ flex: 1, fontSize: '12px', color: '#ddd' }}>{file.name}</Typography>
                <Typography sx={{ fontSize: '10px', color: '#666', minWidth: 120, textAlign: 'right', fontFamily: 'monospace' }}>{formatDate(file.date)}</Typography>
                <Typography sx={{ fontSize: '10px', color: '#666', minWidth: 60, textAlign: 'right' }}>{formatSize(file.size)}</Typography>
                <Box className="file-actions" sx={{ display: 'flex', gap: 0.3, opacity: 0, transition: 'opacity 0.1s' }}>
                  {file.type === 'file' && (
                    <IconButton size="small" onClick={(e) => { e.stopPropagation(); downloadFile(file); }} sx={{ p: 0.3, color: '#888' }} title="Download">
                      <DownloadIcon sx={{ fontSize: 14 }} />
                    </IconButton>
                  )}
                  <IconButton size="small" onClick={(e) => { e.stopPropagation(); setRenameDialog(file); setRenameValue(file.name); }} sx={{ p: 0.3, color: '#888' }} title="Rename">
                    <EditIcon sx={{ fontSize: 14 }} />
                  </IconButton>
                  <IconButton size="small" onClick={(e) => { e.stopPropagation(); deleteFile(file); }} sx={{ p: 0.3, color: '#f44' }} title="Delete">
                    <DeleteIcon sx={{ fontSize: 14 }} />
                  </IconButton>
                </Box>
              </Box>
            ))}
            {!loading && !error && files.length === 0 && (
              <Box sx={{ p: 3, textAlign: 'center', color: '#555', fontSize: '12px' }}>Empty folder</Box>
            )}
          </Box>
        </DialogContent>
      </Dialog>

      {/* Rename dialog */}
      <Dialog open={!!renameDialog} onClose={() => setRenameDialog(null)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ fontSize: '14px' }}>Rename</DialogTitle>
        <DialogContent>
          <TextField autoFocus fullWidth size="small" value={renameValue} onChange={e => setRenameValue(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') doRename(); }} />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRenameDialog(null)}>Cancel</Button>
          <Button variant="contained" onClick={doRename}>Rename</Button>
        </DialogActions>
      </Dialog>

      {/* New folder dialog */}
      <Dialog open={newFolderDialog} onClose={() => setNewFolderDialog(false)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ fontSize: '14px' }}>New Folder</DialogTitle>
        <DialogContent>
          <TextField autoFocus fullWidth size="small" placeholder="Folder name" value={newFolderName} onChange={e => setNewFolderName(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') doMkdir(); }} />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setNewFolderDialog(false)}>Cancel</Button>
          <Button variant="contained" onClick={doMkdir}>Create</Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

export default LocalFileBrowser;
