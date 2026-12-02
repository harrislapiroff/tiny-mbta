#!/bin/sh
# Rebuilds everything in public/ that is made from OpenStreetMap and the MBTA's route data.
#   sh tools/data/rebuild.sh
# Needs Node 22+, and Python 3 with numpy, shapely, mapbox-vector-tile and mapbox-earcut.
# Intermediate files go in .mapbuild/ (git-ignored); delete it to download everything afresh.
set -e
cd "$(dirname "$0")/../.."
mkdir -p .mapbuild
cd .mapbuild
T=../tools/data
[ -f tiles.bin.gz ] || node $T/fetch_tiles.mjs .          # OpenFreeMap vector tiles for the area
[ -f mbta.json ] || node $T/fetch_mbta.mjs .              # rail routes, shapes and stops
[ -f trees_kept.pkl ] || python3 $T/trees_from_map.py     # carry the trees over from the current map
python3 $T/dec_tiles.py > /dev/null                       # tiles.bin.gz -> tiles.pkl
python3 $T/process.py                                     # stage 1: project and classify
python3 $T/stage2.py                                      # stage 2: dissolve, heights, bridges, tunnels
python3 $T/stage3.py                                      # stage 3: chunk and encode -> public/map
# (optional: without Overpass the map is built with plain buildings only)
node $T/buildings_detail.mjs || echo 'buildings_detail: skipped (no detailed buildings)'  # OSM building parts and roof shapes -> public/map/d_*.bin
python3 $T/transit.py                                     # rail shapes, stops, height profiles -> public/transit.json
cd ..
node tools/data/tracks.mjs                                # which track each direction runs on
node tools/data/buses.mjs --cache .mapbuild/api           # bus routes fitted to the streets -> public/buses.json
