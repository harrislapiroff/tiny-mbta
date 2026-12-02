// Roofs and walls for the detailed buildings (OpenStreetMap building parts, see tools/data/buildings_detail.mjs).
// Pure geometry, kept free of browser APIs: the mesher worker turns it into vertices and the unit tests run it in Node.
//
// Every roof but the onion is a height field over the footprint: z = eave + H · P(u), where u runs from 0 at the
// eaves to 1 at the ridge or apex and P is the roof's profile (straight, two-pitched or curved). u is the smallest of
// a few linear functions of x and y, one per roof face ("sector"), so within a face and between two of the profile's
// breakpoints the roof is a plane. Cutting the footprint along those lines gives flat pieces that tile the roof
// exactly, and the walls are cut at the same lines, so their tops meet the roof everywhere: gable ends rise to the
// ridge, a skillion's high wall is high.

// Roof shapes, in the order the data file numbers them.
export const SHAPES = ['flat', 'gabled', 'hipped', 'pyramidal', 'dome', 'onion', 'skillion', 'gambrel', 'mansard', 'round', 'half-hipped', 'cone']
export const shapeCode = (s) => {
	s = String(s).split(';')[0].trim()
	const i = SHAPES.indexOf(s)
	if (i >= 0) return i
	// close relatives
	if (/saltbox$|^gabled|^pitched$|^sawtooth$|^crosspitched$/.test(s)) return 1
	// "many": a roof of several pitches, which a hipped roof stands in for
	if (s === 'side_hipped' || s === 'quadruple_saltbox' || s === 'side_half-hipped' || s === 'many') return 2
	if (s === 'spire' || s === 'tented') return 3
	if (s === 'lean_to' || s === 'shed' || s === 'monopitch') return 6
	if (s === 'barrel' || s === 'arched' || s === 'vault' || s === 'round_gabled') return 9
	if (s === 'side_mansard') return 8
	return 0
}

export function signedArea(r) {
	let a = 0
	for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1])
	return a / 2
}

export function hull(pts) {
	const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1])
	const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
	const lo = [], up = []
	for (const q of p) {
		while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop()
		lo.push(q)
	}
	for (let i = p.length - 1; i >= 0; i--) {
		const q = p[i]
		while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop()
		up.push(q)
	}
	return lo.slice(0, -1).concat(up.slice(0, -1))
}

// Minimum-area bounding rectangle via the convex hull's edge directions: a = p·u along it, b = p·v across it.
export function minRect(pts) {
	const h = hull(pts)
	let best
	for (let i = 0; i < h.length; i++) {
		const [x0, y0] = h[i], [x1, y1] = h[(i + 1) % h.length]
		const L = Math.hypot(x1 - x0, y1 - y0)
		if (L < 1e-6) continue
		const r = extents(h, (x1 - x0) / L, (y1 - y0) / L)
		if (!best || r.area < best.area) best = r
	}
	return best
}
function extents(pts, ux, uy) {
	let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity
	for (const [x, y] of pts) {
		const a = x * ux + y * uy, b = -x * uy + y * ux
		a0 = Math.min(a0, a); a1 = Math.max(a1, a); b0 = Math.min(b0, b); b1 = Math.max(b1, b)
	}
	return { area: (a1 - a0) * (b1 - b0), ux, uy, a0, a1, b0, b1 }
}

// The centroid of a polygon's area (of its vertices, if it has none).
export function centroid(r) {
	let a = 0, cx = 0, cy = 0
	for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
		const f = r[j][0] * r[i][1] - r[i][0] * r[j][1]
		a += f
		cx += (r[j][0] + r[i][0]) * f
		cy += (r[j][1] + r[i][1]) * f
	}
	if (Math.abs(a) < 1e-9) {
		let x = 0, y = 0
		for (const p of r) (x += p[0]), (y += p[1])
		return [x / r.length, y / r.length]
	}
	return [cx / (3 * a), cy / (3 * a)]
}

// Profiles: [u, P(u)] breakpoints.
const curve = (n) => Array.from({ length: n + 1 }, (_, k) => [1 - Math.cos((k / n) * Math.PI / 2), Math.sin((k / n) * Math.PI / 2)])
const LINEAR = [[0, 0], [1, 1]]
const CURVE = curve(7)
const GAMBREL = [[0, 0], [0.3, 0.65], [1, 1]]
const MANSARD = [[0, 0], [0.2, 0.75], [1, 1]]

/** P(u) for a profile, u clamped to 0..1. */
export function profileAt(prof, u) {
	if (u <= prof[0][0]) return prof[0][1]
	for (let k = 1; k < prof.length; k++)
		if (u <= prof[k][0]) {
			const [u0, p0] = prof[k - 1], [u1, p1] = prof[k]
			return p0 + ((u - u0) * (p1 - p0)) / (u1 - u0)
		}
	return prof[prof.length - 1][1]
}

/**
 * The roof over a footprint (outer ring, counter-clockwise, metres) as { sectors: [[gx, gy, c]], prof, span }, or
 * null for a flat roof or an onion dome (see onion()). Each sector's u is gx·x + gy·y + c. span is the distance from
 * the eaves to the ridge or apex, for default roof heights.
 * dir: roof:direction in degrees clockwise from north (the way the roof faces, downhill), or null.
 * across: roof:orientation=across, the ridge across the building's long side instead of along it.
 */
export function roofModel(outer, shape, dir = null, across = false) {
	const name = typeof shape === 'number' ? SHAPES[shape] : shape
	if (!name || name === 'flat' || name === 'onion' || outer.length < 3) return null
	if (name === 'pyramidal' || name === 'cone' || name === 'dome') {
		// u is 1 less the hull's gauge about its centroid: linear over each fan triangle, 0 all round the hull
		const h = simplifyHull(hull(outer))
		if (h.length < 3) return null
		const [cx, cy] = centroid(h)
		const sectors = []
		let span = Infinity
		for (let i = 0; i < h.length; i++) {
			const [x0, y0] = h[i], [x1, y1] = h[(i + 1) % h.length]
			const L = Math.hypot(x1 - x0, y1 - y0)
			const nx = (y1 - y0) / L, ny = -(x1 - x0) / L
			const d = (x0 - cx) * nx + (y0 - cy) * ny
			if (d < 1e-3) return null
			span = Math.min(span, d)
			sectors.push([-nx / d, -ny / d, 1 + (cx * nx + cy * ny) / d])
		}
		return { sectors, prof: name === 'dome' ? CURVE : LINEAR, span, apex: [cx, cy] }
	}
	// the rest are laid out on a rectangle round the footprint, with the ridge along u
	let R
	if (dir != null && name !== 'hipped' && name !== 'mansard') {
		// facing dir: the ridge runs square to it (for a skillion, u points down the slope instead)
		const t = (dir * Math.PI) / 180, dx = Math.sin(t), dy = Math.cos(t)
		R = name === 'skillion' ? extents(hull(outer), dx, dy) : extents(hull(outer), dy, -dx)
	} else {
		R = minRect(outer)
		if (!R) return null
		const long = R.a1 - R.a0 >= R.b1 - R.b0
		if (long === across) R = extents(hull(outer), -R.uy, R.ux)
	}
	const { ux, uy, a0, a1, b0, b1 } = R
	if (name === 'skillion') {
		// u = 0 along the low side: with a direction, the downhill end of a; otherwise the b0 side
		const s = dir != null ? a1 - a0 : b1 - b0
		if (s < 1e-3) return null
		const sec = dir != null ? [-ux / s, -uy / s, a1 / s] : [-uy / s, ux / s, -b0 / s]
		return { sectors: [sec], prof: LINEAR, span: s }
	}
	const hb = (b1 - b0) / 2
	if (hb < 1e-3) return null
	const sides = [[-uy / hb, ux / hb, -b0 / hb], [uy / hb, -ux / hb, b1 / hb]]
	if (name === 'gabled') return { sectors: sides, prof: LINEAR, span: hb }
	if (name === 'gambrel') return { sectors: sides, prof: GAMBREL, span: hb }
	if (name === 'round') return { sectors: sides, prof: CURVE, span: hb }
	// hipped ends, as steep as the sides; a half-hip starts halfway up the gable
	const o = name === 'half-hipped' ? 0.5 : 0
	const ends = [[ux / hb, uy / hb, o - a0 / hb], [-ux / hb, -uy / hb, o + a1 / hb]]
	return { sectors: sides.concat(ends), prof: name === 'mansard' ? MANSARD : LINEAR, span: hb }
}
// Drop hull vertices that make edges too short to matter (a circle mapped with 60 points).
function simplifyHull(h) {
	if (h.length <= 24) return h
	const out = []
	let per = 0
	for (let i = 0; i < h.length; i++) per += Math.hypot(h[(i + 1) % h.length][0] - h[i][0], h[(i + 1) % h.length][1] - h[i][1])
	const min = per / 24
	for (const p of h) if (!out.length || Math.hypot(p[0] - out[out.length - 1][0], p[1] - out[out.length - 1][1]) >= min * 0.7) out.push(p)
	return out
}

const lin = (s, x, y) => s[0] * x + s[1] * y + s[2]
/** u at a point: the smallest of the sectors'. */
export function roofU(model, x, y) {
	let u = Infinity
	for (const s of model.sectors) u = Math.min(u, lin(s, x, y))
	return u
}
/** The roof's height at a point, as a fraction of the roof height. */
export const roofF = (model, x, y) => profileAt(model.prof, Math.max(0, Math.min(1, roofU(model, x, y))))

// Sutherland–Hodgman: the part of a ring where gx·x + gy·y + c <= 0.
export function clipHalf(ring, gx, gy, c) {
	const out = []
	const n = ring.length
	for (let i = 0; i < n; i++) {
		const p = ring[i], q = ring[(i + 1) % n]
		const dp = gx * p[0] + gy * p[1] + c, dq = gx * q[0] + gy * q[1] + c
		if (dp <= 0) out.push(p)
		if ((dp < 0 && dq > 0) || (dp > 0 && dq < 0)) {
			const t = dp / (dp - dq)
			out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t])
		}
	}
	return out
}

/**
 * The roof cut into planar pieces over the footprint: [{ pts: [[x, y, f]], gx, gy }], f the height at each corner
 * and (gx, gy) its gradient, both as fractions of the roof height.
 */
export function roofPieces(model, ring) {
	const out = []
	const { sectors, prof } = model
	for (let k = 0; k < sectors.length; k++) {
		const s = sectors[k]
		let poly = ring
		for (let j = 0; j < sectors.length && poly.length >= 3; j++) {
			if (j === k) continue
			const t = sectors[j]
			// ties go to the lower-numbered sector, so no sliver is drawn twice
			poly = clipHalf(poly, s[0] - t[0], s[1] - t[1], s[2] - t[2] + (j < k ? 1e-9 : -1e-9))
		}
		if (poly.length < 3) continue
		for (let b = 1; b < prof.length; b++) {
			const [u0, p0] = prof[b - 1], [u1, p1] = prof[b]
			let piece = poly
			// the first and last bands reach on beyond 0 and 1, so nothing at the edges is lost to rounding
			if (b > 1) piece = clipHalf(piece, -s[0], -s[1], u0 - s[2])
			if (b < prof.length - 1) piece = clipHalf(piece, s[0], s[1], s[2] - u1)
			if (piece.length < 3 || Math.abs(signedArea(piece)) < 1e-4) continue
			const slope = (p1 - p0) / (u1 - u0)
			out.push({
				pts: piece.map(([x, y]) => [x, y, Math.max(0, Math.min(1, p0 + (lin(s, x, y) - u0) * slope))]),
				gx: s[0] * slope,
				gy: s[1] * slope,
			})
		}
	}
	return out
}

/**
 * The top of the wall from a to b, following the roof: [[t, f]] from t = 0 to 1, straight between breakpoints.
 */
export function wallTop(model, a, b) {
	const { sectors, prof } = model
	const dx = b[0] - a[0], dy = b[1] - a[1]
	const ts = [0, 1]
	const at = (s, t) => lin(s, a[0] + dx * t, a[1] + dy * t)
	const active = (s, t) => at(s, t) <= roofU(model, a[0] + dx * t, a[1] + dy * t) + 1e-7
	for (let k = 0; k < sectors.length; k++) {
		const s = sectors[k], ds = s[0] * dx + s[1] * dy, s0 = lin(s, a[0], a[1])
		// where another face takes over
		for (let j = k + 1; j < sectors.length; j++) {
			const q = sectors[j], dq = q[0] * dx + q[1] * dy, q0 = lin(q, a[0], a[1])
			if (Math.abs(ds - dq) < 1e-12) continue
			const t = (q0 - s0) / (ds - dq)
			if (t > 1e-6 && t < 1 - 1e-6 && active(s, t)) ts.push(t)
		}
		// where the profile bends
		if (Math.abs(ds) > 1e-12)
			for (let m = 1; m < prof.length - 1; m++) {
				const t = (prof[m][0] - s0) / ds
				if (t > 1e-6 && t < 1 - 1e-6 && active(s, t)) ts.push(t)
			}
	}
	ts.sort((x, y) => x - y)
	const out = []
	for (const t of ts) if (!out.length || t - out[out.length - 1][0] > 1e-5) out.push([t, roofF(model, a[0] + dx * t, a[1] + dy * t)])
	if (out[out.length - 1][0] < 1) out[out.length - 1][0] = 1
	return out
}

/** The default roof height, in metres, where the map gives none: by shape and the roof's span, within the part. */
export function roofHeight(shape, model, h, mh, footprint, isPart) {
	const name = typeof shape === 'number' ? SHAPES[shape] : shape
	const room = Math.max(0, h - mh)
	if (name === 'flat') return 0
	if (name === 'onion') {
		const r = onionBase(footprint).r
		return Math.min(room, 2.2 * r)
	}
	if (!model) return 0
	const s = model.span
	switch (name) {
		case 'dome': return Math.min(room, s)
		// a pyramid on top of something else is usually a spire; on the ground, a pavilion roof
		case 'pyramidal': case 'cone': return mh > 0 && isPart ? room : Math.min(room * 0.6, s)
		case 'skillion': return Math.min(room * 0.4, s * 0.25, 3)
		case 'round': return Math.min(room * 0.6, s)
		case 'gambrel': case 'mansard': return Math.min(room * 0.5, s * 0.9, 5)
		default: return Math.min(room * 0.5, s * 0.75)
	}
}

// An onion dome: a surface of revolution about the footprint's centroid, bulging past its base.
const ONION = [[1, 0], [1.1, 0.06], [1.2, 0.17], [1.2, 0.3], [1.08, 0.43], [0.82, 0.56], [0.52, 0.68], [0.26, 0.8], [0.1, 0.9], [0.03, 0.97], [0, 1]]
export function onionBase(outer) {
	const h = hull(outer)
	const [cx, cy] = centroid(h.length >= 3 ? h : outer)
	let r = 0
	for (const [x, y] of outer) r += Math.hypot(x - cx, y - cy)
	return { cx, cy, r: (r / outer.length) * 0.92 }
}
/**
 * The onion as vertices [x, y, z, nx, ny, nz] and triangles (counter-clockwise seen from outside), from z0 up H.
 */
export function onion(outer, z0, H, n = 20) {
	const { cx, cy, r } = onionBase(outer)
	const verts = [], tris = []
	for (let i = 0; i < ONION.length; i++) {
		const [rr, zz] = ONION[i]
		// the profile's normal (outward and up), from its neighbours
		const [ra, za] = ONION[Math.max(0, i - 1)], [rb, zb] = ONION[Math.min(ONION.length - 1, i + 1)]
		const tr = (rb - ra) * r, tz = (zb - za) * H
		const L = Math.hypot(tr, tz) || 1
		const nr = tz / L, nz = -tr / L
		for (let j = 0; j < n; j++) {
			const t = (j / n) * Math.PI * 2, c = Math.cos(t), s = Math.sin(t)
			verts.push([cx + c * rr * r, cy + s * rr * r, z0 + zz * H, c * nr, s * nr, nz])
		}
	}
	for (let i = 0; i < ONION.length - 1; i++)
		for (let j = 0; j < n; j++) {
			const a = i * n + j, b = i * n + ((j + 1) % n), c = (i + 1) * n + ((j + 1) % n), d = (i + 1) * n + j
			tris.push([a, b, c], [a, c, d])
		}
	return { verts, tris }
}

function inRings(x, y, rings) {
	let c = false
	for (const r of rings)
		for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
			const xi = r[i][0], yi = r[i][1], xj = r[j][0], yj = r[j][1]
			if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c
		}
	return c
}
export { inRings }

/**
 * How much of a footprint (rings) lies under any of the given shapes: the share of a grid of points over it that
 * `isCovered(x, y)` accepts. Used to drop the plain map buildings that the detailed ones replace.
 */
export function coverage(rings, isCovered, n = 7) {
	let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
	for (const [x, y] of rings[0]) (x0 = Math.min(x0, x)), (y0 = Math.min(y0, y)), (x1 = Math.max(x1, x)), (y1 = Math.max(y1, y))
	let all = 0, hit = 0
	for (let i = 0; i < n; i++)
		for (let j = 0; j < n; j++) {
			const x = x0 + ((i + 0.5) / n) * (x1 - x0), y = y0 + ((j + 0.5) / n) * (y1 - y0)
			if (!inRings(x, y, rings)) continue
			all++
			if (isCovered(x, y)) hit++
		}
	if (!all) {
		const [cx, cy] = centroid(rings[0])
		return isCovered(cx, cy) ? 1 : 0
	}
	return hit / all
}
