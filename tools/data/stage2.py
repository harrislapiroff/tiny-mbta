import pickle, math, struct, json, gzip, random, collections, hashlib
import numpy as np
import shapely
from shapely.geometry import box, Polygon, MultiPolygon, LineString, MultiLineString, Point
from shapely.ops import unary_union, linemerge, substring
from shapely.strtree import STRtree
import mapbox_earcut as earcut
from process_common import *

GROUND, BLD_INNER, BLD_EDGE, LINES = pickle.load(open('stage1.pkl', 'rb'))
random.seed(7)

# ---------------- ground: dissolve per class, clip to map ----------------
ORDER = ['residential', 'commercial', 'industrial', 'railway', 'institution', 'concrete', 'farm', 'cemetery', 'airfield',
         'grass', 'golf', 'scrub', 'wetland', 'sand', 'rock', 'wood', 'pitch', 'track', 'playground', 'apron', 'plaza',
         'water', 'pool', 'pier', 'platform']
ground = {}
for c in ORDER:
    ps = GROUND.get(c, [])
    if not ps: continue
    u = unary_union([p.buffer(0) for p in ps]).intersection(MAPBOX)
    u = u.simplify(0.25, preserve_topology=True)
    ground[c] = u
    print('ground', c, len(ps), '->', round(u.area / 1e6, 2), 'km2')
water = ground['water']
pickle.dump(ground, open('ground.pkl', 'wb'))

# ---------------- buildings ----------------
blds = []
for (h, mh), ps in BLD_EDGE.items():
    u = unary_union(ps)
    for p in (u.geoms if hasattr(u, 'geoms') else [u]):
        if p.geom_type == 'Polygon' and p.area >= 4: blds.append((p, h, mh))
blds += BLD_INNER
def hrand(*a):
    return int(hashlib.md5(repr(a).encode()).hexdigest()[:8], 16) / 0xffffffff
out_b = []
for (p, h, mh) in blds:
    if not MAPBOX.intersects(p): continue
    p = p.simplify(0.15, preserve_topology=True)
    if p.is_empty or p.geom_type != 'Polygon' or p.area < 4: continue
    c = p.representative_point()
    r = hrand(round(c.x, 1), round(c.y, 1))
    a = p.area
    synth = (h == 5 and mh == 0)
    if synth:
        if a < 45: h = 3.0 + r * 1.2
        elif a < 300: h = [7.5, 9.5, 10.5, 11.5, 12.5][int(r * 5)] + r
        elif a < 1500: h = 10 + r * 6
        else: h = 8 + r * 9
    out_b.append((p, float(h), float(mh), synth, r))
print('buildings', len(out_b))

# ---------------- lines ----------------
# line classes: name -> id
LCLS = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'track', 'busway', 'path', 'steps',
        'rail', 'subway', 'light_rail', 'platform', 'pier', 'stream', 'river', 'runway', 'taxiway', 'cycleway', 'footway']
def lclass(cls, sub, service):
    if cls in ('motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'track', 'busway'): return cls
    if cls == 'path':
        if sub == 'steps': return 'steps'
        if sub == 'platform': return 'platform'
        if sub == 'cycleway': return 'cycleway'
        if sub in ('footway', 'pedestrian', 'path'): return 'footway'
        return None
    if cls == 'rail': return 'rail' if sub in ('rail', None) else None
    if cls == 'transit': return {'subway': 'subway', 'light_rail': 'light_rail', 'tram': 'light_rail'}.get(sub)
    if cls == 'pier': return 'pier'
    if cls in ('waterway_stream', 'waterway_ditch', 'waterway_drain'): return 'stream'
    if cls in ('waterway_river', 'waterway_canal'): return 'river'
    if cls == 'aero_runway': return 'runway'
    if cls == 'aero_taxiway': return 'taxiway'
    return None

groups = collections.defaultdict(list)
ROADS = ('motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'busway')
for (cls, sub, br, layer, service, ow, l) in LINES:
    lc = lclass(cls, sub, service)
    if lc is None: continue
    if lc not in ROADS: ow = 0
    if br == 'tunnel':
        # tunnels aren't drawn, but trains and buses need to know where they are
        if lc in ('rail', 'subway', 'light_rail') or lc in ROADS:
            groups[(lc, 'tunnel', layer, service, ow)].append(l)
        continue
    groups[(lc, br or '', layer, service, ow)].append(l)

wtree = STRtree(list(water.geoms) if hasattr(water, 'geoms') else [water])
def over_water_frac(l):
    hits = wtree.query(l)
    if len(hits) == 0: return 0
    w = unary_union([wtree.geometries[i] for i in hits])
    return l.intersection(w).length / max(l.length, 1)

lines_out = []   # (lclass, flags, LineString with z)
tunnels = []     # (lclass, LineString)
parts_all = []   # (lclass, brunnel, layer, service, oneway, LineString)
for key, ls in groups.items():
    lc, br, layer, service, ow = key
    # one-way roads keep their direction when joined end to end
    merged = (shapely.line_merge(MultiLineString(ls), directed=bool(ow)) if len(ls) > 1 else ls[0])
    for l in (list(merged.geoms) if hasattr(merged, 'geoms') else [merged]):
        parts_all.append((lc, br, layer, service, ow, l))

# ---- bridge heights
RAILS = ('rail', 'subway', 'light_rail')
PATHS = ('footway', 'cycleway', 'path', 'steps')
bridges = [k for k, p in enumerate(parts_all) if p[1] == 'bridge']
height = {}
for k in bridges:
    lc, br, layer, service, ow, l = parts_all[k]
    H = 6.0 + 1.5 * max(0, layer - 1)
    if over_water_frac(l) > 0.3: H = 8.0 + min(l.length / 80, 28.0)
    elif lc in RAILS: H = min(H, 11.0)
    if lc in PATHS: H = min(H, 6.0)
    height[k] = H
# Spans that run side by side are one bridge: the two carriageways of a viaduct, or the tracks down the middle of a
# road bridge. They share the height of the tallest, or the decks would sit at different levels.
vehicular = [k for k in bridges if parts_all[k][0] not in PATHS and parts_all[k][5].length > 25]
btree = STRtree([parts_all[k][5] for k in vehicular])
parent = {k: k for k in vehicular}
def find(k):
    while parent[k] != k:
        parent[k] = parent[parent[k]]; k = parent[k]
    return k
a_idx, b_idx = btree.query([parts_all[k][5] for k in vehicular], predicate='dwithin', distance=18)
for ai, bi in zip(a_idx, b_idx):
    if ai >= bi: continue
    ka, kb = vehicular[ai], vehicular[bi]
    la, lb = parts_all[ka][5], parts_all[kb][5]
    if parts_all[ka][2] != parts_all[kb][2]: continue   # different levels of an interchange
    short, long_ = (la, lb) if la.length < lb.length else (lb, la)
    # alongside, not merely crossing or meeting end to end
    if short.intersection(long_.buffer(18)).length < 0.6 * short.length: continue
    parent[find(ka)] = find(kb)
tall = collections.defaultdict(float)
for k in vehicular: tall[find(k)] = max(tall[find(k)], height[k])
for k in vehicular: height[k] = tall[find(k)]
print('bridges', len(bridges), 'in', len(set(find(k) for k in vehicular)), 'groups')

for k, (lc, br, layer, service, ow, l) in enumerate(parts_all):
        if br == 'tunnel':
            tunnels.append((lc, l)); continue
        if br == 'bridge':
            L = l.length
            H = height[k]
            ramp = min(40.0, L / 3)
            coords = np.array(l.coords)
            d = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(coords, axis=0).T))])
            # resample long segments so ramps are smooth
            nd = np.unique(np.concatenate([d, np.arange(0, L, 8.0)]))
            xs = np.interp(nd, d, coords[:, 0]); ys = np.interp(nd, d, coords[:, 1])
            t = np.minimum(nd, L - nd)
            z = H * np.clip(t / max(ramp, 1e-3), 0, 1)
            z = H * (z / H) ** 0.8 if H > 0 else z
            l = LineString(np.column_stack([xs, ys, z]))
            flags = 1
        else:
            l = LineString([(x, y, 0.0) for x, y in l.coords])
            flags = 0
        if service in ('parking_aisle', 'driveway'): flags |= 4
        if ow: flags |= 8
        lines_out.append((lc, flags, l))
print('lines out', len(lines_out), 'tunnels', len(tunnels))
pickle.dump((out_b, lines_out, tunnels), open('stage2.pkl', 'wb'))
# The tunnels, which the map itself leaves out: tools/data/buses.mjs and tracks.mjs follow them underground.
keep = [[lc, [[round(x, 1), round(y, 1)] for x, y in l.coords]] for (lc, l) in tunnels if (lc in ROADS or lc in RAILS) and lc != 'service' and MAPBOX.intersects(l)]
json.dump(keep, open(os.path.join(HERE, 'tunnels.json'), 'w'), separators=(',', ':'))
print('tunnels kept', len(keep))
