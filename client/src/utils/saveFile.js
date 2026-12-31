// Handing a file to whoever is reading: the browser downloads it; the Android
// app, whose WebView cannot, gets it in pieces and puts it in Descargas.

const inApp = () => typeof window !== 'undefined' && !!window.muxtermNative;
export const appSavesFiles = () => inApp() && !!window.muxtermNative.saveBegin;
// App 0.8 and earlier: opening or downloading there leaves a blank screen.
export const appTooOld = () => inApp() && !window.muxtermNative.saveBegin;
export const OLD_APP = 'Actualiza la app de muxterm para abrir archivos';

const PIECE = 768 * 1024;

const base64 = (blob) => new Promise((done, fail) => {
  const r = new FileReader();
  r.onload = () => done(r.result.slice(r.result.indexOf(',') + 1));
  r.onerror = () => fail(new Error('No se pudo leer el archivo'));
  r.readAsDataURL(blob);
});

async function toApp(blob, name, open) {
  const app = window.muxtermNative;
  const id = app.saveBegin(name, blob.type || '');
  if (!id) throw new Error('El teléfono no dejó guardar el archivo');
  try {
    for (let at = 0; at < blob.size; at += PIECE) {
      if (!app.saveChunk(id, await base64(blob.slice(at, at + PIECE)))) throw new Error('No se pudo guardar: revisa el espacio del teléfono');
    }
  } catch (e) {
    app.saveAbort(id);
    throw e;
  }
  if (!app.saveEnd(id, !!open)) throw new Error('No se pudo guardar el archivo');
}

// `open` only matters in the app: show it once saved, not just keep it.
export async function saveFile(blob, name, { open = false } = {}) {
  if (appTooOld()) throw new Error(OLD_APP);
  if (appSavesFiles()) return toApp(blob, name, open);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}
