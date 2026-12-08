'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// (fork) The repo tree the MGU Store follows (mgu-repo.json on main): every entry's manifest matches it, the
// repo-tree tool store/jap-ridetube-d names only files inside its folder (the Store's rule) and each copy there is
// its source byte for byte (tools/stage_store.py), ytdec / ytdlp.pyz are there, and the app builds with
// kit/tools/build.py when an oap-sdk folder is present. node native/jap-ridetube-d/test/test_store_tree.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..', '..', '..');
const read = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const repo = read('mgu-repo.json');
assert.strictEqual(repo.schema, 1);
const by = {};
repo.components.forEach((c) => { by[c.id] = c; });
const safe = (p) => typeof p === 'string' && p && !path.isAbsolute(p) && p.split('/').indexOf('..') < 0;

// the app
const app = by.jap_ridetube, spec = read('apps/jap_ridetube/app.json');
assert.strictEqual(app.version, spec.version, 'app version = app.json');
assert.strictEqual(app.path, 'apps/jap_ridetube');
assert.deepStrictEqual([app.build.python, app.build.sdk, app.build.output], ['kit/tools/build.py', 'oap-sdk', 'dist/{id}@{version}.tgz']);
app.build.shared.forEach((p) => assert.ok(fs.existsSync(path.join(ROOT, p)), 'shared ' + p));
assert.ok(fs.statSync(path.join(ROOT, app.path, app.icon)).size <= 128 * 1024, 'icon at most 128 KiB');

// the service: source manifest, staged manifest, catalog entry, ytd.js agree
const src = read('native/jap-ridetube-d/component.json'), staged = read('store/jap-ridetube-d/component.json'), d = by['jap-ridetube-d'];
const ytd = fs.readFileSync(path.join(ROOT, 'native/jap-ridetube-d/ytd.js'), 'utf8');
assert.strictEqual(ytd.match(/const VERSION = '([^']+)'/)[1], src.version, 'ytd.js VERSION');
[staged.version, d.version, app.requires['jap-ridetube-d']].forEach((v) => assert.strictEqual(v, src.version));
assert.strictEqual(d.path, 'store/jap-ridetube-d');
assert.deepStrictEqual(d.requires, src.requires);
const strip = (c) => { const o = Object.assign({}, c); delete o.files; delete o.units; return o; };
assert.deepStrictEqual(strip(staged), strip(src), 'staged manifest = source manifest but files / units');
assert.deepStrictEqual(staged.files.map((f) => f.path), src.files.map((f) => f.path), 'the same files');
staged.files.forEach((f, i) => {
    assert.ok(safe(f.path) && !f.from, 'inside the folder: ' + f.path);
    assert.strictEqual(f.mode, src.files[i].mode);
    const here = path.join(ROOT, 'store/jap-ridetube-d', f.path);
    assert.ok(fs.statSync(here).isFile(), f.path);
    if (f.path === 'ytdec' || f.path === 'ytdlp.pyz') return;   // built (stage_store.py --prebuilt)
    const from = path.normalize(path.join(ROOT, 'native/jap-ridetube-d', src.files[i].from || f.path));
    assert.ok(fs.readFileSync(here).equals(fs.readFileSync(from)), 'store copy of ' + f.path + ' is stale: python3 tools/stage_store.py');
});
assert.ok(fs.readFileSync(path.join(ROOT, 'store/jap-ridetube-d/ytdec')).slice(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])), 'ytdec is an ELF');
(staged.units || []).forEach((u, i) => {
    assert.ok(safe(u.from));
    assert.ok(fs.readFileSync(path.join(ROOT, 'store/jap-ridetube-d', u.from))
        .equals(fs.readFileSync(path.join(ROOT, 'native/jap-ridetube-d', src.units[i].from))), 'unit ' + u.name);
});

// the touch tool: its own folder, files inside it
const t = by['mgu-render-id7-touch'], tc = read(t.path + '/component.json');
assert.strictEqual(t.version, tc.version);
(tc.files || []).concat(tc.dropins || []).forEach((f) => {
    assert.ok(safe(f.from || f.path) && fs.existsSync(path.join(ROOT, t.path, f.from || f.path)), (f.from || f.path));
});

// the app builds as the head unit builds it (needs a local oap-sdk, never committed)
if (fs.existsSync(path.join(ROOT, 'oap-sdk', 'index.js'))) {
    cp.execFileSync('python3', ['kit/tools/build.py', 'jap_ridetube'], { cwd: ROOT, stdio: 'ignore' });
    assert.ok(fs.existsSync(path.join(ROOT, 'dist', 'jap_ridetube@' + spec.version + '.tgz')), 'build output');
    console.log('store tree: ok (app built with the local oap-sdk)');
} else console.log('store tree: ok (no oap-sdk here: app build not run)');
