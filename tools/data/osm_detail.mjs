// Reading OpenStreetMap's 3D building tags (Simple 3D Buildings) and packing the result for the map.
// Pure functions, used by buildings_detail.mjs and the unit tests.
import { shapeCode, signedArea, centroid, inRings } from '../../src/roofs.js'

// ------------------------------------------------------------------ tag values
// Colours as mappers write them. The plain names are toned down: "red" on a building means brick, not #ff0000.
const NAMED = {
	white: '#eeebe4', black: '#3b3b3d', grey: '#8f8f8c', gray: '#8f8f8c', red: '#a4503e', green: '#6c9a7a', blue: '#5b7a99',
	yellow: '#dcc77e', orange: '#c98a52', brown: '#7a5642', beige: '#d9c8a5', tan: '#c8ab84', gold: '#d8b04a',
	silver: '#c0c4c7', maroon: '#6e3530', cream: '#efe5c8', pink: '#d9a7a0', purple: '#6f5b80', ivory: '#f2eee0',
	lightgrey: '#c4c4c0', lightgray: '#c4c4c0', darkgrey: '#5f5f5e', darkgray: '#5f5f5e', darkred: '#7d3a2e',
	darkgreen: '#4b6b52', lightblue: '#a9c0d3', darkblue: '#3e5470', lightyellow: '#efe6b5', sandybrown: '#d4a06a',
	terracotta: '#b8664a', brick: '#a4503e', copper: '#6fa58c', verdigris: '#6fa58c', bronze: '#8c6b3f', slate: '#5a5f66',
	navy: '#38475e', teal: '#4f8a87', olive: '#77744a', khaki: '#cdbf8a', wheat: '#e4d3ad', linen: '#efe8dc',
	whitesmoke: '#f0eeea', gainsboro: '#dad9d5', lightslategray: '#8a96a3', slategray: '#6f7c88', dimgray: '#6b6b69',
	dimgrey: '#6b6b69', darkslategray: '#3f4f4f', burlywood: '#d6b98a', peru: '#c08a55', sienna: '#94573a',
	saddlebrown: '#7b4a2a', chocolate: '#a9643a', firebrick: '#9e3b34', indianred: '#b9645c', rosybrown: '#b99290',
	salmon: '#dc9681', coral: '#d98468', tomato: '#cf6450', crimson: '#a83440', goldenrod: '#cfa23e', darkgoldenrod: '#a9822e',
	palegoldenrod: '#e6dfaa', antiquewhite: '#f3e9d8', bisque: '#f2dcc0', blanchedalmond: '#f3e4c8', cornsilk: '#f6efd6',
	floralwhite: '#f8f4ea', ghostwhite: '#f3f3f6', honeydew: '#eef5ec', lavender: '#e2e2f0', mintcream: '#f0f7f2',
	mistyrose: '#f3dfdc', navajowhite: '#f1d9b4', oldlace: '#f6f0e2', papayawhip: '#f6ead6', peachpuff: '#f1d3b8',
	seashell: '#f7efe8', snow: '#f8f5f4', azure: '#eef6f6', aliceblue: '#ecf2f7', lightcyan: '#dcf0f0', powderblue: '#b6d4da',
	skyblue: '#93c3d8', steelblue: '#4f7d9e', cadetblue: '#5f969a', cornflowerblue: '#6f90c9', royalblue: '#4a6bbf',
	midnightblue: '#2d3555', seagreen: '#3f7a5a', forestgreen: '#3f6e3f', olivedrab: '#647a3a', darkolivegreen: '#535d3a',
	darkseagreen: '#8fae8f', lightgreen: '#a4cf9c', palegreen: '#a8d8a0', limegreen: '#6ab04f', mediumseagreen: '#5a9f75',
	aquamarine: '#8ed3be', turquoise: '#5cc0b6', lime: '#86c24f', aqua: '#6cc6c6', cyan: '#6cc6c6', magenta: '#b05fa8',
	fuchsia: '#b05fa8', violet: '#c49ac4', plum: '#c3a0c3', orchid: '#c98fc4', thistle: '#d6c4d6', lightpink: '#e7bcc0',
	hotpink: '#d77ba3', deeppink: '#c9558a', darkorange: '#d47e3a', lightsalmon: '#e6a585', lightcoral: '#d98b86',
	darkkhaki: '#b4aa74', moccasin: '#efdcb4', lemonchiffon: '#f5efc6', lightgoldenrodyellow: '#f0eecb',
}
/**
 * A colour tag as [r, g, b] (0–255), or null. Garish ones are toned down, as paint and weather do: walls more than
 * roofs, which may be gilded or copper.
 */
export function parseColour(s, maxSat = 0.33) {
	const c = rawColour(s)
	return c && tone(c, maxSat)
}
// Saturation held to maxSat and lightness to 0.24–0.93 (HSL), keeping the hue.
export function tone([r, g, b], maxSat = 0.33) {
	const mx = Math.max(r, g, b) / 255, mn = Math.min(r, g, b) / 255
	const l = (mx + mn) / 2, d = mx - mn
	const sat = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1))
	const L = Math.max(0.24, Math.min(0.93, l)), S = Math.min(maxSat, sat)
	if (L === l && S === sat) return [r, g, b]
	const k = d === 0 ? 0 : (1 - Math.abs(2 * L - 1)) * S / d
	return [r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, (L + (v / 255 - l) * k) * 255))))
}
function rawColour(s) {
	if (!s) return null
	s = String(s).trim().toLowerCase().split(';')[0].trim()
	let m = s.match(/^#?([0-9a-f]{6})$/)
	if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16))
	m = s.match(/^#([0-9a-f]{3})$/)
	if (m) return [0, 1, 2].map((i) => parseInt(m[1][i] + m[1][i], 16))
	const n = s.replace(/[\s_-]/g, '')
	if (NAMED[n]) return rawColour(NAMED[n])
	// "light brown", "dark red"
	const lm = n.match(/^(light|dark)(.+)$/)
	if (lm && NAMED[lm[2]]) {
		const c = rawColour(NAMED[lm[2]])
		return c.map((v) => Math.round(lm[1] === 'light' ? v + (255 - v) * 0.4 : v * 0.65))
	}
	return null
}

/** A length tag in metres ("12", "12 m", "40 ft", "40'", "12'6\""), or NaN. */
export function parseLength(s) {
	if (s == null) return NaN
	s = String(s).trim().split(';')[0].replace(',', '.').trim()
	let m = s.match(/^(-?[\d.]+)\s*'\s*(?:([\d.]+)\s*")?$/)
	if (m) return Number(m[1]) * 0.3048 + (m[2] ? Number(m[2]) * 0.0254 : 0)
	m = s.match(/^(-?[\d.]+)\s*(m|metres?|meters?|ft|feet)?$/i)
	if (!m) return NaN
	const v = Number(m[1])
	return /^f/i.test(m[2] || '') ? v * 0.3048 : v
}
export const parseNumber = (s) => (s == null ? NaN : Number(String(s).split(';')[0].replace(',', '.').trim()))

const POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW']
/** roof:direction in degrees clockwise from north (numbers or compass points), or null. */
export function parseDirection(s) {
	if (s == null) return null
	s = String(s).trim().toUpperCase()
	const k = POINTS.indexOf(s)
	if (k >= 0) return k * 22.5
	const v = Number(s)
	return Number.isFinite(v) ? ((v % 360) + 360) % 360 : null
}

// Wall materials: 0 unknown, 1 brick, 2 stone, 3 glass, 4 wood (and siding), 5 concrete, 6 metal, 7 plaster, 8 brownstone
const WALL = {
	brick: 1, stone: 2, granite: 2, limestone: 2, marble: 2, sandstone: 8, brownstone: 8, glass: 3, mirror: 3,
	wood: 4, timber: 4, timber_framing: 4, vinyl: 4, clapboard: 4, siding: 4, concrete: 5, reinforced_concrete: 5,
	cement_block: 5, block: 5, metal: 6, steel: 6, metal_plates: 6, aluminium: 6, aluminum: 6, plaster: 7, stucco: 7, render: 7,
}
// Roof materials: 0 unknown, 1 tiles, 2 slate, 3 metal, 4 copper, 5 glass, 6 gold, 7 asphalt and shingles, 8 concrete and gravel
const ROOF = {
	roof_tiles: 1, tiles: 1, tile: 1, clay: 1, slate: 2, metal: 3, tin: 3, steel: 3, zinc: 3, lead: 3, metal_sheet: 3,
	aluminium: 3, copper: 4, glass: 5, gold: 6, gilded: 6, asphalt: 7, tar_paper: 7, asphalt_shingle: 7, shingle: 7,
	shingles: 7, bitumen: 7, eternit: 7, concrete: 8, gravel: 8, stone: 8, pebblestone: 8,
}
const code = (table, s) => (s ? table[String(s).trim().toLowerCase().split(';')[0].replace(/\s+/g, '_')] || 0 : 0)
export const wallMaterial = (s) => code(WALL, s)
export const roofMaterial = (s) => code(ROOF, s)

const LEVEL = 3.2, ROOF_LEVEL = 3
// Buildings without rows of office windows: churches, their towers and steeples, chimneys
const PLAIN = /^(church|cathedral|chapel|mosque|synagogue|temple|shrine|religious|tower|steeple|spire|bell_tower|belfry|chimney|stack|water_tower|dome|roof)$/
/**
 * What a building or building part says about its shape, from its tags: heights in metres (0 where unknown),
 * roof shape code, roof height (0 where unknown), direction, orientation, colours and materials.
 * levelsOnly: the height was counted from levels, so it stops at the eaves and the roof goes on top.
 */
export function readTags(t) {
	const isPart = !!t['building:part'] && t['building:part'] !== 'no'
	let h = parseLength(t.height), levelsOnly = false
	const roofLevels = parseNumber(t['roof:levels'])
	let roofH = parseLength(t['roof:height'])
	if (!(roofH >= 0) && roofLevels >= 0) roofH = roofLevels * ROOF_LEVEL
	if (!(h > 0)) {
		const lv = parseNumber(t['building:levels'])
		if (lv > 0) {
			h = lv * LEVEL
			levelsOnly = true
		} else h = 0
	}
	let mh = parseLength(t.min_height)
	if (!(mh >= 0)) {
		const ml = parseNumber(t['building:min_level'])
		mh = ml > 0 ? ml * LEVEL : 0
	}
	if (h && mh >= h) mh = Math.max(0, h - 0.5)
	return {
		isPart,
		h,
		mh,
		levelsOnly,
		shape: shapeCode(String(t['roof:shape'] || 'flat').trim().toLowerCase()),
		roofH: roofH > 0 ? roofH : 0,
		dir: parseDirection(t['roof:direction']),
		across: String(t['roof:orientation'] || '').trim().toLowerCase() === 'across',
		wall: parseColour(t['building:colour'] || (isPart ? t.colour : null)),
		roof: parseColour(t['roof:colour'], 0.6),
		wallMat: wallMaterial(t['building:material'] || t['building:facade:material']),
		plain: PLAIN.test(t.building || '') || t.amenity === 'place_of_worship' || PLAIN.test(t.man_made || '') || PLAIN.test(t['building:part'] || ''),
		roofMat: roofMaterial(t['roof:material']),
	}
}
/** Whether a whole building is worth more than its footprint and height: a roof shape, colours or materials. */
export const detailed = (d) => d.shape !== 0 || !!d.wall || !!d.roof || !!d.wallMat || !!d.roofMat

// ------------------------------------------------------------------ geometry
/** Overpass `out geom` element → polygons [[outer, ...holes]] of [lon, lat] (rings not closed). */
export function polygons(el) {
	if (el.type === 'way') {
		const g = (el.geometry || []).filter(Boolean).map((p) => [p.lon, p.lat])
		if (g.length < 4 || g[0][0] !== g[g.length - 1][0] || g[0][1] !== g[g.length - 1][1]) return []
		return [[g.slice(0, -1)]]
	}
	if (el.type !== 'relation') return []
	const outer = rings((el.members || []).filter((m) => m.type === 'way' && m.role !== 'inner'))
	const inner = rings((el.members || []).filter((m) => m.type === 'way' && m.role === 'inner'))
	const polys = outer.map((r) => [r])
	for (const r of inner) {
		const p = polys.find((q) => inRings(r[0][0], r[0][1], [q[0]]))
		if (p) p.push(r)
	}
	return polys
}
// Join member ways end to end into closed rings.
function rings(members) {
	const segs = members.map((m) => (m.geometry || []).filter(Boolean).map((p) => [p.lon, p.lat])).filter((s) => s.length >= 2)
	const eq = (a, b) => a[0] === b[0] && a[1] === b[1]
	const out = []
	while (segs.length) {
		let ring = segs.pop()
		for (let guard = 0; !eq(ring[0], ring[ring.length - 1]) && guard < 1000; guard++) {
			const end = ring[ring.length - 1]
			const k = segs.findIndex((s) => eq(s[0], end) || eq(s[s.length - 1], end))
			if (k < 0) break
			const s = segs.splice(k, 1)[0]
			ring = ring.concat((eq(s[0], end) ? s : s.slice().reverse()).slice(1))
		}
		if (ring.length >= 4 && eq(ring[0], ring[ring.length - 1])) out.push(ring.slice(0, -1))
	}
	return out
}

// Douglas–Peucker on a closed ring, in metres.
export function simplifyRing(r, tol) {
	if (r.length <= 4) return r
	const keep = new Uint8Array(r.length)
	const dist = (p, a, b) => {
		const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy
		if (L < 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1])
		const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L))
		return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t)
	}
	// split at the vertex farthest from the first, so both halves are open chains
	let far = 0, fd = -1
	for (let i = 1; i < r.length; i++) {
		const d = Math.hypot(r[i][0] - r[0][0], r[i][1] - r[0][1])
		if (d > fd) (fd = d), (far = i)
	}
	const stack = [[0, far], [far, r.length]]
	keep[0] = keep[far] = 1
	while (stack.length) {
		const [i, j] = stack.pop()
		const b = r[j % r.length]
		let m = -1, md = tol
		for (let k = i + 1; k < j; k++) {
			const d = dist(r[k], r[i], b)
			if (d > md) (md = d), (m = k)
		}
		if (m > 0) {
			keep[m] = 1
			stack.push([i, m], [m, j])
		}
	}
	return r.filter((_, i) => keep[i])
}

/**
 * The detailed buildings in an Overpass response, in map metres: every building part, and whole buildings with
 * roof shapes, colours or materials that have no parts. Parts take their building's colours and materials where
 * they have none of their own. Each: { rings (outer counter-clockwise, holes clockwise), group, ...readTags() }.
 */
export function features(osm, project, keep = () => true) {
	const parts = [], blds = []
	for (const el of osm.elements || []) {
		const t = el.tags || {}
		const isPart = !!t['building:part'] && t['building:part'] !== 'no'
		if (!isPart && (!t.building || t.building === 'no')) continue
		if (t.location === 'underground' || parseLength(t.min_height) < 0 || parseNumber(t.layer) < 0) continue
		const d = readTags(t)
		for (const poly of polygons(el)) {
			const rs = []
			for (const [k, ll] of poly.entries()) {
				let r = simplifyRing(ll.map(([lon, lat]) => project(lon, lat)), 0.1)
				if (r.length < 3) continue
				const a = signedArea(r)
				if (Math.abs(a) < (k ? 0.5 : 1)) continue
				if ((a > 0) !== (k === 0)) r = r.reverse()
				rs.push(r)
			}
			if (!rs.length || signedArea(rs[0]) <= 0) continue
			if (!keep(rs[0])) continue
			const f = { ...d, rings: rs, area: signedArea(rs[0]), c: centroid(rs[0]), id: `${el.type[0]}${el.id}` }
			;(isPart ? parts : blds).push(f)
		}
	}
	// a building's parts: those whose middle is inside it (and that are not bigger than it)
	const grid = new Map(), G = 50
	const cell = (x, y) => `${Math.floor(x / G)},${Math.floor(y / G)}`
	parts.forEach((p, i) => {
		const k = cell(...p.c)
		if (!grid.has(k)) grid.set(k, [])
		grid.get(k).push(i)
	})
	const out = []
	parts.forEach((p, i) => (p.group = i))
	blds.forEach((b) => {
		let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
		for (const [x, y] of b.rings[0]) (x0 = Math.min(x0, x)), (y0 = Math.min(y0, y)), (x1 = Math.max(x1, x)), (y1 = Math.max(y1, y))
		const mine = []
		for (let gx = Math.floor(x0 / G); gx <= Math.floor(x1 / G); gx++)
			for (let gy = Math.floor(y0 / G); gy <= Math.floor(y1 / G); gy++)
				for (const i of grid.get(`${gx},${gy}`) || []) {
					const p = parts[i]
					if (p.area <= b.area * 1.05 && inRings(p.c[0], p.c[1], b.rings)) mine.push(p)
				}
		if (mine.length) {
			const g = mine[0].group
			for (const p of mine) {
				p.group = g
				p.wall ||= b.wall
				p.wallMat ||= b.wallMat
				p.roof ||= b.roof
				p.roofMat ||= b.roofMat
				p.plain ||= b.plain
			}
		} else if (detailed(b)) out.push(b)
	})
	// groups as the index of the group's first member in the output
	const first = new Map()
	for (const p of parts) {
		if (!first.has(p.group)) first.set(p.group, out.length)
		p.group = first.get(p.group)
		out.push(p)
	}
	for (let i = 0; i < out.length; i++) if (!out[i].isPart) out[i].group = i
	return out
}
