#!/usr/bin/env python3
"""(fork) Lays out store/jap-ridetube-d: the service as an MGU Store repo-tree tool, so the Store can follow this
repository's main branch (mgu-repo.json) instead of a `catalog` release. A repo-tree tool's component.json may only
name files inside its own folder, so the folder holds copies: every source file from native/jap-ridetube-d (and the
licences, kit/tools/oapgen/gen.js), plus the two built files, ytdec and ytdlp.pyz.

The built files come from --prebuilt <folder> (a jap-ridetube-d tool kit's files/, e.g. upstream's
jap-ridetube-d@0.5.12.tgz from JustAnotherPU/ridetube's catalog release, or this repo's own native/jap-ridetube-d
build/); without it the ones already in store/jap-ridetube-d stay. ytdec is unchanged in this fork.

    python3 tools/stage_store.py [--prebuilt DIR]
native/jap-ridetube-d/test/test_store_tree.js checks that the copies match their sources.
"""
import argparse, json, os, shutil, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'native', 'jap-ridetube-d')
OUT = os.path.join(ROOT, 'store', 'jap-ridetube-d')
BUILT = ('ytdec', 'ytdlp.pyz')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--prebuilt', help='folder holding ytdec and ytdlp.pyz')
    a = ap.parse_args()
    comp = json.load(open(os.path.join(SRC, 'component.json')))
    os.makedirs(OUT, exist_ok=True)
    keep = {}
    for name in BUILT:
        src = os.path.join(a.prebuilt, name) if a.prebuilt else os.path.join(OUT, name)
        if not os.path.isfile(src):
            sys.exit('stage_store.py: no %s (give --prebuilt)' % src)
        keep[name] = open(src, 'rb').read()
    shutil.rmtree(OUT)
    os.makedirs(OUT)
    files = []
    for f in comp['files']:
        p = f['path']
        if p in BUILT:
            data = keep[p]
        else:
            data = open(os.path.normpath(os.path.join(SRC, f.get('from', p))), 'rb').read()
        dst = os.path.join(OUT, p)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        open(dst, 'wb').write(data)
        os.chmod(dst, int(f['mode'], 8))
        files.append({'path': p, 'mode': f['mode']})
    units = []
    for u in comp.get('units', []):
        dst = os.path.join(OUT, 'systemd', u['name'])
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy(os.path.join(SRC, u['from']), dst)
        units.append({'name': u['name'], 'from': 'systemd/' + u['name']})
    out = dict(comp)
    out['files'] = files
    if units:
        out['units'] = units
    with open(os.path.join(OUT, 'component.json'), 'w') as fh:
        json.dump(out, fh, indent=2, ensure_ascii=False)
        fh.write('\n')
    print('store/jap-ridetube-d %s: %d files, %d units' % (comp['version'], len(files), len(units)))


if __name__ == '__main__':
    main()
