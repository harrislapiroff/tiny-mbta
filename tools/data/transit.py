import json, pickle, math, collections
import numpy as np
import shapely
from shapely.geometry import LineString, Point
from shapely.strtree import STRtree
from process_common import *

M = json.load(open('mbta.json'))
out_b, lines_out, tunnels = pickle.load(open('stage2.pkl', 'rb'))
tunnels = [(lc, l) for (lc, l) in tunnels if lc in ('rail', 'subway', 'light_rail')]  # (stage 2 keeps road tunnels too)

def decode(s):
    pts = []; i = lat = lng = 0
    while i < len(s):
        for k in range(2):
            shift = res = 0
            while True:
                b = ord(s[i]) - 63; i += 1
                res |= (b & 0x1f) << shift; shift += 5
                if b < 0x20: break
            d = ~(res >> 1) if res & 1 else res >> 1
            if k == 0: lat += d
            else: lng += d
        pts.append((lng / 1e5, lat / 1e5))
    return pts

rails = []
for (lc, fl, l) in lines_out:
    if lc in ('rail', 'subway', 'light_rail'): rails.append((l, 'bridge' if fl & 1 else 'surface'))
for (lc, l) in tunnels: rails.append((LineString([(x, y, -12.0) for x, y in l.coords]), 'tunnel'))
geoms = [LineString([(c[0], c[1]) for c in l.coords]) for l, _ in rails]
tree = STRtree(geoms)

rail_cls = []
for (lc, fl, l) in lines_out:
    if lc in ('rail', 'subway', 'light_rail'): rail_cls.append(lc)
for (lc, l) in tunnels: rail_cls.append(lc)

def zprofile(xy, prefer):
    n = len(xy)
    pts = shapely.points(xy[:, 0], xy[:, 1])
    pairs = tree.query(pts, predicate='dwithin', distance=26)
    cand = collections.defaultdict(list)
    for pi, gi in zip(pairs[0], pairs[1]): cand[pi].append(gi)
    z = np.full(n, np.nan)
    kind = np.full(n, -1)
    for i in range(n):
        if i not in cand: continue
        j0, j1 = max(0, i - 2), min(n - 1, i + 2)
        tx, ty = xy[j1] - xy[j0]; tl = math.hypot(tx, ty) or 1; tx /= tl; ty /= tl
        best = None
        for gi in cand[i]:
            g = geoms[gi]
            d = g.project(pts[i])
            p0 = g.interpolate(max(0, d - 3)); p1 = g.interpolate(min(g.length, d + 3))
            lx, ly = p1.x - p0.x, p1.y - p0.y; ll = math.hypot(lx, ly) or 1
            cosang = abs((lx * tx + ly * ty) / ll)
            if cosang < 0.85: continue
            dist = g.distance(pts[i])
            score = dist + (0 if rail_cls[gi] in prefer else 10)
            if best is None or score < best[0]: best = (score, gi, d)
        if best is None: continue
        _, gi, d = best
        l, k = rails[gi]
        if k == 'tunnel': z[i] = -12; kind[i] = 2
        elif k == 'bridge':
            co = np.array(l.coords); dd = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(co[:, :2], axis=0).T))])
            z[i] = float(np.interp(d, dd, co[:, 2])); kind[i] = 1
        else: z[i] = 0; kind[i] = 0
    # gaps: inside a tunnel if both neighbours are tunnel and the gap is short, else on the surface
    i = 0
    while i < n:
        if not np.isnan(z[i]): i += 1; continue
        j = i
        while j < n and np.isnan(z[j]): j += 1
        before = z[i - 1] if i > 0 else None
        after = z[j] if j < n else None
        fill = -12.0 if (before == -12 and (after == -12 or after is None)) or (after == -12 and before is None) else 0.0
        if before is not None and after is not None and before > 0 and after > 0: fill = min(before, after)
        z[i:j] = fill
        i = j
    # remove short blips (< 40 m) that disagree with both sides
    return z

def densify(xy, step=8.0):
    out = [xy[0]]
    for a, b in zip(xy[:-1], xy[1:]):
        L = math.hypot(b[0] - a[0], b[1] - a[1])
        n = max(1, int(math.ceil(L / step)))
        for k in range(1, n + 1): out.append((a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n))
    return np.array(out)

def smooth_slope(z, d, k=0.06):
    z = z.copy()
    for _ in range(2):
        for i in range(1, len(z)): z[i] = max(z[i], z[i - 1] - k * (d[i] - d[i - 1]))
        for i in range(len(z) - 2, -1, -1): z[i] = max(z[i], z[i + 1] - k * (d[i + 1] - d[i]))
    # small spikes: median-ish smoothing of short surface islands inside tunnels
    return z

routes = {r['id']: r for r in M['routes']['data']}
trips = {t['id']: t for t in M['patterns'].get('included', [])}
shape_ids = {}
pats = collections.defaultdict(list)
for p in M['patterns']['data']:
    rid = p['relationships']['route']['data']['id']
    tr = trips.get(p['relationships']['representative_trip']['data']['id'])
    if not tr: continue
    sid = tr['relationships']['shape']['data']['id'] if tr['relationships'].get('shape', {}).get('data') else None
    if not sid: continue
    a = p['attributes']
    pats[rid].append({'id': p['id'], 'dir': a['direction_id'], 'name': a['name'], 'typ': a['typicality'], 'shape': sid, 'headsign': tr['attributes']['headsign'], 'canonical': a.get('canonical')})
    shape_ids[sid] = (rid, a['direction_id'])

shapes = {}
for s in M['shapes']['data']:
    sid = s['id']
    ll = decode(s['attributes']['polyline'])
    xy = np.array([lonlat_to_local(lo, la) for lo, la in ll])
    xy = densify(xy)
    d = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(xy, axis=0).T))])
    rid0 = shape_ids.get(s['id'], (None, None))[0] or ''
    prefer = ('rail',) if rid0.startswith('CR-') else ('subway', 'rail')
    z = smooth_slope(zprofile(xy, prefer), d)
    inmap = (xy[:, 0] > bx0 - 3000) & (xy[:, 0] < bx1 + 3000) & (xy[:, 1] > by0 - 3000) & (xy[:, 1] < by1 + 3000)
    if not inmap.any(): continue
    # commuter rail runs far beyond the model: keep only the stretch in and near it
    ii = np.flatnonzero(inmap)
    i0, i1 = max(0, ii[0] - 1), min(len(xy), ii[-1] + 2)
    xy, z, d = xy[i0:i1], z[i0:i1], d[i0:i1]
    # simplify while keeping z: drop collinear points
    keep = [0]
    for i in range(1, len(xy) - 1):
        a, b, c = xy[keep[-1]], xy[i], xy[i + 1]
        cross = abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / max(1e-6, math.hypot(c[0] - a[0], c[1] - a[1]))
        if cross > 0.35 or abs(z[i] - z[keep[-1]]) > 0.25 or d[i] - d[keep[-1]] > 400: keep.append(i)
    keep.append(len(xy) - 1)
    rid, dr = shape_ids.get(sid, (None, None))
    shapes[sid] = {'route': rid, 'dir': dr, 'p': [round(float(v), 1) for i in keep for v in (xy[i][0], xy[i][1], z[i])]}
print('shapes', len(shapes), sum(len(s['p']) for s in shapes.values()) // 3)

stops = {}
for s in M['stops']['data'] + M['stops'].get('included', []):
    a = s['attributes']
    if a.get('latitude') is None: continue
    x, y = lonlat_to_local(a['longitude'], a['latitude'])
    par = (s['relationships'].get('parent_station') or {}).get('data')
    stops[s['id']] = {'n': a['name'], 'x': round(x, 1), 'y': round(y, 1), 'p': par['id'] if par else None, 'lt': a['location_type'], 'vt': a.get('vehicle_type'), 'pf': a.get('platform_name'), 'pc': a.get('platform_code')}
print('stops', len(stops))

R = {rid: {'name': r['attributes']['long_name'], 'short': r['attributes']['short_name'], 'color': '#' + r['attributes']['color'], 'type': r['attributes']['type'],
           'dest': r['attributes']['direction_destinations'], 'dirs': r['attributes']['direction_names'], 'patterns': pats.get(rid, [])} for rid, r in routes.items()}
out = {'routes': R, 'shapes': shapes, 'stops': stops}
json.dump(out, open(os.path.join(PUBLIC, 'transit.json'), 'w'), separators=(',', ':'))
print('written', len(json.dumps(out)))
# (the offline snapshot is saved separately: tools/snapshot.mjs)
