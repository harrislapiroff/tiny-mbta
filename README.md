# Tiny MBTA

A tiny, live Boston. Every MBTA subway (Red, Orange, Blue), Green Line and Commuter Rail train, the Mattapan trolley and every bus, running through a little 2.5D model of the city — in the spirit of [Tiny SFO](https://tinysfo.com).

- **Live trains** from the [MBTA V3 API](https://www.mbta.com/developers/v3-api), polled every 10 s (predictions every ~20 s). Between updates each train is moved along its track with an acceleration/cruise/braking profile that reaches each stop at the MBTA's own predicted arrival time, and dwells until the predicted departure.
- **Buses and the Mattapan trolley** follow their route shapes along the streets, over bridges and through tunnels, keeping to the right. There are too many to fetch predictions for, so each one moves from the last position it reported to the newest (one report, about 10 s, behind). A bus that leaves its route (a detour, a trip to the garage) moves in a straight line between reports until it is back. Buses outside the modelled area aren't shown. The panel's *Hide buses* button (or `?buses=0`) turns buses off and stops requesting them.
- **Two tracks**: the MBTA publishes one path per line, shared by both directions. Each direction is moved onto its own track using the tracks in the map (`tools/data/tracks.mjs`), so trains pass instead of meeting head-on. On single track they share, as the real ones do.
- **Tunnels** show through the city as an x-ray: dashed lines and see-through trains.
- **Tap a train** for its destination, next stops with times, car numbers and crowding, and a turntable view of the car. The follow button keeps it centred. Tap a line's chip in the panel to jump to one of its trains.
- **Day and night** follow the real sun over Boston: lit windows, street lights and headlights after dark. Try `?sky=day`, `?sky=dusk` or `?sky=night`.

## Running it

It's a static site. Build it, then serve `dist/` from anywhere (GitHub Pages, Netlify, S3, `python3 -m http.server`).

```sh
npm install
npm run dev        # dev build, rebuilt on change, served at http://localhost:8080
npm run build      # production build into dist/
npm run preview    # production build, served at http://localhost:8080
npm test           # unit tests for the track, motion and sun maths
```

Pushes to `main` are tested, built and deployed to GitHub Pages by `.github/workflows/pages.yml`; pull requests are tested and built only.

### The MBTA feed

The page calls `https://api-v3.mbta.com` directly from the browser (CORS is open): vehicles every 10 s, and train predictions about every 20 s in batches of 60 trips. Bus predictions are fetched only for the selected bus. Without an API key the MBTA allows 20 requests per minute per IP, which one viewer stays under but several viewers behind one IP (an office, a kiosk) may not. To use a [key](https://api-v3.mbta.com/register), set `MBTA_API_KEY` when building (`MBTA_API_KEY=… npm run build`, or a repository variable of that name for the Pages workflow). The key ends up in the public bundle, so use one made for this site.

### URL options

| URL | Effect |
| --- | --- |
| `#lat,lon,zoom` | Opens at that view. The address bar keeps this up to date, so any view can be shared by copying the URL. |
| `?sky=day`, `?sky=dusk`, `?sky=night` | Fixes the time of day. |
| `?snapshot=1` | Dev builds only: replays a saved feed (`public/snapshot.json`), so it works without network access. |
| `?buses=0` | Hides buses (the panel's toggle is remembered between visits). |
| `?clean` | Hides the panel and zoom buttons, for screenshots. |
| `?shadows=0` | Turns off building shadows. |

### Keys

Arrow keys pan, `+` and `−` zoom, `0` returns to downtown, `Esc` deselects the train. The line chips in the panel step through that line's trains.

## How it works

- **Map data** comes from OpenStreetMap via OpenFreeMap's OpenMapTiles vector tiles (z14), turned by the scripts in `tools/data/` into 112 small region files (`public/map/*.bin`, ~8 MB in all, loaded nearest-first). Buildings carry OSM heights where known; elsewhere heights are estimated from footprint size. Small near-rectangular houses get gabled roofs; trees are scattered by rule (woods, parks, street trees along residential roads).
- **Rendering** is hand-written WebGL 2. Geometry is meshed in Web Workers, then rendered once into a cache of 512 px tiles (4× MSAA, per-tile shadow maps, emissive and depth channels), so each frame only composites cached tiles and draws the trains. Tile depth is written back during compositing, so trains are hidden by the buildings in front of them and by the ground in tunnels.
- **Road markings** are drawn in the road shader from a few numbers per segment, worked out when a block is meshed (`junctions()` in `src/mesher.worker.js`): where the road meets others, so centre and lane lines stop short of junctions and through streets get stop lines and crosswalks; and whether it is one side of a divided road, which is striped one-way with a yellow line along the median. The map data has no lane counts or one-way tags, so lanes follow from the road's class.
- **View**: an orthographic camera looking north and down at 45°. Zoom runs from the whole model fitting the screen to 4 CSS px per metre, as on Tiny SFO.
- **Trains** are procedural low-poly models of each fleet (Red/Orange/Blue cars, articulated Green Line LRVs, bi-level coaches, cab cars and HSP46-style locomotives, 40 ft and articulated Silver Line buses, the Mattapan PCC streetcar), placed car by car along the MBTA's route shapes. A height profile for each shape (tunnel / surface / bridge) is matched from OSM rail data.

### Rebuilding the map data

The scripts need Python 3 with `numpy`, `shapely`, `mapbox-vector-tile` and `mapbox-earcut`. They expect the OpenFreeMap tiles and an MBTA API snapshot in the working directory (see the top of `tools/data/process.py` and `transit.py`):

```sh
python3 tools/data/dec_tiles.py   # decode tiles.bin.gz -> tiles.pkl
python3 tools/data/process.py     # stage 1: project and classify
python3 tools/data/stage2.py      # stage 2: dissolve, heights, bridges
python3 tools/data/stage3.py      # stage 3: trees, chunk and encode -> public/map
python3 tools/data/transit.py     # MBTA shapes, stops, tunnel profiles -> public/transit.json
```

Two further steps need only Node and the files already in `public/`:

```sh
npm run data:tracks     # which track each direction runs on -> adds offsets to public/transit.json
npm run data:buses      # bus and Mattapan route shapes from the MBTA API -> public/buses.json
npm run data:snapshot   # save the live feed for offline development -> public/snapshot.json
```

`data:tracks` must be run again after `transit.py`. `data:buses` lays each bus route over the map's roads: where a route runs along a bridge deck it takes the deck's height, and where it leaves the mapped roads for more than 200 m (the map leaves tunnels out) it is put underground. Run it when the MBTA changes its bus routes. Both API tools respect the keyless rate limit; set `MBTA_API_KEY` to go faster.

## Credits

Map data © OpenStreetMap contributors (ODbL), via OpenFreeMap and OpenMapTiles. Train data: MBTA. Type: Figtree (OFL). Not affiliated with or endorsed by the MBTA.
