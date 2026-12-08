'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Cluster / HUD view (NamelsMissing fork): the picture ytdec writes for mgu-render (/dev/shm/mgu-video-ridetube,
// MGVF, ytdec src/mgvf.h) also goes to the instrument cluster's middle (cluster-render target `map`, 1088 x 480)
// and/or the head-up display (target `hud`, 800 x 480) as cluster-render video layers (robertnisipeanu/idrive-apps,
// native/cluster-render PROTOCOL.md "Frames"). Nothing is decoded again: each new MGVF slot is scaled down to at
// most 640 wide (nearest neighbour), repacked into the service's 4:2:0 atlas and sent.
//
// Parked only, whatever "Video while driving" says: the app sends `cluster {mode, parked}` with its strict parked
// watch (no speed = moving), and every layer is dropped the moment parked is false, the app goes away, the video
// stops or its picture is switched off. Runs on the unit's Node 8 (ytd.js): no newer syntax.
const fs = require('fs');

const OUTPUTS = {
    cluster: { target: 'map', label: 'Cluster', fps: 15, z: 10 },
    hud: { target: 'hud', label: 'HUD', fps: 10, z: 10 },
};
const MODES = { off: [], cluster: ['cluster'], hud: ['hud'], both: ['cluster', 'hud'] };
const HEAD = 64, MAGIC = 0x4656474d;   // "MGVF"
const MAX_W = 640;                     // what goes to cluster-render: enough for 852 x 480, light on its upload budget
const POLL_MS = 33;
const KEEPALIVE_MS = 2000;             // a paused picture again before the service's stall_ms (6 s)
const CLOSE_AFTER_MS = 8000;

/** Largest rect of aspect a (w/h) inside tw x th, centred, even. */
function fit(tw, th, a) {
    a = a > 0 ? a : 16 / 9;
    let w = tw, h = Math.round(tw / a);
    if (h > th) { h = th; w = Math.round(th * a); }
    w -= w % 2; h -= h % 2;
    return { x: Math.floor((tw - w) / 4) * 2, y: Math.floor((th - h) / 4) * 2, w: w, h: h };
}
function parseTargets(text) {
    const out = {};
    String(text || '').split(',').forEach((part) => {
        const m = /^\s*([a-z0-9_]+):(\d+)x(\d+)\s*$/.exec(part);
        if (m) out[m[1]] = { w: Number(m[2]), h: Number(m[3]) };
    });
    return out;
}
/** The size frames go out at: at most MAX_W wide, w a multiple of 4, h even, the source's aspect. */
function outSize(w, h) {
    let ow = Math.min(MAX_W, w); ow -= ow % 4;
    let oh = Math.round(h * ow / w); oh -= oh % 2;
    return ow >= 16 && oh >= 16 ? { w: ow, h: oh } : null;
}
/**
 * I420 w x h at src (offset off) -> the service's atlas at ow x oh: Y, then U and V side by side in oh/2 rows of
 * ow/2. Nearest neighbour; maps are cached per size. into: reused when it fits.
 */
function scaleToAtlas(src, off, w, h, ow, oh, into, cache) {
    const key = w + 'x' + h + '>' + ow + 'x' + oh;
    let m = cache && cache.key === key ? cache : null;
    if (!m) {
        m = { key: key, xs: new Int32Array(ow), ys: new Int32Array(oh), cxs: new Int32Array(ow >> 1), cys: new Int32Array(oh >> 1) };
        for (let x = 0; x < ow; x++) m.xs[x] = Math.min(w - 1, Math.floor((x + 0.5) * w / ow));
        for (let y = 0; y < oh; y++) m.ys[y] = Math.min(h - 1, Math.floor((y + 0.5) * h / oh));
        for (let x = 0; x < ow >> 1; x++) m.cxs[x] = Math.min((w >> 1) - 1, Math.floor((x + 0.5) * (w >> 1) / (ow >> 1)));
        for (let y = 0; y < oh >> 1; y++) m.cys[y] = Math.min((h >> 1) - 1, Math.floor((y + 0.5) * (h >> 1) / (oh >> 1)));
    }
    const size = ow * oh * 3 / 2;
    const out = into && into.length === size ? into : Buffer.alloc(size);
    const cw = w >> 1, uOff = off + w * h, vOff = uOff + cw * (h >> 1), ocw = ow >> 1, ys = ow * oh;
    if (ow === w && oh === h) {
        src.copy(out, 0, off, off + w * h);
        for (let r = 0; r < oh >> 1; r++) {
            src.copy(out, ys + r * ow, uOff + r * cw, uOff + r * cw + cw);
            src.copy(out, ys + r * ow + ocw, vOff + r * cw, vOff + r * cw + cw);
        }
        return { atlas: out, cache: m };
    }
    for (let y = 0; y < oh; y++) {
        const row = off + m.ys[y] * w, o = y * ow;
        for (let x = 0; x < ow; x++) out[o + x] = src[row + m.xs[x]];
    }
    for (let y = 0; y < oh >> 1; y++) {
        const ur = uOff + m.cys[y] * cw, vr = vOff + m.cys[y] * cw, o = ys + y * ow;
        for (let x = 0; x < ocw; x++) { out[o + x] = src[ur + m.cxs[x]]; out[o + ocw + x] = src[vr + m.cxs[x]]; }
    }
    return { atlas: out, cache: m };
}

/**
 * opts: { file, log(text), active() -> bool (ytdec runs, its picture is on, playing or paused), onRows(rows),
 *         client(app) -> ClusterRender-like (tests), now(), pollMs }
 */
function ClusterFeed(opts) {
    this.o = opts || {};
    this.file = this.o.file || '/dev/shm/mgu-video-ridetube';
    this.log = this.o.log || function () {};
    this.active = this.o.active || function () { return false; };
    this.makeClient = this.o.client || function (app) { return new (require('./cluster_render_client').ClusterRender)(app); };
    this.now = this.o.now || Date.now;
    this.mode = 'off'; this.parked = false;
    this.cr = null; this.ready = false; this.targets = {};
    this.layers = {}; this.byRef = {}; this.targetState = {};
    this.fd = null; this.ino = null; this.lastSeq = null; this.buf = null; this.atlas = null; this.cache = null;
    this.last = null; this.seq = 0; this.idleSince = 0; this.problem = ''; this.timer = null; this.rowsSaid = '';
    this.showing = false;
}
ClusterFeed.prototype.wanted = function () { return MODES[this.mode] || []; };
/** From the app: `cluster {mode, parked}`. Anything but parked === true drops every layer. */
ClusterFeed.prototype.configure = function (mode, parked) {
    mode = MODES[mode] ? mode : 'off';
    parked = parked === true;
    if (mode !== this.mode || parked !== this.parked) this.log('cluster: ' + mode + (parked ? ', parked' : ', not parked'));
    const was = this.mode;
    this.mode = mode; this.parked = parked;
    if (was !== mode) {
        const keep = this.wanted();
        Object.keys(this.layers).forEach((n) => { if (keep.indexOf(n) < 0) this.drop(n, 'turned off'); });
    }
    if (mode !== 'off' && parked) this.start(); else this.halt(mode === 'off' ? 'off' : 'not parked');
    this.say();
};
ClusterFeed.prototype.start = function () {
    if (this.timer) return;
    this.connect();
    this.timer = setInterval(() => { try { this.tick(); } catch (e) { this.log('cluster: ' + e.message); } }, this.o.pollMs || POLL_MS);
};
ClusterFeed.prototype.halt = function (reason) {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.hide(reason);
    this.closeFile();
    this.idleSince = this.now();
    // nothing to show any more: the service connection goes once it has been unused a while (tick or the next start)
    if (this.cr && !this.closeTimer) {
        this.closeTimer = setTimeout(() => {
            this.closeTimer = null;
            if (!this.timer && this.cr) { try { this.cr.close(); } catch (e) { /* gone */ } this.cr = null; this.ready = false; }
        }, CLOSE_AFTER_MS);
        if (this.closeTimer.unref) this.closeTimer.unref();
    }
};
ClusterFeed.prototype.connect = function () {
    if (this.closeTimer) { clearTimeout(this.closeTimer); this.closeTimer = null; }
    if (this.cr) return;
    let cr;
    try { cr = this.cr = this.makeClient('jap_ridetube'); } catch (e) { this.problem = 'cluster-render client: ' + e.message; this.log('cluster: ' + this.problem); return; }
    this.ready = false;
    cr.on('ready', () => {
        this.ready = true; this.problem = '';
        this.targets = parseTargets(cr.targets);
        this.log('cluster: cluster-render ' + cr.backend + ' targets ' + cr.targets);
        if (this.last) this.send(true);
        this.say();
    });
    cr.on('disconnected', () => { this.ready = false; this.say(); });
    cr.on('layer', (ref, state, reason) => {
        const n = this.byRef[ref], l = n && this.layers[n];
        if (!l || (l.state === state && l.reason === (reason || ''))) return;
        l.state = state; l.reason = reason || '';
        this.log('cluster: ' + n + ' ' + state + (reason ? ' (' + reason + ')' : ''));
        this.say();
    });
    cr.on('target', (target, state, holder, reason) => {
        const n = Object.keys(OUTPUTS).filter((k) => OUTPUTS[k].target === target)[0];
        if (n) { this.targetState[n] = { state: state, holder: holder || '', reason: reason || '' }; this.say(); }
    });
    cr.on('refused', (op, ref, reason) => {
        const n = this.byRef[ref];
        this.problem = (n ? OUTPUTS[n].label + ': ' : '') + (reason || 'refused');
        this.log('cluster: refused ' + op + ' ' + this.problem);
        if (n && this.layers[n] && this.layers[n].ref === ref) { delete this.byRef[ref]; this.layers[n].refused = true; this.layers[n].ref = 0; }   // gone on the service side: not dropped again
        this.say();
    });
    cr.connect();
};
ClusterFeed.prototype.closeFile = function () {
    if (this.fd !== null) { try { fs.closeSync(this.fd); } catch (e) { /* gone */ } }
    this.fd = null; this.ino = null; this.lastSeq = null;
};
/** The newest MGVF frame if it is new: {buf, off, w, h} or null. Follows a new file (ytdec restarted). */
ClusterFeed.prototype.read = function () {
    let st;
    try { st = fs.statSync(this.file); } catch (e) { this.closeFile(); return null; }
    if (this.fd === null || st.ino !== this.ino) {
        this.closeFile();
        try { this.fd = fs.openSync(this.file, 'r'); this.ino = st.ino; } catch (e) { return null; }
    }
    const head = Buffer.alloc(HEAD);
    if (fs.readSync(this.fd, head, 0, HEAD, 0) !== HEAD || head.readUInt32LE(0) !== MAGIC) return null;
    const w = head.readUInt32LE(8), h = head.readUInt32LE(12), seq = head.readUInt32LE(16), slot = head.readUInt32LE(20), nslot = head.readUInt32LE(24);
    if (!w || !h || w % 2 || h % 2 || !nslot || slot >= nslot || seq === 0 || seq === this.lastSeq) return null;
    const size = w * h * 3 / 2;
    if (!this.buf || this.buf.length !== size) this.buf = Buffer.alloc(size);
    if (fs.readSync(this.fd, this.buf, 0, size, HEAD + slot * size) !== size) return null;
    // ytdec fills (slot + 1) % nslot next and stores slot only after that, so the slot read here stays whole
    this.lastSeq = seq;
    return { buf: this.buf, off: 0, w: w, h: h };
};
ClusterFeed.prototype.tick = function () {
    const now = this.now();
    if (!this.active()) { if (this.showing) this.hide('no picture'); return; }
    const f = this.read();
    if (f) {
        const o = outSize(f.w, f.h);
        if (!o) return;
        const r = scaleToAtlas(f.buf, f.off, f.w, f.h, o.w, o.h, this.atlas, this.cache);
        this.atlas = r.atlas; this.cache = r.cache;
        this.last = { w: o.w, h: o.h, at: now };
        this.send(false);
    } else if (this.last && now - this.last.at > KEEPALIVE_MS) {
        this.last.at = now;
        this.send(true);
    }
};
ClusterFeed.prototype.make = function (n, w, h) {
    const out = OUTPUTS[n], size = this.targets[out.target];
    if (!size) {
        if (!this.layers[n]) {
            this.layers[n] = { ref: 0, refused: true, state: 'error', reason: 'no ' + out.target + ' on this car' };
            this.log('cluster: no ' + out.target + ' target (' + (this.cr && this.cr.targets) + ')');
        }
        return null;
    }
    const r = fit(size.w, size.h, w / h);
    const ref = this.cr.video({ target: out.target, klass: 'content', z: out.z, x: r.x, y: r.y, w: r.w, h: r.h,
        vw: w, vh: h, fps: out.fps, contend: true, stall_ms: 6000 });
    if (!ref) { this.layers[n] = { ref: 0, refused: true, state: 'error', reason: 'refused by the client' }; return null; }
    this.byRef[ref] = n;
    this.layers[n] = { ref: ref, vw: w, vh: h, due: 0, state: 'waiting', reason: '', rect: r };
    this.log('cluster: ' + n + ' on ' + out.target + ' ' + r.w + 'x' + r.h + '+' + r.x + '+' + r.y + ' from ' + w + 'x' + h);
    return this.layers[n];
};
ClusterFeed.prototype.drop = function (n, reason) {
    const l = this.layers[n];
    if (!l) return;
    if (l.ref && this.cr) { try { this.cr.drop(l.ref); } catch (e) { /* gone */ } delete this.byRef[l.ref]; }
    delete this.layers[n]; delete this.targetState[n];
    this.log('cluster: ' + n + ' dropped' + (reason ? ' (' + reason + ')' : ''));
};
ClusterFeed.prototype.hide = function (reason) {
    Object.keys(this.layers).forEach((n) => this.drop(n, reason));
    this.last = null; this.lastSeq = null; this.showing = false;
    this.say();
};
ClusterFeed.prototype.send = function (force) {
    if (!this.cr || !this.ready || !this.last) return;
    const now = this.now(), w = this.last.w, h = this.last.h;
    this.wanted().forEach((n) => {
        let l = this.layers[n];
        if (l && l.refused) return;
        if (l && (l.vw !== w || l.vh !== h)) { this.drop(n, 'size changed'); l = null; }
        if (!l) l = this.make(n, w, h);
        if (!l) return;
        const every = 1000 / OUTPUTS[n].fps;
        if (!force && l.due && now < l.due - 2) return;
        if (this.cr.frame(l.ref, this.atlas, ++this.seq)) {
            l.due = l.due && now - l.due < every ? l.due + every : now + every;
            this.showing = true;
        }
    });
};
/** One row per wanted output (for the app's info line and the log). */
ClusterFeed.prototype.rows = function () {
    return this.wanted().map((n) => {
        const out = OUTPUTS[n], l = this.layers[n], t = this.targetState[n];
        let state, text;
        if (!this.parked) { state = 'wait'; text = 'parked only'; }
        else if (!this.cr || !this.ready) { state = 'bad'; text = 'cluster-render is not running (comes with Waze on Cluster)'; }
        else if (!l) { state = 'wait'; text = 'shows while a video plays'; }
        else if (l.refused || l.state === 'error') { state = 'bad'; text = l.reason || this.problem || 'refused'; }
        else if (l.state === 'shown') { state = 'ok'; text = 'shown'; }
        else { state = 'wait'; text = t && t.holder ? 'held by ' + t.holder : 'waiting for the ' + out.label.toLowerCase(); }
        return { name: n, label: out.label, state: state, text: text };
    });
};
ClusterFeed.prototype.say = function () {
    if (!this.o.onRows) return;
    const rows = this.rows(), s = JSON.stringify(rows);
    if (s === this.rowsSaid) return;
    this.rowsSaid = s;
    try { this.o.onRows(rows); } catch (e) { /* the app is gone */ }
};
ClusterFeed.prototype.close = function () {
    this.mode = 'off'; this.parked = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.closeTimer) { clearTimeout(this.closeTimer); this.closeTimer = null; }
    Object.keys(this.layers).forEach((n) => this.drop(n, 'service stops'));
    this.closeFile();
    if (this.cr) { try { this.cr.close(); } catch (e) { /* gone */ } this.cr = null; }
};

module.exports = { ClusterFeed: ClusterFeed, OUTPUTS: OUTPUTS, MODES: MODES, fit: fit, parseTargets: parseTargets, outSize: outSize, scaleToAtlas: scaleToAtlas };
