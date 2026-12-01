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
for (cls, sub, br, layer, service, l) in LINES:
    lc = lclass(cls, sub, service)
    if lc is None: continue
    if br == 'tunnel':
        if lc in ('rail', 'subway', 'light_rail'):
            groups[(lc, 'tunnel', layer, service)].append(l)
        continue
    groups[(lc, br or '', layer, service)].append(l)

wtree = STRtree(list(water.geoms) if hasattr(water, 'geoms') else [water])
def over_water_frac(l):
    hits = wtree.query(l)
    if len(hits) == 0: return 0
    w = unary_union([wtree.geometries[i] for i in hits])
    return l.intersection(w).length / max(l.length, 1)

lines_out = []   # (lclass, flags, LineString with z)
tunnels = []     # (lclass, LineString)
for key, ls in groups.items():
    lc, br, layer, service = key
    merged = linemerge(MultiLineString(ls)) if len(ls) > 1 else ls[0]
    parts = list(merged.geoms) if hasattr(merged, 'geoms') else [merged]
    for l in parts:
        if br == 'tunnel':
            tunnels.append((lc, l)); continue
        if br == 'bridge':
            L = l.length
            ow = over_water_frac(l)
            H = 6.0 + 1.5 * max(0, layer - 1)
            if ow > 0.3: H = 8.0 + min(L / 80, 28.0)
            if lc in ('rail', 'subway', 'light_rail'): H = min(H, 11.0)
            if lc in ('footway', 'cycleway', 'path', 'steps'): H = min(H, 6.0)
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
        lines_out.append((lc, flags, l))
print('lines out', len(lines_out), 'tunnels', len(tunnels))
pickle.dump((out_b, lines_out, tunnels), open('stage2.pkl', 'wb'))
