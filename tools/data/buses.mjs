// Bus (and Mattapan trolley) route shapes → public/buses.json
//
//   node tools/data/buses.mjs [--cache <dir>]
//
// Downloads every bus route's shapes from the MBTA API, lays them over the map's own roads to find where they
// climb onto bridges or run in tunnels, simplifies them and writes them in the map's local metres.
// About 20 requests; without MBTA_API_KEY they are spaced out to respect the rate limit (a minute or so).
import { writeFileSync } from 'node:fs'
import { api, decodePolyline, mapLines, SegmentIndex } from './mbta.mjs'
import { project, LINE_CLASSES, LINE_STYLE } from '../../src/config.js'

const cacheAt = process.argv.indexOf('--cache')
const cache = cacheAt > 0 ? process.argv[cacheAt + 1] : null
const STEP = 8 // metres between samples when reading heights
const TUNNEL_Z = -8

// ---- the map's roads and rails
const { bounds, lines } = mapLines()
const [BX0, BY0, BX1, BY1] = bounds
const roads = new SegmentIndex(40), decks = new SegmentIndex(40), rails = new SegmentIndex(40)
for (const l of lines) {
	const name = LINE_CLASSES[l.cls], kind = LINE_STYLE[name][4]
	const isRail = name === 'light_rail' || name === 'subway' || name === 'rail'
	if (kind !== 0 && !isRail) continue
	for (let k = 1; k < l.pts.length; k++) {
		const a = l.pts[k - 1], b = l.pts[k]
		;(isRail ? rails : roads).add(a, b)
		if (!isRail && l.flags & 1) decks.add(a, b)
	}
}
console.log('map:', roads.n, 'road segments,', decks.n, 'on bridges')

// ---- MBTA routes, patterns and shapes
const routeList = (await api('/routes?filter[type]=0,3&fields[route]=short_name,long_name,type,direction_names,direction_destinations', cache)).data.filter((r) => r.attributes.type === 3 || r.id === 'Mattapan')
const ids = routeList.map((r) => r.id)
const dirOf = new Map() // shape id -> [route, direction, typicality]
const rawShapes = new Map()
for (let i = 0; i < ids.length; i += 25) {
	const batch = ids.slice(i, i + 25).join(',')
	const pats = await api(`/route_patterns?filter[route]=${batch}&include=representative_trip&fields[route_pattern]=direction_id,typicality&fields[trip]=direction_id`, cache)
	const trips = new Map((pats.included || []).map((t) => [t.id, t]))
	for (const p of pats.data) {
		const sid = trips.get(p.relationships.representative_trip?.data?.id)?.relationships?.shape?.data?.id
		if (sid && !dirOf.has(sid)) dirOf.set(sid, [p.relationships.route.data.id, p.attributes.direction_id, p.attributes.typicality])
	}
	const shapes = await api(`/shapes?filter[route]=${batch}`, cache)
	for (const s of shapes.data) rawShapes.set(s.id, s.attributes.polyline)
	console.log(`routes ${i + 1}–${Math.min(ids.length, i + 25)} of ${ids.length}: ${rawShapes.size} shapes`)
}

// ---- geometry helpers
const inMap = (p, m = 0) => p[0] > BX0 - m && p[0] < BX1 + m && p[1] > BY0 - m && p[1] < BY1 + m
function resample(pts, step) {
	const out = [pts[0]]
	for (let k = 1; k < pts.length; k++) {
		const a = pts[k - 1], b = pts[k], L = Math.hypot(b[0] - a[0], b[1] - a[1])
		const n = Math.max(1, Math.ceil(L / step))
		for (let q = 1; q <= n; q++) out.push([a[0] + ((b[0] - a[0]) * q) / n, a[1] + ((b[1] - a[1]) * q) / n])
	}
	return out
}
// Douglas–Peucker in x, y and (weighted) z
function simplify(pts, tol) {
	const keep = new Uint8Array(pts.length)
	keep[0] = keep[pts.length - 1] = 1
	const stack = [[0, pts.length - 1]]
	while (stack.length) {
		const [i, j] = stack.pop()
		const a = pts[i], b = pts[j]
		const dx = b[0] - a[0], dy = b[1] - a[1], dz = (b[2] - a[2]) * 3, L2 = dx * dx + dy * dy + dz * dz || 1
		let worst = 0, at = -1
		for (let k = i + 1; k < j; k++) {
			const p = pts[k], ex = p[0] - a[0], ey = p[1] - a[1], ez = (p[2] - a[2]) * 3
			const t = Math.max(0, Math.min(1, (ex * dx + ey * dy + ez * dz) / L2))
			const d = Math.hypot(ex - dx * t, ey - dy * t, ez - dz * t)
			if (d > worst) (worst = d), (at = k)
		}
		if (worst > tol) {
			keep[at] = 1
			stack.push([i, at], [at, j])
		}
	}
	return pts.filter((_, k) => keep[k])
}
// runs of consecutive true values at least `min` long
function runs(flags, min) {
	const out = []
	for (let i = 0; i < flags.length; i++) {
		if (!flags[i]) continue
		let j = i
		while (j + 1 < flags.length && flags[j + 1]) j++
		if (j - i + 1 >= min) out.push([i, j])
		i = j
	}
	return out
}

// Heights along a path sampled every STEP metres: bridge decks from the map, tunnels where the map has no road.
function heights(pts, isRail) {
	const n = pts.length
	const z = new Float64Array(n)
	const lost = new Uint8Array(n)
	for (let k = 0; k < n; k++) {
		const p = pts[k]
		if (!inMap(p)) continue
		const a = pts[Math.max(0, k - 1)], b = pts[Math.min(n - 1, k + 1)]
		const hx = b[0] - a[0], hy = b[1] - a[1], hl = Math.hypot(hx, hy) || 1
		// a deck counts only if it runs our way: roads passing under a bridge cross it instead
		for (const c of decks.near(p[0], p[1], 14)) {
			const s = c.seg, sx = s.b[0] - s.a[0], sy = s.b[1] - s.a[1], sl = Math.hypot(sx, sy) || 1
			if (Math.abs(hx * sx + hy * sy) / (hl * sl) < 0.9) continue
			z[k] = s.a[2] + (s.b[2] - s.a[2]) * c.t
			break
		}
		lost[k] = (isRail ? rails : roads).near(p[0], p[1], isRail ? 25 : 32).length === 0
	}
	// a single stray sample on or off a deck is noise
	for (const [i, j] of runs(Array.from(z, (v) => v === 0), 1)) if (j - i + 1 <= 2 && i > 0 && j < n - 1) for (let k = i; k <= j; k++) z[k] = (z[i - 1] + z[j + 1]) / 2
	// where the path leaves the map's roads for a long stretch, it has gone underground
	const tunnels = runs(lost, Math.ceil(220 / STEP))
	for (const [i, j] of tunnels) for (let k = i; k <= j; k++) z[k] = TUNNEL_Z
	// ramps: no steeper than 1 in 12, eased outward from every raised or sunk stretch
	const max = STEP / 12
	for (let k = 1; k < n; k++) if (Math.abs(z[k]) < Math.abs(z[k - 1]) - max) z[k] = z[k - 1] - Math.sign(z[k - 1]) * max
	for (let k = n - 2; k >= 0; k--) if (Math.abs(z[k]) < Math.abs(z[k + 1]) - max) z[k] = z[k + 1] - Math.sign(z[k + 1]) * max
	return { z, tunnels }
}

// ---- build
const shapes = {}
let points = 0
const tunnelLog = new Map()
for (const [sid, poly] of rawShapes) {
	const [route, dir, typ] = dirOf.get(sid) || []
	if (!route) continue // not a current pattern of a route we draw
	const ll = decodePolyline(poly).map(([lon, lat]) => project(lon, lat))
	if (!ll.some((p) => inMap(p))) continue
	const pts = resample(ll, STEP)
	const { z, tunnels } = heights(pts, route === 'Mattapan')
	pts.forEach((p, k) => (p[2] = z[k]))
	for (const [i, j] of tunnels) {
		const key = `${route}: ${Math.round(pts[i][0] / 50) * 50},${Math.round(pts[i][1] / 50) * 50} → ${Math.round(pts[j][0] / 50) * 50},${Math.round(pts[j][1] / 50) * 50}`
		tunnelLog.set(key, (j - i) * STEP)
	}
	// keep detail inside the model, very little beyond its edge
	const out = []
	let run = [], inside = null
	const flush = () => {
		if (run.length) out.push(...simplify(run, inside ? 0.9 : 25).slice(out.length ? 1 : 0))
	}
	for (const p of pts) {
		const now = inMap(p, 300)
		if (inside !== null && now !== inside) {
			run.push(p)
			flush()
			run = []
		}
		inside = now
		run.push(p)
	}
	flush()
	// decimetres, delta-coded: x, y, z triples
	const d = []
	let px = 0, py = 0, pz = 0
	for (const p of out) {
		const x = Math.round(p[0] * 10), y = Math.round(p[1] * 10), zz = Math.round(p[2] * 10)
		d.push(x - px, y - py, zz - pz)
		;(px = x), (py = y), (pz = zz)
	}
	shapes[sid] = { route, dir, typ, d }
	points += out.length
}
const routes = {}
for (const r of routeList) {
	const a = r.attributes
	routes[r.id] = { name: a.long_name, short: a.short_name, dest: a.direction_destinations, dirs: a.direction_names }
}
// the trolley's stops, in transit.json's form, so its stations are named on the map like the other rail lines
const stops = {}
const st = await api('/stops?filter[route]=Mattapan&include=parent_station&fields[stop]=name,latitude,longitude,vehicle_type,location_type', cache)
for (const s of st.data) {
	const a = s.attributes
	const [x, y] = project(a.longitude, a.latitude)
	stops[s.id] = { n: a.name, x: +x.toFixed(1), y: +y.toFixed(1), p: s.relationships.parent_station?.data?.id || null, lt: a.location_type, vt: a.vehicle_type ?? 0 }
}
console.log('tunnels found:')
for (const [k, len] of [...tunnelLog].sort()) console.log(`  ${k}  (${len} m)`)
const json = JSON.stringify({ routes, shapes, stops })
writeFileSync('public/buses.json', json)
console.log(`wrote public/buses.json: ${Object.keys(shapes).length} shapes, ${points} points, ${(json.length / 1e6).toFixed(2)} MB`)
