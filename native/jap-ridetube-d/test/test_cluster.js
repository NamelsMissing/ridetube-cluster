'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// (fork) cluster.js: the MGVF reader, scaling into cluster-render's atlas, layer placement by aspect, frame rates,
// parked-only, the picture's gate, keep-alive, refusals and rows. node test/test_cluster.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { ClusterFeed, fit, outSize, scaleToAtlas } = require('../cluster.js');
const { ClusterRender } = require('../cluster_render_client.js');

class FakeClient extends EventEmitter {
    constructor(targets) { super(); this.targets = targets || 'map:1088x480,panel:1920x720,hud:800x480'; this.backend = 'id7'; this.made = []; this.frames = []; this.dropped = []; this.next = 1; this.closed = false; }
    connect() { this.connected = true; }
    close() { this.closed = true; }
    video(o) { const ref = this.next++; this.made.push(Object.assign({ ref: ref }, o)); return ref; }
    frame(ref, atlas, id) { this.frames.push({ ref: ref, bytes: atlas.length, y0: atlas[0], id: id }); return true; }
    drop(ref) { this.dropped.push(ref); }
}
/** An MGVF file as ytdec writes it: 64-byte head, nslot I420 frames; every Y byte of a frame = its value. */
function mgvf(file, w, h, nslot) {
    const size = w * h * 3 / 2, b = Buffer.alloc(64 + nslot * size);
    [0x4656474d, 1, w, h, 0, 0, nslot, 1, 0].forEach((v, i) => b.writeUInt32LE(v, i * 4));
    fs.writeFileSync(file, b);
    let seq = 0, slot = 0;
    return function put(value) {
        slot = (slot + 1) % nslot;
        const fd = fs.openSync(file, 'r+'), f = Buffer.alloc(size, 128);
        f.fill(value, 0, w * h);
        fs.writeSync(fd, f, 0, size, 64 + slot * size);
        const hb = Buffer.alloc(8); hb.writeUInt32LE(++seq, 0); hb.writeUInt32LE(slot, 4);
        fs.writeSync(fd, hb, 0, 8, 16);
        fs.closeSync(fd);
    };
}

// geometry and scaling
assert.deepStrictEqual(fit(1088, 480, 16 / 9), { x: 118, y: 0, w: 852, h: 480 });
assert.deepStrictEqual(fit(800, 480, 16 / 9), { x: 0, y: 14, w: 800, h: 450 });
assert.deepStrictEqual(fit(1088, 480, 9 / 16), { x: 408, y: 0, w: 270, h: 480 }, 'a Short stands upright in the middle');
assert.deepStrictEqual(outSize(1280, 720), { w: 640, h: 360 });
assert.deepStrictEqual(outSize(426, 240), { w: 424, h: 238 });
{
    const w = 8, h = 4, src = Buffer.alloc(w * h * 3 / 2);
    for (let i = 0; i < w * h; i++) src[i] = i;
    for (let i = 0; i < 8; i++) { src[32 + i] = 100 + i; src[40 + i] = 200 + i; }
    const same = scaleToAtlas(src, 0, w, h, w, h).atlas;
    assert.deepStrictEqual(Array.from(same.slice(32, 40)), [100, 101, 102, 103, 200, 201, 202, 203], 'U row, then V row');
    const half = scaleToAtlas(src, 0, w, h, 4, 2).atlas;
    assert.strictEqual(half.length, 12);
    assert.deepStrictEqual(Array.from(half.slice(0, 4)), [9, 11, 13, 15], 'nearest neighbour, pixel centres');
    assert.deepStrictEqual(Array.from(half.slice(8, 12)), [105, 107, 205, 207], "chroma row 1 of 2: pixel centres too");
    const cr = new ClusterRender('t'), ref = cr.video({ target: 'map', vw: 640, vh: 360 });
    assert.strictEqual(cr.frameBytes(ref), scaleToAtlas(Buffer.alloc(1280 * 720 * 3 / 2), 0, 1280, 720, 640, 360).atlas.length, 'the size the service takes');
}

// the feed
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-cluster-')), file = path.join(dir, 'mgu-video-ridetube');
const put = mgvf(file, 1280, 720, 3);
let t = 1000, active = true, client = null;
const rowsSaid = [], logs = [];
const feed = new ClusterFeed({ file: file, pollMs: 1e9, now: () => t, active: () => active, log: (s) => logs.push(s),
    client: () => (client = new FakeClient()), onRows: (r) => rowsSaid.push(r) });
feed.configure('both', false);
assert.strictEqual(client, null, 'not parked: nothing connects');
feed.configure('both', true);
assert.ok(client && client.connected);
put(10); feed.tick();
assert.strictEqual(client.made.length, 0, 'nothing before the service said hello');
client.emit('ready');
assert.deepStrictEqual(client.frames.map((f) => f.y0), [10, 10], 'the picture read before the hello goes out with it');
client.frames.length = 0;
t += 100; put(20); feed.tick();
assert.deepStrictEqual(client.made.map((l) => [l.target, l.x, l.y, l.w, l.h, l.vw, l.vh, l.fps, l.contend]),
    [['map', 118, 0, 852, 480, 640, 360, 15, true], ['hud', 0, 14, 800, 450, 640, 360, 10, true]]);
assert.ok(client.frames.every((f) => f.bytes === 640 * 360 * 3 / 2 && f.y0 === 20), 'the newest slot, scaled');
// the same seq is not sent again; a new one is, at 15 / 10 fps
client.frames.length = 0; feed.tick(); assert.strictEqual(client.frames.length, 0);
for (let i = 0; i < 30; i++) { t += 1000 / 30; put(30 + i); feed.tick(); }
const per = (ref) => client.frames.filter((f) => f.ref === ref).length;
assert.ok(per(1) >= 14 && per(1) <= 16, 'cluster ~15 a second, got ' + per(1));
assert.ok(per(2) >= 9 && per(2) <= 11, 'HUD ~10 a second, got ' + per(2));
// paused: no new seq, the last picture again every 2 s
client.frames.length = 0; t += 2500; feed.tick();
assert.strictEqual(client.frames.length, 2, 'keep-alive');
// rows
client.emit('layer', 1, 'shown', '');
client.emit('refused', 'layer', 2, 'too many video buffers on the display');
const last = rowsSaid[rowsSaid.length - 1];
assert.deepStrictEqual(last.map((r) => [r.name, r.state]), [['cluster', 'ok'], ['hud', 'bad']]);
assert.ok(/video buffers/.test(last[1].text));
// the picture switched off (driving lock, player left, stopped): dropped at once
active = false; feed.tick();
assert.deepStrictEqual(client.dropped, [1], 'the shown layer dropped (the refused one was gone already)');
assert.deepStrictEqual(Object.keys(feed.layers), []);
active = true; put(99); feed.tick();
assert.strictEqual(client.made.length, 4, 'back: both layers made again (a refused HUD is tried again with the next picture)');
// a new ytdec file (another inode), another size: layers follow
fs.unlinkSync(file);
const put2 = mgvf(file, 406, 720, 3); put2(50); t += 100; feed.tick();
const lastMade = client.made[client.made.length - 1];
assert.deepStrictEqual([lastMade.vw, lastMade.vh, lastMade.w, lastMade.h], [404, 716, 270, 480], 'a Short, upright');
// not parked any more: every layer goes at once
client.dropped.length = 0;
feed.configure('both', false);
assert.ok(client.dropped.length >= 1 && Object.keys(feed.layers).length === 0);
put2(51); feed.tick();
assert.strictEqual(feed.timer, null, 'the poll stops');
// off and close
feed.configure('cluster', true); feed.configure('off', true);
feed.close();
assert.ok(client.closed);
// a car with no HUD target
const f2 = new ClusterFeed({ file: file, pollMs: 1e9, now: () => t, active: () => true, client: () => (client = new FakeClient('map:1088x480')) });
f2.configure('hud', true); client.emit('ready'); put2(60); f2.tick();
assert.strictEqual(client.made.length, 0);
assert.ok(/no hud/.test(f2.rows()[0].text));
f2.close();
fs.rmSync ? fs.rmSync(dir, { recursive: true, force: true }) : null;
console.log('cluster: ok');
