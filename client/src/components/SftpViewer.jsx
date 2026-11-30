import React, { useState, useRef, useCallback } from 'react';
import { uploadFile, formatBytes } from '../utils/upload';

function SftpViewer({ sftpConfig, panelId, initialPath, onPathChange }) {
  // Per-credential last-path key
  const credKey = sftpConfig
    ? `sftp_lastpath:${sftpConfig.host}:${sftpConfig.port || 22}:${sftpConfig.username}`
    : null;
  const getStoredPath = () => {
    if (!credKey) return null;
    try { return localStorage.getItem(credKey); } catch (e) { return null; }
  };

  const [connected, setConnected] = useState(false);
  const [sessionId, setSessionId] = useState(null);
  const [currentPath, setCurrentPath] = useState(initialPath || getStoredPath() || '/');
  const [files, setFiles] = useState([]);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const [selectedFile, setSelectedFile] = useState(null);
  const fileInputRef = useRef(null);
  const [upload, setUpload] = useState(null);     // { name, loaded, total, abort }

  const getToken = () => localStorage.getItem('token') || '';

  const apiCall = async (endpoint, body = {}, method = 'POST') => {
    const opts = {
      method,
      headers: { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' }
    };
    if (method === 'POST') opts.body = JSON.stringify(body);
    const url = method === 'GET' ? `/api/sftp/${endpoint}?${new URLSearchParams(body)}` : `/api/sftp/${endpoint}`;
    const res = await fetch(url, opts);
    return res.json();
  };

  const connect = async () => {
    if (!sftpConfig) return;
    setLoading(true);
    setError(null);
    try {
      const data = await apiCall('connect', sftpConfig);
      if (data.status === 'ok') {
        setSessionId(data.sessionId);
        setConnected(true);
        // Resolve start path: panel state > localStorage > root
        const startPath = initialPath || getStoredPath() || '/';
        if (startPath && startPath !== '/') {
          const listData = await apiCall('list', { sessionId: data.sessionId, path: startPath });
          if (listData.status === 'ok') {
            setFiles(listData.files);
            setCurrentPath(startPath);
          } else {
            setFiles(data.files);
            setCurrentPath('/');
          }
        } else {
          setFiles(data.files);
          setCurrentPath('/');
        }
      } else {
        setError(data.message);
      }
    } catch (e) {
      setError(e.message);
    }
    setLoading(false);
  };

  const navigate = async (dirPath) => {
    setLoading(true);
    try {
      const data = await apiCall('list', { sessionId, path: dirPath });
      if (data.status === 'ok') {
        setFiles(data.files);
        setCurrentPath(dirPath);
        setSelectedFile(null);
        if (onPathChange) onPathChange(dirPath);
        // Persist per credential
        if (credKey) { try { localStorage.setItem(credKey, dirPath); } catch (e) {} }
      }
    } catch (e) {
      setError(e.message);
    }
    setLoading(false);
  };

  const goUp = () => {
    if (currentPath === '/') return;
    const parent = currentPath.split('/').slice(0, -1).join('/') || '/';
    navigate(parent);
  };

  const handleDelete = async (file) => {
    if (!confirm(`Delete ${file.name}?`)) return;
    await apiCall('delete', { sessionId, path: file.id, isDir: file.type === 'folder' });
    navigate(currentPath);
  };

  const handleMkdir = async () => {
    const name = prompt('New folder name:');
    if (!name) return;
    await apiCall('mkdir', { sessionId, path: `${currentPath === '/' ? '' : currentPath}/${name}` });
    navigate(currentPath);
  };

  const handleRename = async (file) => {
    const newName = prompt('New name:', file.name);
    if (!newName || newName === file.name) return;
    const newPath = `${currentPath === '/' ? '' : currentPath}/${newName}`;
    await apiCall('rename', { sessionId, from: file.id, to: newPath });
    navigate(currentPath);
  };

  const handleUpload = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    // Prevent silent overwrite: warn when a file with the same name exists.
    const exists = files.some(f => f.name === file.name && f.type === 'file');
    if (exists && !window.confirm(`El archivo "${file.name}" ya existe. ¿Sobrescribirlo?`)) {
      e.target.value = '';
      return;
    }
    const dir = currentPath;
    const formData = new FormData();
    formData.append('sessionId', sessionId);
    formData.append('path', `${dir === '/' ? '' : dir}/${file.name}`);
    formData.append('file', file);
    e.target.value = '';
    const job = uploadFile('/api/sftp/upload', formData, getToken(), (loaded, total) =>
      setUpload(u => u && { ...u, loaded, total }));
    setUpload({ name: file.name, loaded: 0, total: file.size, abort: job.abort });
    try {
      await job.promise;
      setUpload(null);
      navigate(dir);
    } catch (err) {
      setUpload(null);
      if (!err.aborted) alert(`No se pudo subir "${file.name}": ${err.message}`);
    }
  };

  const handleDownload = async (file) => {
    try {
      const res = await fetch(`/api/sftp/download?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(file.id)}`, {
        headers: { 'Authorization': `Bearer ${getToken()}` }
      });
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e.message);
    }
  };

  // Connect on mount if config provided
  React.useEffect(() => {
    if (sftpConfig && !connected) connect();
  }, [sftpConfig, connected]);

  if (error && !connected) {
    return (
      <div style={styles.container}>
        <div style={styles.error}>
          <span>SFTP Error: {error}</span>
          <button onClick={connect} style={styles.retryBtn}>Retry</button>
        </div>
      </div>
    );
  }

  if (!connected) {
    return (
      <div style={styles.container}>
        <div style={styles.connecting}>
          {loading ? 'Connecting...' : 'Waiting for connection'}
        </div>
      </div>
    );
  }

  const folders = files.filter(f => f.type === 'folder').sort((a, b) => a.name.localeCompare(b.name));
  const regularFiles = files.filter(f => f.type === 'file').sort((a, b) => a.name.localeCompare(b.name));
  const sorted = [...folders, ...regularFiles];

  return (
    <div style={styles.container}>
      {/* Toolbar */}
      <div style={styles.toolbar}>
        <button onClick={goUp} style={styles.toolBtn} disabled={currentPath === '/'}>⬆</button>
        <div style={styles.pathBar}>{currentPath}</div>
        <button onClick={handleMkdir} style={styles.toolBtn}>📁+</button>
        <button onClick={() => fileInputRef.current?.click()} style={styles.toolBtn} disabled={!!upload}>⬆📄</button>
        <button onClick={() => navigate(currentPath)} style={styles.toolBtn}>🔄</button>
        <input ref={fileInputRef} type="file" style={{ display: 'none' }} onChange={handleUpload} />
      </div>

      {upload && (
        <div style={styles.uploadBar}>
          <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {upload.total && upload.loaded >= upload.total
              ? `Guardando ${upload.name}…`
              : `Subiendo ${upload.name} · ${formatBytes(upload.loaded)} de ${formatBytes(upload.total)} (${upload.total ? Math.round(upload.loaded * 100 / upload.total) : 0} %)`}
          </span>
          {!(upload.total && upload.loaded >= upload.total) && <button onClick={upload.abort} style={styles.toolBtn}>Cancelar</button>}
        </div>
      )}

      {/* File list */}
      <div style={styles.fileList}>
        {loading && <div style={styles.loading}>Loading...</div>}
        {sorted.map(file => (
          <div
            key={file.id}
            style={{
              ...styles.fileRow,
              backgroundColor: selectedFile?.id === file.id ? 'rgba(0,255,0,0.1)' : 'transparent'
            }}
            onClick={() => setSelectedFile(file)}
            onDoubleClick={() => {
              if (file.type === 'folder') navigate(file.id);
              else handleDownload(file);
            }}
          >
            <span style={styles.fileIcon}>{file.type === 'folder' ? '📁' : '📄'}</span>
            <span style={styles.fileName}>{file.name}</span>
            <span style={styles.fileDate}>{formatDate(file.date)}</span>
            <span style={styles.fileSize}>{file.type === 'file' ? formatSize(file.size) : ''}</span>
            <div style={styles.fileActions}>
              <button onClick={(e) => { e.stopPropagation(); handleRename(file); }} style={styles.actionBtn}>✏️</button>
              <button onClick={(e) => { e.stopPropagation(); handleDelete(file); }} style={styles.actionBtn}>🗑️</button>
              {file.type === 'file' && (
                <button onClick={(e) => { e.stopPropagation(); handleDownload(file); }} style={styles.actionBtn}>⬇️</button>
              )}
            </div>
          </div>
        ))}
        {sorted.length === 0 && !loading && (
          <div style={styles.empty}>Empty directory</div>
        )}
      </div>
    </div>
  );
}

function formatSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
}

function formatDate(d) {
  if (!d) return '';
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

const styles = {
  container: { width: '100%', height: '100%', backgroundColor: '#1a1a2e', display: 'flex', flexDirection: 'column', color: '#ccc', fontSize: '13px' },
  toolbar: { display: 'flex', alignItems: 'center', gap: '4px', padding: '4px 8px', backgroundColor: '#16213e', borderBottom: '1px solid #333' },
  toolBtn: { padding: '4px 8px', backgroundColor: '#0f3460', color: '#ccc', border: '1px solid #333', borderRadius: '3px', cursor: 'pointer', fontSize: '12px' },
  pathBar: { flex: 1, padding: '4px 8px', backgroundColor: '#0a0a23', borderRadius: '3px', color: '#00ff00', fontFamily: 'monospace', fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  fileList: { flex: 1, overflow: 'auto', padding: '2px 0' },
  fileRow: { display: 'flex', alignItems: 'center', padding: '4px 8px', cursor: 'pointer', borderBottom: '1px solid #1a1a2e', gap: '8px', transition: 'background-color 0.1s' },
  fileIcon: { fontSize: '16px', flexShrink: 0 },
  fileName: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  fileDate: { color: '#666', fontSize: '11px', width: '130px', textAlign: 'right', flexShrink: 0, fontFamily: 'monospace' },
  fileSize: { color: '#666', fontSize: '11px', width: '70px', textAlign: 'right', flexShrink: 0 },
  fileActions: { display: 'flex', gap: '2px', opacity: 0.5 },
  actionBtn: { padding: '2px 4px', backgroundColor: 'transparent', border: 'none', cursor: 'pointer', fontSize: '12px' },
  loading: { padding: '20px', textAlign: 'center', color: '#666' },
  uploadBar: { display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 8px', fontSize: '12px', color: '#ccc', backgroundColor: '#1d2a1d', borderBottom: '1px solid #333' },
  empty: { padding: '40px', textAlign: 'center', color: '#555' },
  connecting: { display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#888' },
  error: { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: '10px', color: '#ff4444' },
  retryBtn: { padding: '6px 16px', backgroundColor: '#333', color: '#ccc', border: '1px solid #555', borderRadius: '4px', cursor: 'pointer' }
};

export default SftpViewer;
