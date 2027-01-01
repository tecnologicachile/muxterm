// node scripts/test-workspace-merge.js
// Devices sharing one workspace through the real server module.
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.join(__dirname, '..');
const sync = require('../server/workspace-sync');
const body = f => fs.readFileSync(path.join(root, f), 'utf8').replace(/^\/\/ .*same file.*$/m, '').replace(/^(module\.exports =|export) /m, '');
assert.strictEqual(body('server/workspace-merge.js'), body('client/src/utils/workspaceMerge.js'), 'las dos copias difieren');

const copy = x => JSON.parse(JSON.stringify(x));
function world() {
  let saved = null; const socks = [];
  const db = { getWorkspaceLayout: () => saved && copy(saved), saveWorkspaceLayout: (u, l) => { saved = copy(l); } };
  const userId = Math.random();
  const connect = () => {
    const on = {}, got = [];
    const s = { userId, join() {}, emit: (e, d) => got.push([e, copy(d)]), on: (e, f) => { on[e] = f; },
      to: () => ({ emit: (e, d) => socks.filter(x => x !== s).forEach(x => x.got.push([e, copy(d)])) }) };
    const dev = { got, ask: () => on['get-workspace'](), send: (d) => { let r; on['update-workspace'](copy(d), x => { r = x; }); return r; } };
    s.got = got; socks.push(s); sync(null, s, db, { error: (m, e) => { throw e; } });
    return dev;
  };
  return { connect, get: () => saved, set: l => { saved = copy(l); } };
}
const P = (id, x) => ({ id, terminalId: 't-' + id, name: id, windowId: 'w1', ...x });
const L = (panels, minimizedPanels = [], windows = [{ id: 'w1', name: 'V1' }]) => ({ panels, minimizedPanels, windows, activePanel: panels[0].id });
const ids = l => l.panels.map(p => p.id).join() + '|' + l.minimizedPanels.map(p => p.id).join();
const rev = d => d.got.filter(g => g[1]._rev).pop()[1]._rev;
let n = 0; const t = (name, f) => { f(); n++; console.log('OK   ', name); };

t('un dispositivo atrasado no borra el panel nuevo', () => {
  const w = world(); w.set(L([P('a'), P('b')])); const pc = w.connect(), cel = w.connect(); const v = rev(cel);
  pc.send({ ...L([P('a'), P('b'), P('c')]), _seen: rev(pc) });
  assert.strictEqual(cel.got.pop()[0], 'workspace-sync');
  const r = cel.send({ ...L([P('a'), P('b')]), activePanel: 'b', _seen: v });
  assert.strictEqual(ids(w.get()), 'a,b,c|'); assert.strictEqual(w.get().activePanel, 'b'); assert.strictEqual(ids(r.layout), 'a,b,c|');
});
t('cliente antiguo que reconecta: tampoco lo borra, y luego sí puede cerrar', () => {
  const w = world(); w.set(L([P('a'), P('b'), P('c')])); const old = w.connect();
  old.send(L([P('a'), P('b')])); assert.strictEqual(ids(w.get()), 'a,b,c|');
  old.send(L([P('a')])); assert.strictEqual(ids(w.get()), 'a,c|');
});
t('cliente antiguo recién abierto cierra un panel', () => {
  const w = world(); w.set(L([P('a'), P('b')])); const old = w.connect(); old.ask(); old.send(L([P('a')])); assert.strictEqual(ids(w.get()), 'a|');
});
t('lo cerrado no vuelve desde un atrasado, nuevo o antiguo', () => {
  const w = world(); w.set(L([P('a'), P('b')])); const pc = w.connect(), cel = w.connect(), old = w.connect(); const v = rev(cel);
  pc.send({ ...L([P('a')]), _seen: rev(pc) });
  cel.send({ ...L([P('a'), P('b')]), _seen: v }); old.send(L([P('a'), P('b')]));
  assert.strictEqual(ids(w.get()), 'a|');
});
t('minimizar en uno y renombrar en otro: quedan los dos', () => {
  const w = world(); w.set(L([P('a'), P('b')])); const x = w.connect(), y = w.connect(); const v = rev(y);
  x.send({ ...L([P('a')], [P('b')]), _seen: rev(x) }); y.send({ ...L([P('a'), P('b', { name: 'nuevo' })]), _seen: v });
  assert.strictEqual(ids(w.get()), 'a|b'); assert.strictEqual(w.get().minimizedPanels[0].name, 'nuevo');
});
t('ventana cerrada allá: su panel no queda perdido', () => {
  const w = world(), W = [{ id: 'w1', name: '1' }, { id: 'w2', name: '2' }]; w.set(L([P('a')], [], W)); const x = w.connect(), y = w.connect(); const v = rev(y);
  x.send({ ...L([P('a')]), _seen: rev(x) }); y.send({ ...L([P('a'), P('c', { windowId: 'w2' })], [], W), _seen: v });
  assert.strictEqual(w.get().windows.length, 1); assert.strictEqual(w.get().panels[1].windowId, 'w1');
});
t('cambiar de panel o de vista no avisa a los demás', () => {
  const w = world(); w.set(L([P('a'), P('b')])); const x = w.connect(), y = w.connect(); const k = y.got.length;
  const r = x.send({ ...L([P('a', { chatView: true }), P('b')]), activePanel: 'b', _seen: rev(x) });
  assert.strictEqual(y.got.length, k); assert.strictEqual(w.get().panels[0].chatView, true);
  y.send({ ...L([P('a'), P('b', { name: 'z' })]), _seen: rev(y) }); assert.strictEqual(w.get().panels[0].chatView, true);
  x.send({ ...L([P('a', { chatView: false }), P('b')]), _seen: r.rev }); assert.strictEqual(w.get().panels[0].chatView, false); assert.strictEqual(w.get().panels[1].name, 'z');
});
t('la carpeta que anota el servidor no retrocede', () => {
  const w = world(); w.set(L([P('a', { lastCwd: '/v' })])); const x = w.connect(); w.set(L([P('a', { lastCwd: '/n' })]));
  x.send({ ...L([P('a', { lastCwd: '/v', name: 'q' })]), _seen: rev(x) }); assert.strictEqual(w.get().panels[0].lastCwd, '/n');
});
t('reordenar se respeta', () => {
  const w = world(); w.set(L([P('a'), P('b')])); const x = w.connect(); x.send({ ...L([P('b'), P('a')]), _seen: rev(x) }); assert.strictEqual(ids(w.get()), 'b,a|');
});
t('usuario nuevo, sin nada guardado', () => { const w = world(); const x = w.connect(); x.ask(); x.send(L([P('a')])); assert.strictEqual(ids(w.get()), 'a|'); assert.ok(!('_rev' in w.get())); });
console.log(`TODO OK (${n})`);
