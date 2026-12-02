// Bus route shapes → public/buses.json
//
//   node tools/data/buses.mjs [--cache <dir>]
//
// Downloads every bus route's shapes from the MBTA API and fits them to the map: each is moved sideways onto
// the street it follows (the right-hand side of a two-way street, the middle of a one-way one), raised onto
// bridge decks, and sunk into the tunnels stage2.py recorded. Turns are opened out to what a bus can drive
// (shapeTurns in src/motion.js). Then simplified, in the map's local metres.
// About 20 requests; without MBTA_API_KEY they are spaced out to respect the rate limit (a minute or so).
import { writeFileSync } from 'node:fs'
import { api, decodePolyline, mapLines, tunnelLines, SegmentIndex, smoothOffsets } from './mbta.mjs'
import { project, LINE_CLASSES, LINE_STYLE } from '../../src/config.js'
import { shapeTurns } from '../../src/motion.js'

const cacheAt = process.argv.indexOf('--cache')
const cache = cacheAt > 0 ? process.argv[cacheAt + 1] : null
const STEP = 8 // metres between samples when reading heights
const TUNNEL_Z = -8
const KEEP_RIGHT = 1.75 // metres right of the centre line on a two-way street

// ---- the map's roads and rails
const { bounds, lines } = mapLines()
const [BX0, BY0, BX1, BY1] = bounds
const roads = new SegmentIndex(40), decks = new SegmentIndex(40), tunnels = new SegmentIndex(40)
for (const l of lines) {
	const name = LINE_CLASSES[l.cls]
	if (LINE_STYLE[name][4] !== 0) continue
	// driveways and car-park aisles are roads too, but a bus route is not following one
	const data = { oneway: !!(l.flags & 8), minor: !!(l.flags & 4) }
	for (let k = 1; k < l.pts.length; k++) {
		roads.add(l.pts[k - 1], l.pts[k], data)
		if (l.flags & 1) decks.add(l.pts[k - 1], l.pts[k])
	}
}
for (const [cls, pts] of tunnelLines()) if (LINE_STYLE[cls][4] === 0) for (let k = 1; k < pts.length; k++) tunnels.add(pts[k - 1], pts[k], { busway: cls === 'busway' })
console.log('map:', roads.n, 'road segments,', decks.n, 'on bridges,', tunnels.n, 'in tunnels')

// ---- MBTA routes, patterns and shapes
const routeList = (await api('/routes?filter[type]=3&fields[route]=short_name,long_name,type,direction_names,direction_destinations', cache)).data.filter((r) => r.attributes.type === 3)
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

// what runs our way near a sample: [{ lat: metres to the right of travel, d, seg }], nearest first
function alongside(index, pts, k, reach) {
	const p = pts[k], a = pts[Math.max(0, k - 1)], b = pts[Math.min(pts.length - 1, k + 1)]
	const hx = b[0] - a[0], hy = b[1] - a[1], hl = Math.hypot(hx, hy) || 1
	const out = []
	for (const c of index.near(p[0], p[1], reach)) {
		const s = c.seg, sx = s.b[0] - s.a[0], sy = s.b[1] - s.a[1], sl = Math.hypot(sx, sy) || 1
		const cos = (hx * sx + hy * sy) / (hl * sl)
		if (Math.abs(cos) < 0.9) continue
		out.push({ lat: ((c.px - p[0]) * hy - (c.py - p[1]) * hx) / hl, d: c.d, t: c.t, seg: s, same: cos > 0 })
	}
	return out
}

// Fit a path, sampled every STEP metres, to the map. Returns its points moved onto the streets, with heights.
function fit(pts) {
	const n = pts.length
	const z = new Float64Array(n), off = new Float64Array(n).fill(NaN)
	const under = new Uint8Array(n)
	for (let k = 0; k < n; k++) {
		if (!inMap(pts[k])) continue
		const street = alongside(roads, pts, k, 14).filter((c) => !c.seg.data.minor || c.d < 4)[0]
		const tunnel = alongside(tunnels, pts, k, 14)[0]
		// Underground? A bus-only tunnel is certainly where the bus is. A road tunnel often has a street on top of
		// it, and that is where a bus route near both is running; it is in the tunnel only if no street is there.
		if (tunnel && (tunnel.seg.data.busway ? tunnel.d < 9 : !street)) {
			under[k] = 1
			off[k] = tunnel.lat
			continue
		}
		if (street) off[k] = street.lat + (street.seg.data.oneway ? 0 : KEEP_RIGHT)
		// a deck counts only if it runs our way: roads passing under a bridge cross it instead
		const deck = alongside(decks, pts, k, 14)[0]
		if (deck) z[k] = deck.seg.a[2] + (deck.seg.b[2] - deck.seg.a[2]) * deck.t
	}
	// a single stray sample on or off a deck is noise
	for (const [i, j] of runs(Array.from(z, (v) => v === 0), 1)) if (j - i + 1 <= 2 && i > 0 && j < n - 1) for (let k = i; k <= j; k++) z[k] = (z[i - 1] + z[j + 1]) / 2
	// tunnels: real ones are long; short gaps inside one (a junction underground) are still tunnel
	for (const [i, j] of runs(Array.from(under, (v) => !v), 1)) if ((j - i + 1) * STEP < 60 && i > 0 && j < n - 1) for (let k = i; k <= j; k++) under[k] = 1
	const tunnels_ = runs(under, Math.ceil(80 / STEP))
	for (const [i, j] of tunnels_) for (let k = i; k <= j; k++) z[k] = TUNNEL_Z
	// ramps: no steeper than 1 in 12, eased outward from every raised or sunk stretch
	const max = STEP / 12
	for (let k = 1; k < n; k++) if (Math.abs(z[k]) < Math.abs(z[k - 1]) - max) z[k] = z[k - 1] - Math.sign(z[k - 1]) * max
	for (let k = n - 2; k >= 0; k--) if (Math.abs(z[k]) < Math.abs(z[k + 1]) - max) z[k] = z[k + 1] - Math.sign(z[k + 1]) * max
	// move each sample sideways onto its street; where none was found, stay right of the published path
	const found = off.filter((v) => !Number.isNaN(v)).length
	const sm = smoothOffsets(off, STEP, KEEP_RIGHT, 5)
	const out = pts.map((p, k) => {
		const a = pts[Math.max(0, k - 1)], b = pts[Math.min(n - 1, k + 1)]
		const hx = b[0] - a[0], hy = b[1] - a[1], hl = Math.hypot(hx, hy) || 1
		return [p[0] + (hy / hl) * sm[k], p[1] - (hx / hl) * sm[k], z[k]]
	})
	return { pts: out, tunnels: tunnels_, found, inside: pts.filter((p) => inMap(p)).length }
}

// ---- build
const shapes = {}
let points = 0, matched = 0, sampled = 0
const tunnelLog = new Map()
for (const [sid, poly] of rawShapes) {
	const [route, dir, typ] = dirOf.get(sid) || []
	if (!route) continue // not a current pattern of a route we draw
	const ll = decodePolyline(poly).map(([lon, lat]) => project(lon, lat))
	if (!ll.some((p) => inMap(p))) continue
	const fitted = fit(resample(ll, STEP))
	const pts = fitted.pts
	matched += fitted.found
	sampled += fitted.inside
	for (const [i, j] of fitted.tunnels) {
		const key = `${route}: ${Math.round(pts[i][0] / 50) * 50},${Math.round(pts[i][1] / 50) * 50} → ${Math.round(pts[j][0] / 50) * 50},${Math.round(pts[j][1] / 50) * 50}`
		tunnelLog.set(key, (j - i) * STEP)
	}
	// turns a bus can drive: no tighter than 12 m, swinging out up to 2 m before a right turn (see shapeTurns)
	const turned = shapeTurns(pts.flat(), 12, 2.0)
	pts.length = 0
	for (let i = 0; i < turned.length; i += 3) pts.push([turned[i], turned[i + 1], turned[i + 2]])
	// keep detail inside the model (enough to hold the turns' curves), very little beyond its edge
	const out = []
	let run = [], inside = null
	const flush = () => {
		if (run.length) out.push(...simplify(run, inside ? 0.3 : 25).slice(out.length ? 1 : 0))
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
console.log(`${Math.round((100 * matched) / sampled)}% of the routes' length inside the model matched to a mapped street`)
console.log('tunnels:')
for (const [k, len] of [...tunnelLog].sort()) console.log(`  ${k}  (${len} m)`)
const json = JSON.stringify({ routes, shapes })
writeFileSync('public/buses.json', json)
console.log(`wrote public/buses.json: ${Object.keys(shapes).length} shapes, ${points} points, ${(json.length / 1e6).toFixed(2)} MB`)
