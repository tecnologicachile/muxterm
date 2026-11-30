// Upload one file with progress. fetch() cannot report how much of the body
// went out, so this is XMLHttpRequest.
//
// Returns { promise, abort }. The promise resolves with the server's JSON
// when it says status "ok" and rejects with a readable Error otherwise
// (err.aborted is true when abort() ended it).

export function uploadFile(url, form, token, onProgress) {
  const xhr = new XMLHttpRequest();
  const promise = new Promise((resolve, reject) => {
    xhr.open('POST', url);
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded, e.total); };
    xhr.onload = () => {
      let d = null;
      try { d = JSON.parse(xhr.responseText); } catch (e) { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && d && d.status === 'ok') return resolve(d);
      const why = (d && (d.message || d.error))
        || (xhr.status === 413 ? 'El archivo es demasiado grande para el servidor' : `El servidor respondió con error ${xhr.status}`);
      reject(new Error(why));
    };
    xhr.onerror = () => reject(new Error('Se cortó la conexión durante la subida'));
    xhr.onabort = () => { const e = new Error('Subida cancelada'); e.aborted = true; reject(e); };
    xhr.send(form);
  });
  return { promise, abort: () => xhr.abort() };
}

export function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const v = bytes / Math.pow(1024, i);
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
