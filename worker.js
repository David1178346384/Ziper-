// Läuft als Web Worker, hinter 7zz.js und 7zz-wasm.js. Kein Netzwerkzugriff.
let compiled;
const wasm = () => compiled ??= WebAssembly.compile(Uint8Array.from(atob(WASM_B64), c => c.charCodeAt(0)));

async function run(args, mounts, onP) {
  const mod = await wasm();
  const lines = []; let buf = [], last = -1;
  const out = c => {
    if (c === null) return;
    c &= 255;
    if (c === 10) { lines.push(new TextDecoder().decode(new Uint8Array(buf))); buf = []; return; }
    if (c === 37 && onP) { // "%": Fortschritt
      const m = /(\d{1,3})$/.exec(String.fromCharCode(...buf.slice(-4)));
      if (m && +m[1] !== last) onP(last = +m[1]);
    }
    if (c === 8 || c === 13) { buf = []; return; }
    buf.push(c);
  };
  const m = await SevenZip({
    stdin: () => null, stdout: out, stderr: out, quit: () => {},
    instantiateWasm: (info, ok) => { WebAssembly.instantiate(mod, info).then(i => ok(i, mod)); return {}; }
  });
  const FS = m.FS;
  FS.mkdir('/out');
  for (const [dir, items] of Object.entries(mounts)) {
    FS.mkdir(dir);
    FS.mount(m.WORKERFS, { blobs: items.map(i => ({ name: i.path, data: i.blob })) }, dir);
    for (const i of items) if (i.mtime) {
      const n = FS.lookupPath(dir + '/' + i.path).node; n.mtime = n.atime = n.ctime = i.mtime;
    }
  }
  if (mounts['/src']) FS.chdir('/src');
  let code;
  try { code = m.callMain(args); } catch (e) { code = 99; lines.push('memory ' + e); }
  if (buf.length) out(10);
  return { code, lines, FS };
}

function fail(r) {
  const t = r.lines.join('\n');
  const e = new Error(t.slice(-600));
  e.code = /wrong password|encrypted archive/i.test(t) ? 'pw'
    : /can.?t allocate|memory|out of bounds/i.test(t) ? 'mem'
    : /unsupported method/i.test(t) ? 'method'
    : /missing volume|unexpected end/i.test(t) ? 'cut'
    : /open as archive|as \[|not archive/i.test(t) ? 'noarc' : 'other';
  return e;
}

// Dateien aus dem Arbeitsspeicher von 7-Zip holen, ohne sie doppelt zu halten
function collect(FS, dir = '/out', rel = '') {
  const res = [];
  for (const n of FS.readdir(dir)) {
    if (n === '.' || n === '..') continue;
    const p = dir + '/' + n, st = FS.lstat(p);
    if (FS.isDir(st.mode)) res.push(...collect(FS, p, rel + n + '/'));
    else if (FS.isFile(st.mode)) {
      const node = FS.lookupPath(p).node;
      const data = node.contents ? node.contents.subarray(0, node.usedBytes) : new Uint8Array();
      res.push({ path: rel + n, blob: new Blob([data]), mtime: +st.mtime });
      FS.unlink(p);
    }
  }
  return res;
}

const ops = {
  async list({ files, main, pw }) {
    const r = await run(['l', '-slt', '-p' + pw, '--', '/in/' + main], { '/in': files });
    if (r.code > 1) throw fail(r);
    const start = r.lines.findIndex(l => l.startsWith('----------'));
    const head = {}, entries = [];
    r.lines.slice(0, start < 0 ? undefined : start).forEach(l => { const i = l.indexOf(' = '); if (i > 0) head[l.slice(0, i)] = l.slice(i + 3); });
    let cur = null;
    if (start >= 0) for (const l of r.lines.slice(start + 1)) {
      if (!l.trim()) { cur = null; continue; }
      const i = l.indexOf(' = ');
      if (i < 0) { if (cur && !l.endsWith(' =')) cur = null; continue; }
      if (!cur) entries.push(cur = {});
      cur[l.slice(0, i)] = l.slice(i + 3);
    }
    return { type: head.Type || '', method: head.Method || '', entries: entries.filter(e => 'Path' in e || 'Size' in e).map(e => ({
      path: e.Path ?? null, size: +e.Size || 0, date: (e.Modified || '').slice(0, 16),
      dir: e.Folder === '+' || /^D/.test(e.Attributes || ''), enc: e.Encrypted === '+' })) };
  },
  async extract({ files, main, pw, only }, onP) {
    const a = ['x', '-y', '-spd', '-bsp1', '-p' + pw, '-o/out'];
    if (only != null) a.push('-i!' + only);
    const r = await run([...a, '--', '/in/' + main], { '/in': files }, onP);
    if (r.code > 1) throw fail(r);
    return collect(r.FS);
  },
  async create({ items, name, type, level, pw, hide }, onP) {
    const a = ['a', '-t' + type, '-y', '-mmt=1', '-bsp1'];
    a.push('-mx=' + { store: 0, normal: 5, max: 9 }[level]);
    if (type === '7z' && level !== 'store') a.push(level === 'max' ? '-md=32m' : '-md=16m');
    if (type === 'zip') a.push('-mcu=on');
    if (pw) { a.push('-p' + pw); a.push(type === 'zip' ? '-mem=AES256' : '-mhe=' + (hide ? 'on' : 'off')); }
    const r = await run([...a, '--', '/out/' + name, '*'], { '/src': items }, onP);
    if (r.code > 0) throw fail(r);
    return collect(r.FS)[0].blob;
  },
  async test({ files, main, pw }, onP) {
    const r = await run(['t', '-bsp1', '-p' + pw, '--', '/in/' + main], { '/in': files }, onP);
    if (r.code > 0) throw fail(r);
    return true;
  }
};
onmessage = async ({ data: { id, op, arg } }) => {
  try { postMessage({ id, ok: await ops[op](arg, p => postMessage({ id, p })) }); }
  catch (e) { postMessage({ id, err: e.code || 'other', msg: String(e.message || e) }); }
};
