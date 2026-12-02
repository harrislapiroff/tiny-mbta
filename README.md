# Tiny MBTA

A tiny, live Boston. Every MBTA subway (Red, Orange, Blue), Green Line and Commuter Rail train, the Mattapan trolley and every bus, running through a little 2.5D model of the city — in the spirit of [Tiny SFO](https://tinysfo.com).

- **Live trains** from the [MBTA V3 API](https://www.mbta.com/developers/v3-api), polled every 10 s (predictions every ~20 s). Between updates each train is moved along its track with an acceleration/cruise/braking profile that reaches each stop at the MBTA's own predicted arrival time, and dwells until the predicted departure.
- **Buses and the Mattapan trolley** follow their route shapes, which are fitted to the mapped streets and tracks: on the right of a two-way street, over bridges and through tunnels. There are too many to fetch predictions for, so each one drives from the last position it reported to the newest (one report, about 10 s, behind). They never creep: a bus that covered little ground stood for part of the time (at the start if it was at a stop, otherwise at the end) and drove the rest briskly, accelerating and braking, never faster than 13.5 m/s (17 m/s for the trolley). If the next report is late, a moving bus carries on briefly, then draws up and waits. A bus that leaves its route (a detour, a trip to the garage) moves in a straight line between reports until it is back. Buses outside the modelled area aren't shown. The panel's *Hide buses* button (or `?buses=0`) turns buses off and stops requesting them.
- **Two tracks**: the MBTA publishes one path per line, shared by both directions. Each direction is moved onto its own track using the tracks and tunnels in the map data (`tools/data/tracks.mjs`), so trains pass instead of meeting head-on. On single track they share, as the real ones do.
- **Tunnels** show through the city as an x-ray: dashed lines and see-through trains. The selected vehicle also shows faintly through buildings and trees that hide it.
- **Rigid bodies**: a bus steers its front axle along the lane and drags its rear axle after it, so the nose swings wide in a turn and the tail cuts in. A 60 ft Silver Line bus's trailer hangs from the joint and is dragged on its own axle, folding up to 48°. Rail cars are rigid between their trucks, and each Green Line car bends in the middle over its centre truck.
- **Queueing and overtaking**: buses (and the trolley) going the same way in the same lane, whatever their routes, keep a gap of 1.8 m standing, more at speed, held back only by not moving forward. A bus whose positions put it beyond one standing ahead pulls out a lane to the left (over 20 m, or more sharply if it is already close), passes it and any standing just in front of it, and pulls back in once its tail is 7 m clear, but only on a straight with that lane clear.
- **Turning round**: a bus (or the trolley) starting its next trip at the end of the line drives round onto it (the two trips joined by the way round between them), keeping its place and speed, instead of being placed afresh.
- **Turns a bus can drive**: bus routes are opened out to no tighter than 12 m, swinging out up to 2 m to the left before and through a right turn (`shapeTurns` in `src/motion.js`, applied when `buses.json` is built). The Mattapan trolley's pole pivots on its roof and keeps its shoe on the wire, swinging out across curves.
- **Jumps**: a vehicle drawn more than 240 m behind or 120 m ahead of where its positions put it (after a silence in the feed, say) is placed afresh, fading out where it was as it fades in where it is.
- **Tap a train** for its destination, next stops with times, car numbers and crowding, and a turntable view of the car. The follow button keeps it in view, held back from the middle so more of the road ahead shows. Tap a line's chip in the panel to jump to one of its trains.
- **Which way**: each label carries a small fan pointing the way the vehicle is going. A followed vehicle's next 400 m of route is painted on the street as a translucent ribbon in its line's colour, with a mark at each stop along it (for a bus, once its predictions have arrived), and its label fades away close in, where the vehicle speaks for itself. If a followed vehicle is put down somewhere else entirely (its reports placed it far from where it was drawn), the view fogs over, moves under the fog and clears on the vehicle in its new place, rather than sweeping across the map.
- **Turn and tilt the camera**: the turn buttons by the zoom controls, `Q`/`E`, a two-finger twist or a right-drag (or shift-drag) turn the view in 45° steps; the compass shows north and turns it back up. The *2D* button (or `T`) looks straight down for a bird's-eye map, *3D* tilts it back.
- **Day and night** follow the real sun over Boston: lit windows, headlights and street lights after dark (poles along the main streets, each lighting a pool of road below it). Try `?sky=day`, `?sky=dusk` or `?sky=night`.

## Running it

It's a static site. Build it, then serve `dist/` from anywhere (GitHub Pages, Netlify, S3, `python3 -m http.server`).

```sh
npm install
npm run dev        # dev build, rebuilt on change, served at http://localhost:8080
npm run build      # production build into dist/
npm run preview    # production build, served at http://localhost:8080
npm test           # unit tests for the track, motion, sun and roof maths
```

Pushes to `main` are tested, built and deployed to GitHub Pages by `.github/workflows/pages.yml`; pull requests are tested and built only.

### The MBTA feed

The page calls `https://api-v3.mbta.com` directly from the browser (CORS is open): vehicles every 10 s, and every rail line's predictions in one request every 20 s: about 9 requests a minute. Bus predictions are fetched only for the selected bus (one more request every 20 s while one is selected). Without an API key the MBTA allows 20 requests per minute per IP, which leaves room for two viewers behind one IP but not many (an office, a kiosk). To use a [key](https://api-v3.mbta.com/register), set `MBTA_API_KEY` when building (`MBTA_API_KEY=… npm run build`, or a repository variable of that name for the Pages workflow). The key ends up in the public bundle, so use one made for this site.

### URL options

| URL | Effect |
| --- | --- |
| `#lat,lon,zoom[,heading[,90]]` | Opens at that view: the heading the camera faces (degrees clockwise from north) and `90` for bird's-eye. The address bar keeps this up to date, so any view can be shared by copying the URL. |
| `?heading=90`, `?top=1` | Opens facing that way, or looking straight down. |
| `?sky=day`, `?sky=dusk`, `?sky=night` | Fixes the time of day. |
| `?snapshot=1` | Dev builds only: replays a saved feed (`public/snapshot.json`), so it works without network access. |
| `?buses=0` | Hides buses (the panel's toggle is remembered between visits). |
| `?clean` | Hides the panel and zoom buttons, for screenshots. |
| `?shadows=0` | Turns off building shadows. |
| `?flags=elastic` | A vehicle that falls behind its positions (after a silence in the feed) drives the stretch it missed, up to 7 minutes behind, instead of being placed afresh. |
| `?peek=0` | Turns off the ribbon showing the road ahead of a followed vehicle. |

### Keys

Arrow keys pan, `+` and `−` zoom, `Q` and `E` turn, `N` turns north up, `T` switches between the tilted and bird's-eye views, `0` returns to downtown, `Esc` deselects the train. The line chips in the panel step through that line's trains.

## How it works

- **Map data** comes from OpenStreetMap via OpenFreeMap's OpenMapTiles vector tiles (z14), turned by the scripts in `tools/data/` into 112 small region files (`public/map/*.bin`, ~8 MB in all, loaded nearest-first). Buildings carry OSM heights where known; elsewhere heights are estimated from footprint size. Small near-rectangular houses get gabled roofs; long, narrow blocks of three to six storeys are drawn as terraces of brick and brownstone row houses, each house a slightly different shade; flat roofs get a parapet and cornice; trees are scattered by rule (woods, parks, street trees along residential roads).
- **Detailed buildings**: the vector tiles carry only a footprint and a height for each building, but OpenStreetMap has more for many of Boston's: building parts, each with its own height and base (the State House's drum, dome and lantern; church towers and spires; the setbacks of the towers), roof shapes and heights, and wall and roof colours and materials. `tools/data/buildings_detail.mjs` fetches them from the Overpass API into `public/map/d_*.bin`, one beside each region file (about 3,000 parts and 5,900 whole buildings, 190 KB in all). Up close, they take the place of the plain buildings they cover (more than half of whose footprint they cover), and churches and towers get plain stone walls instead of rows of office windows. Their roofs (gabled, hipped, half-hipped, pyramidal, dome, onion, skillion, gambrel, mansard, round) are built in `src/roofs.js` as a height field over the footprint, cut into flat pieces, with the walls' tops following the roof so gable ends rise to the ridge; an onion dome is a surface of revolution. Mapped colours are used, toned down where they are plain names (a "red" wall is brick, not #ff0000), and materials choose the palette: brick, brownstone, stone, glass curtain walls, copper roofs gone green, a gold dome. Far out, the plain buildings stay.
- **Rendering** is hand-written WebGL 2. Geometry is meshed in Web Workers, then rendered once into a cache of 512 px tiles (4× MSAA, per-tile shadow maps, emissive and depth channels), so each frame only composites cached tiles and draws the trains. Tile depth is written back during compositing, so trains are hidden by the buildings in front of them and by the ground in tunnels.
- **Road markings** are drawn in the road shader from a few numbers per segment, worked out when a block is meshed (`junctions()` in `src/mesher.worker.js`). Centre and lane lines stop short of junctions. Crosswalks come from the map: wherever a mapped footpath crosses a road there is a zebra with stop lines before it (about 20,000 of them); only where no footpaths are mapped nearby does a junction with a through street get a made-up one. One-way streets come from the map data too: each side of a divided road gets a yellow line along the median and lanes counted out from it, a plain one-way street just lanes. The data has no lane counts, so the number of lanes follows from the road's class, and pieces of road too short to stripe sensibly (slip roads, rotaries) are left plain.
- **View**: an orthographic camera looking down at 45° (or straight down), facing any of eight compass points (`src/camera.js`). Zoom runs from the whole model fitting the screen to 4 CSS px per metre, as on Tiny SFO. Each camera has its own tiles in the cache. When the camera turns or tilts, the screen keeps showing the old tiles through a 2D transform that is exact for the ground (buildings lean a little mid-turn), while tiles for the new view are rendered; once they are ready, it switches over.
- **Trains** are procedural low-poly models of each fleet (Red/Orange/Blue cars, articulated Green Line LRVs, bi-level coaches, cab cars and HSP46-style locomotives, 40 ft and articulated Silver Line buses, the Mattapan PCC streetcar), placed car by car along the MBTA's route shapes. A height profile for each shape (tunnel / surface / bridge) is matched from OSM rail data.

### Checking bus turns

`node tools/data/check_buses.mjs` drives a 40 ft and a 60 ft bus along every bus route, steered as the page steers them, and lists the street corners where a body leaves the roadway (with the current shapes, 0.8% of body-corner checks in street corners, mostly at junctions whose kerbs the map's centre lines don't capture). It changes nothing.

### Rebuilding the map data

```sh
npm run data:map
```

runs the whole pipeline (`tools/data/rebuild.sh`). It needs Node 22+ and Python 3 with `numpy`, `shapely`, `mapbox-vector-tile` and `mapbox-earcut`, and network access to `tiles.openfreemap.org`, `api-v3.mbta.com` and `overpass-api.de`. Downloads and intermediate files are kept in `.mapbuild/`; delete it to start from fresh data. The steps:

| Step | Output |
| --- | --- |
| `fetch_tiles.mjs`, `dec_tiles.py` | OpenFreeMap z14 vector tiles for the area |
| `fetch_mbta.mjs` | The MBTA's rail routes, shapes and stops |
| `trees_from_map.py` | The trees in the current map, to carry over (the script that first scattered them is not in this repository) |
| `process.py`, `stage2.py` | Geometry projected, classified and dissolved; building heights; bridge heights (spans side by side share one); one-way streets; the tunnels, set aside in `tools/data/tunnels.json` |
| `stage3.py` | `public/map/*.bin` |
| `buildings_detail.mjs` | `public/map/d_*.bin`: building parts and buildings with roof shapes, colours or materials, from one Overpass query (kept in `.mapbuild/osm_detail.json`); notes in `public/map/index.json` which blocks have them |
| `transit.py` | `public/transit.json`: rail shapes with their height profiles, and stops |
| `tracks.mjs` | Adds to `transit.json` which track each direction runs on, from the mapped tracks and tunnels |
| `buses.mjs` | `public/buses.json`: bus routes moved sideways onto their streets (the right-hand side of a two-way street, the middle of a one-way one), raised onto bridge decks and sunk into tunnels |

`npm run data:detail` reruns the detailed buildings alone (behind a proxy, Node's `fetch` needs `NODE_USE_ENV_PROXY=1`; `--input file.json` reads a saved Overpass response instead, such as the small `test/fixtures/osm_detail.json`). `npm run data:tracks` and `npm run data:buses` rerun the last two alone (run `data:buses` when the MBTA changes its bus routes), and `npm run data:snapshot` saves the live feed for offline development. The API tools respect the keyless rate limit; set `MBTA_API_KEY` to go faster.

## Credits

Map data © OpenStreetMap contributors (ODbL), via OpenFreeMap and OpenMapTiles. Train data: MBTA. Type: Figtree (OFL). Not affiliated with or endorsed by the MBTA.
