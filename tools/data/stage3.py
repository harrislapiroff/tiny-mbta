import pickle, math, struct, json, gzip, collections, sys, os
import numpy as np
import shapely
from shapely.geometry import box, Polygon, LineString, MultiPolygon
from shapely.strtree import STRtree
import mapbox_earcut as earcut
from process_common import *

ground = pickle.load(open('ground.pkl', 'rb'))
out_b, lines_out, tunnels = pickle.load(open('stage2.pkl', 'rb'))
rng = np.random.default_rng(11)

ORDER = ['residential', 'commercial', 'industrial', 'railway', 'institution', 'concrete', 'farm', 'cemetery', 'airfield',
         'grass', 'golf', 'scrub', 'wetland', 'sand', 'rock', 'wood', 'pitch', 'track', 'playground', 'apron', 'plaza',
         'water', 'pool', 'pier', 'platform']
LCLS = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'track', 'busway', 'path', 'steps',
        'rail', 'subway', 'light_rail', 'platform', 'pier', 'stream', 'river', 'runway', 'taxiway', 'cycleway', 'footway']
FILLW = {'minor': 8.5, 'tertiary': 10.5, 'secondary': 12.5, 'primary': 14}

# Trees: [x, y, size, kind]. trees.pkl is the raw scatter (thinned here); trees_kept.pkl is the set already in the
# published map, saved by trees_from_map.py, used as it is.
if os.path.exists('trees_kept.pkl'):
    T = pickle.load(open('trees_kept.pkl', 'rb'))
else:
    T = pickle.load(open('trees.pkl','rb'))
    sub = np.random.default_rng(3).random(len(T))
    T = T[~(((T[:,3]==3)|(T[:,3]==0)) & (sub>0.8))]
# no trees inside buildings or in the roadway (the map under them may have changed since they were placed)
btree = STRtree([b[0] for b in out_b])
tp = shapely.points(T[:, 0], T[:, 1])
bad = np.zeros(len(T), bool)
bad[btree.query(tp, predicate='within')[0]] = True
ROADW = {'motorway': 15.5, 'trunk': 13.5, 'primary': 14, 'secondary': 12.5, 'tertiary': 10.5, 'minor': 8.5, 'service': 5, 'busway': 7, 'rail': 3, 'subway': 3, 'light_rail': 3}
rl = [(l, ROADW[lc] / 2 + 0.6) for (lc, fl, l) in lines_out if lc in ROADW and not fl & 1]
rtree = STRtree([l for l, _ in rl])
pi, li = rtree.query(tp, predicate='dwithin', distance=8.5)
near = shapely.distance(tp[pi], np.array([rl[k][0] for k in li])) < np.array([rl[k][1] for k in li])
bad[pi[near]] = True
print('trees', len(T), 'dropped', int(bad.sum()))
T = T[~bad]
# ---------------- chunk + write ----------------
BS = 1000.0
X0, Y0, X1, Y1 = MAPBOX.bounds
NI, NJ = int(math.ceil((X1 - X0) / BS)), int(math.ceil((Y1 - Y0) / BS))
Q = 4.0  # units per metre
print('blocks', NI, NJ)

def q(v): return np.round(np.asarray(v) * Q).astype(np.int32)

blocks = {}
def blk(i, j):
    return blocks.setdefault((i, j), {'ground': collections.defaultdict(list), 'lines': [], 'blds': [], 'trees': []})

def cells_for(bounds):
    x0, y0, x1, y1 = bounds
    for i in range(max(0, int((x0 - X0) // BS)), min(NI, int((x1 - X0) // BS) + 1)):
        for j in range(max(0, int((y0 - Y0) // BS)), min(NJ, int((y1 - Y0) // BS) + 1)):
            yield i, j

def cellbox(i, j): return box(X0 + i * BS, Y0 + j * BS, X0 + (i + 1) * BS, Y0 + (j + 1) * BS)

for ci, c in enumerate(ORDER):
    g = ground.get(c)
    if g is None: continue
    polys = list(g.geoms) if hasattr(g, 'geoms') else [g]
    for p in polys:
        for (i, j) in cells_for(p.bounds):
            cb = cellbox(i, j)
            r = p.intersection(cb)
            for pp in (r.geoms if hasattr(r, 'geoms') else [r]):
                if pp.geom_type == 'Polygon' and pp.area > 0.05: blk(i, j)['ground'][ci].append(pp)

for (lc, fl, l) in lines_out:
    li = LCLS.index(lc)
    for (i, j) in cells_for(l.bounds):
        cb = cellbox(i, j).buffer(0.01)
        r = l.intersection(cb)
        for ll in (r.geoms if hasattr(r, 'geoms') else [r]):
            if ll.geom_type == 'LineString' and ll.length > 0.05:
                co = np.array(ll.coords)
                # one-way roads must come out of the clip still pointing the way traffic goes
                if fl & 8 and l.project(shapely.Point(co[0][:2])) > l.project(shapely.Point(co[-1][:2])): co = co[::-1]
                blk(i, j)['lines'].append((li, fl, co))

for (p, h, mh, synth, r) in out_b:
    c = p.representative_point()
    i, j = int((c.x - X0) // BS), int((c.y - Y0) // BS)
    if 0 <= i < NI and 0 <= j < NJ: blk(i, j)['blds'].append((p, h, mh, synth, r))

for t in T:
    i, j = int((t[0] - X0) // BS), int((t[1] - Y0) // BS)
    if 0 <= i < NI and 0 <= j < NJ: blk(i, j)['trees'].append(t)


def zz(v): return (v << 1) ^ (v >> 63)
class W:
    def __init__(s): s.b = bytearray()
    def u(s, v):
        v = int(v)
        assert v >= 0
        while v >= 0x80: s.b.append((v & 0x7f) | 0x80); v >>= 7
        s.b.append(v)
    def i(s, v): s.u(zz(int(v)))
    def byte(s, v): s.b.append(int(v) & 255)
def ring_out(w, pts, cur):
    Qp = np.round(pts * Q).astype(np.int64)
    w.u(len(Qp))
    for x, y in Qp:
        w.i(x - cur[0]); w.i(y - cur[1]); cur[0] = x; cur[1] = y

MAPDIR = os.path.join(PUBLIC, 'map')
os.makedirs(MAPDIR, exist_ok=True)
for f in os.listdir(MAPDIR): os.remove(os.path.join(MAPDIR, f))
meta = []
RG = 2
regions = collections.defaultdict(list)
for (i, j), b in sorted(blocks.items()): regions[(i // RG, j // RG)].append((i, j, b))
total = 0
for (I, J), items in sorted(regions.items()):
    w = W()
    w.u(len(items))
    for (i, j, b) in items:
        ox, oy = X0 + i * BS, Y0 + j * BS
        bb = [ox, oy, ox + BS, oy + BS, 0]
        w.u(i); w.u(j)
        # ground: polygons as rings
        w.u(len(b['ground']))
        for ci in sorted(b['ground']):
            w.u(ci)
            ps = b['ground'][ci]
            w.u(len(ps))
            cur = [0, 0]
            for p in ps:
                p = shapely.geometry.polygon.orient(p, 1.0)
                rings = [np.array(p.exterior.coords)[:-1]] + [np.array(r.coords)[:-1] for r in p.interiors]
                rings = [r for r in rings if len(r) >= 3]
                w.u(len(rings))
                for r in rings: ring_out(w, r - [ox, oy], cur)
        # lines
        w.u(len(b['lines']))
        cur = [0, 0]
        for (li, fl, co) in b['lines']:
            w.byte(li); w.byte(fl)
            ring_out(w, co[:, :2] - [ox, oy], cur)
            z = np.clip(np.round(co[:, 2] * 4), 0, 255).astype(np.int64) if co.shape[1] > 2 else np.zeros(len(co), np.int64)
            if (z == 0).all(): w.byte(0)
            else:
                w.byte(1)
                for v in z: w.byte(v)
        # buildings
        w.u(len(b['blds']))
        cur = [0, 0]
        for (p, h, mh, synth, r) in b['blds']:
            p = shapely.geometry.polygon.orient(p, 1.0)
            rings = [np.array(p.exterior.coords)[:-1]] + [np.array(rr.coords)[:-1] for rr in p.interiors]
            rings = [rr for rr in rings if len(rr) >= 3][:255]
            w.u(max(0, int(h * 10))); w.u(max(0, int(mh * 10))); w.byte(1 if synth else 0); w.byte(int(r * 255)); w.u(len(rings))
            for rr in rings: ring_out(w, rr - [ox, oy], cur)
            x0, y0, x1, y1 = p.bounds
            bb = [min(bb[0], x0), min(bb[1], y0), max(bb[2], x1), max(bb[3], y1), max(bb[4], h)]
        # trees, sorted for small deltas
        tr = np.array(b['trees']) if b['trees'] else np.zeros((0, 4))
        if len(tr):
            tq = np.round((tr[:, :2] - [ox, oy]) * 2).astype(np.int64)
            order = np.lexsort((tq[:, 0], tq[:, 1] // 8))
            tr = tr[order]; tq = tq[order]
        w.u(len(tr))
        cx = cy = 0
        for k in range(len(tr)):
            w.i(tq[k, 0] - cx); w.i(tq[k, 1] - cy); cx, cy = tq[k]
            w.byte(min(255, int(tr[k, 2] * 20))); w.byte(int(tr[k, 3]))
        meta.append({'i': i, 'j': j, 'r': f'{I}_{J}', 'bb': [round(v, 1) for v in bb], 'nb': len(b['blds'])})
    gz = gzip.compress(bytes(w.b), 9)
    open(os.path.join(MAPDIR, f'{I}_{J}.bin'), 'wb').write(gz)
    total += len(gz)
M = {'bounds': [X0, Y0, X1, Y1], 'bs': BS, 'q': Q, 'ni': NI, 'nj': NJ, 'rg': RG, 'blocks': meta}
json.dump(M, open(os.path.join(MAPDIR, 'index.json'), 'w'))
print('regions', len(regions), 'total gz', total)
