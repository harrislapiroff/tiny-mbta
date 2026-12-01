"""Turn OpenFreeMap (OpenMapTiles schema) z14 tiles + MBTA data into Tiny MBTA's compact map format."""
import pickle, math, struct, json, gzip, random, collections, sys
import numpy as np
import shapely
from shapely.geometry import box, Polygon, MultiPolygon, LineString, MultiLineString, Point
from shapely.ops import unary_union, linemerge
from shapely.strtree import STRtree
import mapbox_earcut as earcut

LAT0, LON0 = 42.3225, -71.065
C = 40075016.686
K = math.cos(math.radians(LAT0))
N = 2 ** 14
def merc(lon, lat):
    mx = (lon + 180) / 360
    my = (1 - math.log(math.tan(math.radians(lat)) + 1 / math.cos(math.radians(lat))) / math.pi) / 2
    return mx, my
MX0, MY0 = merc(LON0, LAT0)
def lonlat_to_local(lon, lat):
    mx, my = merc(lon, lat)
    return ((mx - MX0) * C * K, -(my - MY0) * C * K)

BBOX = (-71.155, 42.200, -70.975, 42.445)
bx0, by0 = lonlat_to_local(BBOX[0], BBOX[1])
bx1, by1 = lonlat_to_local(BBOX[2], BBOX[3])
MAPBOX = box(bx0, by0, bx1, by1)
print('map bounds', bx0, by0, bx1, by1, 'size', bx1 - bx0, by1 - by0)

tiles = pickle.load(open('tiles.pkl', 'rb'))

def tile_affine(tx, ty):
    # px in [0,4096] -> local metres
    s = C * K / N / 4096
    ox = (tx / N - MX0) * C * K
    oy = -(ty / N - MY0) * C * K
    return s, ox, oy

GROUND = {}  # class -> list of polys
BLD_INNER, BLD_EDGE = [], collections.defaultdict(list)
LINES = []   # (cls, sub, brunnel, layer, service, oneway, geom): one-way lines run in their direction of travel

def conv(geom, s, ox, oy):
    return shapely.transform(geom, lambda a: np.column_stack([ox + a[:, 0] * s, oy - a[:, 1] * s]))

def to_shape(g):
    t = g['type']; c = g['coordinates']
    try:
        if t == 'Polygon': return Polygon(c[0], c[1:])
        if t == 'MultiPolygon': return MultiPolygon([Polygon(p[0], p[1:]) for p in c])
        if t == 'LineString': return LineString(c)
        if t == 'MultiLineString': return MultiLineString(c)
        if t == 'Point': return Point(c)
    except Exception as e:
        return None

def polys_of(g):
    if g is None or g.is_empty: return []
    if g.geom_type == 'Polygon': return [g]
    if g.geom_type in ('MultiPolygon', 'GeometryCollection'):
        return [p for q in g.geoms for p in polys_of(q)]
    return []
def lines_of(g):
    if g is None or g.is_empty: return []
    if g.geom_type == 'LineString': return [g]
    if g.geom_type in ('MultiLineString', 'GeometryCollection'):
        return [p for q in g.geoms for p in lines_of(q)]
    return []

LANDCOVER = {
    'grass': 'grass', 'park': 'grass', 'garden': 'grass', 'recreation_ground': 'grass', 'flowerbed': 'grass',
    'allotments': 'grass', 'meadow': 'grass', 'grassland': 'grass', 'village_green': 'grass',
    'golf_course': 'golf', 'scrub': 'scrub', 'shrubbery': 'scrub', 'wood': 'wood', 'forest': 'wood',
    'wetland': 'wetland', 'marsh': 'wetland', 'sand': 'sand', 'beach': 'sand', 'bare_rock': 'rock', 'scree': 'rock',
    'farmland': 'farm', 'plant_nursery': 'farm', 'orchard': 'farm',
}
LANDUSE = {
    'residential': 'residential', 'commercial': 'commercial', 'retail': 'commercial', 'industrial': 'industrial',
    'railway': 'railway', 'school': 'institution', 'university': 'institution', 'college': 'institution',
    'hospital': 'institution', 'kindergarten': 'institution', 'library': 'institution', 'cemetery': 'cemetery',
    'pitch': 'pitch', 'track': 'track', 'playground': 'playground', 'stadium': 'institution', 'military': 'industrial',
    'dam': 'concrete', 'bus_station': 'concrete', 'quarry': 'rock', 'zoo': 'grass', 'park': 'grass',
    'recreation_ground': 'grass', 'allotments': 'grass', 'grass': 'grass', 'fountain': 'pool',
}
WATER = {'ocean': 'water', 'river': 'water', 'lake': 'water', 'pond': 'water', 'dock': 'water', 'swimming_pool': 'pool'}
AERO = {'aerodrome': 'airfield', 'apron': 'apron', 'runway': 'runway', 'taxiway': 'taxiway', 'helipad': 'apron'}

for (tx, ty, d) in tiles:
    s, ox, oy = tile_affine(tx, ty)
    tb = box(ox, oy - 4096 * s, ox + 4096 * s, oy)
    tbb = tb.boundary
    for ln, L in d.items():
        for f in L['features']:
            g = to_shape(f['geometry'])
            if g is None or g.is_empty: continue
            g = conv(g, s, ox, oy)
            if not g.is_valid: g = shapely.make_valid(g)
            p = f['properties']; cls = p.get('class'); sub = p.get('subclass')
            if ln in ('landcover', 'landuse', 'water', 'aeroway') and g.geom_type in ('Polygon', 'MultiPolygon', 'GeometryCollection'):
                c = (LANDCOVER.get(sub) or LANDCOVER.get(cls)) if ln == 'landcover' else LANDUSE.get(cls) if ln == 'landuse' else WATER.get(cls) if ln == 'water' else AERO.get(cls)
                if ln == 'water' and p.get('brunnel') == 'tunnel': c = None
                if not c: continue
                g = g.intersection(tb)
                GROUND.setdefault(c, []).extend(polys_of(g))
            elif ln == 'building':
                h = p.get('render_height', 5) or 5; mh = p.get('render_min_height', 0) or 0
                if p.get('hide_3d'): continue
                g = g.intersection(tb)
                for poly in polys_of(g):
                    if poly.area < 4: continue
                    if poly.distance(tbb) < 0.05: BLD_EDGE[(h, mh)].append(poly)
                    else: BLD_INNER.append((poly, h, mh))
            elif ln == 'transportation':
                if g.geom_type in ('Polygon', 'MultiPolygon'):
                    if cls == 'pier':
                        GROUND.setdefault('pier', []).extend(polys_of(g.intersection(tb)))
                    elif cls == 'bridge':
                        GROUND.setdefault('bridgearea', []).extend(polys_of(g.intersection(tb)))
                    elif cls in ('path',) and sub in ('platform',):
                        GROUND.setdefault('platform', []).extend(polys_of(g.intersection(tb)))
                    elif cls in ('path', 'minor', 'service') :
                        GROUND.setdefault('plaza', []).extend(polys_of(g.intersection(tb)))
                    continue
                ow = p.get('oneway') or 0
                for l0 in lines_of(g):
                    for l in lines_of(l0.intersection(tb)):
                        if ow:
                            # clipping can turn a line round, and oneway=-1 means against the way it was drawn
                            fwd = l0.project(Point(l.coords[0])) <= l0.project(Point(l.coords[-1]))
                            if fwd != (ow > 0): l = LineString(l.coords[::-1])
                        LINES.append((cls, sub, p.get('brunnel'), p.get('layer', 0) or 0, p.get('service'), 1 if ow else 0, l))
            elif ln == 'waterway':
                if p.get('brunnel') == 'tunnel': continue
                g = g.intersection(tb)
                for l in lines_of(g):
                    LINES.append(('waterway_' + cls, None, p.get('brunnel'), 0, None, 0, l))
            if ln == 'aeroway' and g.geom_type in ('LineString', 'MultiLineString'):
                g = g.intersection(tb)
                for l in lines_of(g):
                    LINES.append(('aero_' + str(cls), None, None, 0, None, 0, l))

print('ground classes', {k: len(v) for k, v in GROUND.items()})
print('buildings inner', len(BLD_INNER), 'edge groups', len(BLD_EDGE), sum(len(v) for v in BLD_EDGE.values()))
print('lines', len(LINES))
pickle.dump((GROUND, BLD_INNER, dict(BLD_EDGE), LINES), open('stage1.pkl', 'wb'))
