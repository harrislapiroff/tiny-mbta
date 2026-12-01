"""Turn OpenFreeMap (OpenMapTiles schema) z14 tiles + MBTA data into Tiny MBTA's compact map format."""
import pickle, math, struct, json, gzip, random, collections, sys, os
import numpy as np
import shapely
from shapely.geometry import box, Polygon, MultiPolygon, LineString, MultiLineString, Point
from shapely.ops import unary_union, linemerge
from shapely.strtree import STRtree
import mapbox_earcut as earcut

# Intermediate files are read and written in the working directory; finished data goes to the repo's public/.
PUBLIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'public')
HERE = os.path.dirname(os.path.abspath(__file__))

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

