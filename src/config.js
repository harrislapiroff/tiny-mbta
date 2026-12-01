// Shared constants for Tiny MBTA. Everything that both the page and the mesher worker need lives here.

export const LAT0 = 42.3225
export const LON0 = -71.065
const C = 40075016.686
const K = Math.cos((LAT0 * Math.PI) / 180)
const merc = (lon, lat) => {
	const r = (lat * Math.PI) / 180
	return [(lon + 180) / 360, (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2]
}
const [MX0, MY0] = merc(LON0, LAT0)
/** WGS84 → the map's local metres (x east, y north), the same scaled Web Mercator the map data was cut in. */
export function project(lon, lat) {
	const [mx, my] = merc(lon, lat)
	return [(mx - MX0) * C * K, -(my - MY0) * C * K]
}
/** The inverse of project(): local metres → [lon, lat]. */
export function unproject(x, y) {
	const mx = x / (C * K) + MX0, my = -y / (C * K) + MY0
	return [mx * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * my))) * 180) / Math.PI]
}

// The usual camera looks down at 45°, like an isometric model on a table (camera.js turns and tilts it).
export const ELEV = Math.PI / 4
export const S = Math.sin(ELEV)
export const Cc = Math.cos(ELEV)
export const MAX_SCALE = 4 // CSS px per metre, as on Tiny SFO

// The sun: low in the south-west so towers throw long shadows to the north-east, across the view.
// SUN points from the ground toward the sun (azimuth clockwise from north).
const sunAz = (242 * Math.PI) / 180, sunEl = (42 * Math.PI) / 180
export const SUN = [Math.sin(sunAz) * Math.cos(sunEl), Math.cos(sunAz) * Math.cos(sunEl), Math.sin(sunEl)]

export const hex = (h) => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255]

// Ground classes, in the order stage3.py writes them (bottom to top).
export const GROUND_CLASSES = [
	'residential', 'commercial', 'industrial', 'railway', 'institution', 'concrete', 'farm', 'cemetery', 'airfield',
	'grass', 'golf', 'scrub', 'wetland', 'sand', 'rock', 'wood', 'pitch', 'track', 'playground', 'apron', 'plaza',
	'water', 'pool', 'pier', 'platform',
]
export const LAND = '#e4d8c2'
export const GROUND_STYLE = {
	residential: ['#ddd8c0', 0.05], commercial: ['#e6d6bd', 0.04], industrial: ['#d6d0c6', 0.05], railway: ['#cfc4b2', 0.06],
	institution: ['#e9dcc4', 0.04], concrete: ['#cfccc6', 0.03], farm: ['#c9cf98', 0.1], cemetery: ['#a9c98a', 0.12],
	airfield: ['#b9c993', 0.08], grass: ['#9fcb78', 0.12], golf: ['#a7d483', 0.08], scrub: ['#9fbc7a', 0.16],
	wetland: ['#a9bd8d', 0.14], sand: ['#eadcb4', 0.06], rock: ['#c4beb4', 0.1], wood: ['#7fae62', 0.16],
	pitch: ['#8ac76b', 0.05], track: ['#c98f72', 0.04], playground: ['#d9c7a2', 0.05], apron: ['#c3c3bf', 0.03],
	plaza: ['#ddd3c3', 0.04], water: ['#5f9fae', 0.05], pool: ['#79c6d8', 0.02], pier: ['#b9a98f', 0.05],
	platform: ['#d3d0c9', 0.03],
}

// Line classes, as stage3.py numbers them. [casing width, casing colour, fill width, fill colour, kind]
export const LINE_CLASSES = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'track', 'busway', 'path',
	'steps', 'rail', 'subway', 'light_rail', 'platform', 'pier', 'stream', 'river', 'runway', 'taxiway', 'cycleway', 'footway']
// kind: 0 road, 1 rail, 2 water, 3 path, 4 runway, 5 platform
export const LINE_STYLE = {
	motorway: [18, '#a9a49b', 15.5, '#6b6f75', 0, 9], trunk: [16.5, '#b4aea3', 13.5, '#6d7177', 0, 8],
	primary: [21, '#dcd3c3', 14, '#73767b', 0, 7], secondary: [19, '#dcd3c3', 12.5, '#75787d', 0, 6],
	tertiary: [16, '#dcd3c3', 10.5, '#787b80', 0, 5], minor: [14, '#ddd5c6', 8.5, '#7b7e83', 0, 4],
	service: [0, '#000000', 5, '#8a8c8f', 0, 3], track: [0, '#000000', 3.2, '#b7a586', 3, 2], busway: [0, '#000', 7, '#8b4b45', 0, 3],
	path: [0, '#000', 2, '#efe6d4', 3, 1], steps: [0, '#000', 2.4, '#d8cfc0', 3, 1], footway: [0, '#000', 2.2, '#ede4d2', 3, 1],
	cycleway: [0, '#000', 2.4, '#b9cfa9', 3, 1],
	rail: [5.2, '#a79d90', 3.0, '#6d5f52', 1, 2], subway: [5.2, '#a79d90', 3.0, '#6d5f52', 1, 2], light_rail: [4.6, '#a79d90', 3.0, '#6d5f52', 1, 2],
	platform: [0, '#000', 3.4, '#d9d6cf', 5, 2], pier: [0, '#000', 4, '#b9a98f', 3, 1],
	stream: [0, '#000', 2.5, '#6aa6b4', 2, 0], river: [0, '#000', 9, '#5f9fae', 2, 0],
	runway: [0, '#000', 46, '#5c6066', 4, 10], taxiway: [0, '#000', 23, '#6c7075', 4, 9],
}

// How each road class is striped (see LINE_FS in shaders.js):
// 1 a double yellow centre line; 2 that, and solid white lines marking off the parking lanes;
// 3 that, and dashed lane lines, two lanes each way; 4 as 3, with a white line along the outer edge as well.
// One-way roads of any of these get a yellow line on the left and lanes counted out from it instead.
export const LINE_MARKING = { motorway: 4, trunk: 4, primary: 3, secondary: 2, tertiary: 1 }
// Roads that form junctions worth marking; driveways, alleys and car parks don't interrupt the lines.
export const JUNCTION_ROADS = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor']

export const ROUTE_COLORS = {
	Red: '#DA291C', Orange: '#ED8B00', Blue: '#003DA5', Green: '#00843D', CR: '#80276C', Mattapan: '#DA291C', Bus: '#FFC72C', SL: '#7C878E',
}
const RAPID = new Set(['Red', 'Orange', 'Blue'])
/** The family a route id belongs to: Red, Orange, Blue, Green (any branch), CR (any commuter rail line), Mattapan, or Bus. */
export const kindOf = (route) =>
	route == null ? undefined : route.startsWith('CR-') ? 'CR' : route.startsWith('Green-') ? 'Green' : RAPID.has(route) || route === 'Mattapan' ? route : 'Bus'
/** Silver Line routes carry numeric ids in the feed. */
export const SILVER_LINE = { 741: 'SL1', 742: 'SL2', 743: 'SL3', 746: 'SLW', 749: 'SL5', 751: 'SL4' }
/** What riders call a bus route: its number, or the Silver Line name. */
export const busName = (route) => SILVER_LINE[route] || route
