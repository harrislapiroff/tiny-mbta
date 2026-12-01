// Builds GPU-ready geometry for one map block. Runs in a worker so meshing never stalls a frame.
import earcut from 'earcut'
import { LINE_CLASSES, LINE_STYLE } from './config.js'

const Q = 0.25 // metres per stored unit
const BRIDGE = 1

const hexb = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]
const pal = (list) => list.map(hexb)
const BRICK = pal(['#ad5f47', '#9a5442', '#b8705a', '#a2644f', '#8f4f3f'])
const CLAP = pal(['#ece5d3', '#d5dde1', '#e5d5b9', '#cbd6c4', '#f1ebdd', '#dcd2c6', '#c9d2d9', '#e8ddcf'])
const STONE = pal(['#ddd5c6', '#d1cabc', '#e6e0d4', '#c8c3ba', '#ebe6dc'])
const GLASS = pal(['#9db3c4', '#a9bccb', '#8ea5b8', '#b4c2cc', '#90a8b5'])
const WARE = pal(['#d9d5cc', '#cdc7bb', '#d3cfc6', '#c5c3be'])
const ROOF_FLAT = pal(['#e8e5de', '#dedbd4', '#d4d2cd', '#cbcdcd', '#e2ddd2', '#c7c9cb'])
const ROOF_PITCH = pal(['#7b818a', '#6c6661', '#8b8781', '#5e6670', '#93695a', '#77706a', '#8a8e93'])
const CONCRETE = hexb('#c9c3b8')
const PLATFORM = hexb('#d7d3cb')

// Lines are written as per-segment instances: a(xyz) b(xyz) along-distance packed-class
const LINE_FLOATS = 8

// Mesh vertex: pos f32x3 | normal i8x3 + material u8 | colour u8x4 | uv i16x2  (24 bytes)
class MeshBuilder {
	constructor(cap = 4096) {
		this.buf = new ArrayBuffer(cap * 24)
		this.f = new Float32Array(this.buf)
		this.u8 = new Uint8Array(this.buf)
		this.i8 = new Int8Array(this.buf)
		this.i16 = new Int16Array(this.buf)
		this.n = 0
		this.idx = new Uint32Array(cap * 2)
		this.ni = 0
	}
	grow(nv, ni) {
		if ((this.n + nv) * 24 > this.buf.byteLength) {
			const nb = new ArrayBuffer(Math.max(this.buf.byteLength * 2, (this.n + nv) * 24 * 1.5) | 0)
			new Uint8Array(nb).set(this.u8)
			this.buf = nb
			this.f = new Float32Array(nb)
			this.u8 = new Uint8Array(nb)
			this.i8 = new Int8Array(nb)
			this.i16 = new Int16Array(nb)
		}
		if (this.ni + ni > this.idx.length) {
			const n = new Uint32Array(Math.max(this.idx.length * 2, (this.ni + ni) * 1.5) | 0)
			n.set(this.idx)
			this.idx = n
		}
	}
	v(x, y, z, nx, ny, nz, mat, c, a, u, w) {
		const i = this.n++
		const o = i * 24
		this.f[o / 4] = x
		this.f[o / 4 + 1] = y
		this.f[o / 4 + 2] = z
		this.i8[o + 12] = Math.round(nx * 127)
		this.i8[o + 13] = Math.round(ny * 127)
		this.i8[o + 14] = Math.round(nz * 127)
		this.u8[o + 15] = mat
		this.u8[o + 16] = c[0]
		this.u8[o + 17] = c[1]
		this.u8[o + 18] = c[2]
		this.u8[o + 19] = a
		this.i16[o / 2 + 10] = Math.max(-32768, Math.min(32767, Math.round(u * 10)))
		this.i16[o / 2 + 11] = Math.max(-32768, Math.min(32767, Math.round(w * 10)))
		return i
	}
	tri(a, b, c) {
		this.idx[this.ni++] = a
		this.idx[this.ni++] = b
		this.idx[this.ni++] = c
	}
	quad(a, b, c, d) {
		this.tri(a, b, c)
		this.tri(a, c, d)
	}
	// An axis-free box: footprint corners (CCW), from z0 to z1.
	prism(pts, z0, z1, mat, col, a, roofMat = mat, roofCol = col) {
		this.grow(pts.length * 4 + pts.length, pts.length * 6 + pts.length * 3)
		let per = 0
		for (let k = 0; k < pts.length; k++) {
			const [x0, y0] = pts[k], [x1, y1] = pts[(k + 1) % pts.length]
			const dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy) || 1
			const nx = dy / L, ny = -dx / L
			const b0 = this.v(x0, y0, z0, nx, ny, 0, mat, col, a, per, z0)
			const b1 = this.v(x1, y1, z0, nx, ny, 0, mat, col, a, per + L, z0)
			const t1 = this.v(x1, y1, z1, nx, ny, 0, mat, col, a, per + L, z1)
			const t0 = this.v(x0, y0, z1, nx, ny, 0, mat, col, a, per, z1)
			this.quad(b0, b1, t1, t0)
			per += L
		}
		const base = this.n
		for (const [x, y] of pts) this.v(x, y, z1, 0, 0, 1, roofMat, roofCol, a, x, y)
		for (let k = 1; k < pts.length - 1; k++) this.tri(base, base + k, base + k + 1)
	}
	out() {
		return { vbuf: this.buf.slice(0, this.n * 24), idx: this.idx.slice(0, this.ni) }
	}
}

function signedArea(r) {
	let a = 0
	for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1])
	return a / 2
}

// Minimum-area bounding rectangle via the convex hull's edge directions.
function hull(pts) {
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
function minRect(pts) {
	const h = hull(pts)
	let best
	for (let i = 0; i < h.length; i++) {
		const [x0, y0] = h[i], [x1, y1] = h[(i + 1) % h.length]
		const L = Math.hypot(x1 - x0, y1 - y0)
		if (L < 1e-6) continue
		const ux = (x1 - x0) / L, uy = (y1 - y0) / L
		let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity
		for (const [x, y] of h) {
			const a = x * ux + y * uy, b = -x * uy + y * ux
			a0 = Math.min(a0, a); a1 = Math.max(a1, a); b0 = Math.min(b0, b); b1 = Math.max(b1, b)
		}
		const area = (a1 - a0) * (b1 - b0)
		if (!best || area < best.area) best = { area, ux, uy, a0, a1, b0, b1 }
	}
	return best
}

function hash(n) {
	n = (n ^ 61) ^ (n >>> 16)
	n = n + (n << 3)
	n = n ^ (n >>> 4)
	n = Math.imul(n, 0x27d4eb2d)
	n = n ^ (n >>> 15)
	return (n >>> 0) / 4294967295
}

function building(mb, rings, h, mh, synth, r, lod, seed) {
	const outer = rings[0]
	const area = Math.abs(signedArea(outer))
	const pick = (list, k) => list[Math.floor(hash(seed * 7 + k) * list.length) % list.length]
	// Style
	let wall, wallMat = 1, roof = pick(ROOF_FLAT, 1), roofMat = 0
	if (h > 45) {
		const glass = hash(seed + 3) < 0.65
		wall = glass ? pick(GLASS, 2) : pick(STONE, 2)
		wallMat = glass ? 2 : 1
	} else if (area > 2500 && h < 22) wall = pick(WARE, 2)
	else if (h > 7 && h < 26 && hash(seed + 5) < (synth ? 0.32 : 0.45)) wall = pick(BRICK, 2)
	else if (synth && area < 320) wall = pick(CLAP, 2)
	else wall = pick(STONE, 2)
	const a = Math.floor(r * 255)

	// Far LOD: just the roof, lifted to the building's height, plus walls for tall buildings.
	let pitched = false
	let rect
	if (lod > 0 && rings.length === 1 && area < 380 && area > 25 && h < 17 && h > 4) {
		rect = minRect(outer)
		if (rect && area / rect.area > 0.84) pitched = true
	}
	if (pitched) {
		const { ux, uy, a0, a1, b0, b1 } = rect
		const P = (a, b) => [a * ux - b * uy, a * uy + b * ux]
		const la = a1 - a0, lb = b1 - b0
		// ridge along the long side
		const alongA = la >= lb
		const short = alongA ? lb : la
		const ridge = Math.min(0.42 * short, 3.6)
		const eave = Math.max(mh + 2.4, h - ridge)
		const top = eave + ridge
		const corners = [P(a0, b0), P(a1, b0), P(a1, b1), P(a0, b1)]
		roof = pick(ROOF_PITCH, 4)
		roofMat = 4
		// walls up to the eave
		mb.grow(64, 96)
		let per = 0
		for (let k = 0; k < 4; k++) {
			const [x0, y0] = corners[k], [x1, y1] = corners[(k + 1) % 4]
			const L = Math.hypot(x1 - x0, y1 - y0) || 1
			const nx = (y1 - y0) / L, ny = -(x1 - x0) / L
			const b0v = mb.v(x0, y0, mh, nx, ny, 0, wallMat, wall, a, per, mh)
			const b1v = mb.v(x1, y1, mh, nx, ny, 0, wallMat, wall, a, per + L, mh)
			const t1 = mb.v(x1, y1, eave, nx, ny, 0, wallMat, wall, a, per + L, eave)
			const t0 = mb.v(x0, y0, eave, nx, ny, 0, wallMat, wall, a, per, eave)
			mb.quad(b0v, b1v, t1, t0)
			per += L
		}
		// roof planes and gable triangles
		const m = alongA ? (b0 + b1) / 2 : (a0 + a1) / 2
		const R = alongA ? [P(a0, m), P(a1, m)] : [P(m, b0), P(m, b1)]
		const over = 0.35
		if (alongA) {
			const s = ridge / (lb / 2)
			const nA = normal3(P(a0, b0), eave, P(a1, b0), eave, R[1], top)
			const nB = normal3(P(a1, b1), eave, P(a0, b1), eave, R[0], top)
			plane(mb, [P(a0 - over, b0 - over * 0.6), eave - over * s * 0.6], [P(a1 + over, b0 - over * 0.6), eave - over * s * 0.6], [P(a1 + over, m), top], [P(a0 - over, m), top], nA, roof, a)
			plane(mb, [P(a1 + over, b1 + over * 0.6), eave - over * s * 0.6], [P(a0 - over, b1 + over * 0.6), eave - over * s * 0.6], [P(a0 - over, m), top], [P(a1 + over, m), top], nB, roof, a)
			gable(mb, P(a1, b0), P(a1, b1), R[1], eave, top, wallMat, wall, a)
			gable(mb, P(a0, b1), P(a0, b0), R[0], eave, top, wallMat, wall, a)
		} else {
			const s = ridge / (la / 2)
			const nA = normal3(P(a1, b0), eave, P(a1, b1), eave, R[1], top)
			const nB = normal3(P(a0, b1), eave, P(a0, b0), eave, R[0], top)
			plane(mb, [P(a1 + over * 0.6, b0 - over), eave - over * s * 0.6], [P(a1 + over * 0.6, b1 + over), eave - over * s * 0.6], [P(m, b1 + over), top], [P(m, b0 - over), top], nA, roof, a)
			plane(mb, [P(a0 - over * 0.6, b1 + over), eave - over * s * 0.6], [P(a0 - over * 0.6, b0 - over), eave - over * s * 0.6], [P(m, b0 - over), top], [P(m, b1 + over), top], nB, roof, a)
			gable(mb, P(a0, b0), P(a1, b0), R[0], eave, top, wallMat, wall, a)
			gable(mb, P(a1, b1), P(a0, b1), R[1], eave, top, wallMat, wall, a)
		}
		return
	}

	const walls = lod > 0 || h > 22
	if (walls) {
		let nv = 0
		for (const ring of rings) nv += ring.length
		mb.grow(nv * 4, nv * 6)
		for (const ring of rings) {
			let per = 0
			for (let k = 0; k < ring.length; k++) {
				const [x0, y0] = ring[k], [x1, y1] = ring[(k + 1) % ring.length]
				const dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy)
				if (L < 0.05) continue
				const nx = dy / L, ny = -dx / L
				// walls facing away from the camera are never seen, but they still cast shadows
				const b0 = mb.v(x0, y0, mh, nx, ny, 0, wallMat, wall, a, per, mh)
				const b1 = mb.v(x1, y1, mh, nx, ny, 0, wallMat, wall, a, per + L, mh)
				const t1 = mb.v(x1, y1, h, nx, ny, 0, wallMat, wall, a, per + L, h)
				const t0 = mb.v(x0, y0, h, nx, ny, 0, wallMat, wall, a, per, h)
				mb.quad(b0, b1, t1, t0)
				per += L
			}
		}
	}
	// flat roof
	const flat = []
	const holes = []
	for (let i = 0; i < rings.length; i++) {
		if (i) holes.push(flat.length / 2)
		for (const [x, y] of rings[i]) flat.push(x, y)
	}
	const tris = earcut(flat, holes.length ? holes : undefined)
	const nv = flat.length / 2
	mb.grow(nv, tris.length)
	const base = mb.n
	for (let i = 0; i < nv; i++) mb.v(flat[i * 2], flat[i * 2 + 1], h, 0, 0, 1, roofMat, roof, a, flat[i * 2], flat[i * 2 + 1])
	for (let i = 0; i < tris.length; i += 3) {
		const p = tris[i], q = tris[i + 1], s = tris[i + 2]
		const cr = (flat[q * 2] - flat[p * 2]) * (flat[s * 2 + 1] - flat[p * 2 + 1]) - (flat[q * 2 + 1] - flat[p * 2 + 1]) * (flat[s * 2] - flat[p * 2])
		if (cr >= 0) mb.tri(base + p, base + q, base + s)
		else mb.tri(base + p, base + s, base + q)
	}
	// rooftop plant on big flat roofs
	if (lod > 0 && area > 350 && h > 6) {
		const n = Math.min(5, 1 + Math.floor(area / 900))
		const [minx, miny, maxx, maxy] = bbox(outer)
		let placed = 0
		for (let k = 0; k < 24 && placed < n; k++) {
			const s = 1.6 + hash(seed + 100 + k) * Math.min(5, Math.sqrt(area) / 7)
			const cx = minx + hash(seed + 200 + k) * (maxx - minx), cy = miny + hash(seed + 300 + k) * (maxy - miny)
			const sq = [[cx - s, cy - s * 0.7], [cx + s, cy - s * 0.7], [cx + s, cy + s * 0.7], [cx - s, cy + s * 0.7]]
			if (!sq.every((p) => inside(p, rings))) continue
			const t = 1 + hash(seed + 400 + k) * 2.2
			mb.prism(sq, h, h + t, 6, hexb(hash(seed + 500 + k) < 0.5 ? '#c4c6c8' : '#b5b8bb'), a)
			placed++
		}
	}
}
function bbox(r) {
	let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity
	for (const [x, y] of r) {
		a = Math.min(a, x); b = Math.min(b, y); c = Math.max(c, x); d = Math.max(d, y)
	}
	return [a, b, c, d]
}
function inside([x, y], rings) {
	let c = false
	for (const r of rings)
		for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
			const [xi, yi] = r[i], [xj, yj] = r[j]
			if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c
		}
	return c
}
function norm(v) {
	const l = Math.hypot(...v) || 1
	return v.map((x) => x / l)
}
function normal3([ax, ay], az, [bx, by], bz, [cx, cy], cz) {
	const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az
	return norm([uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx])
}
function plane(mb, A, B, Cp, D, n, col, a) {
	mb.grow(4, 6)
	const [nx, ny, nz] = n[2] < 0 ? n.map((x) => -x) : n
	const q = [A, B, Cp, D].map(([[x, y], z]) => mb.v(x, y, z, nx, ny, nz, 4, col, a, x, y))
	// make the quad front-facing from above
	mb.quad(q[0], q[1], q[2], q[3])
	mb.quad(q[0], q[3], q[2], q[1])
}
function gable(mb, p0, p1, r, eave, top, mat, col, a) {
	mb.grow(3, 3)
	const L = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) || 1
	const nx = (p1[1] - p0[1]) / L, ny = -(p1[0] - p0[0]) / L
	const a0 = mb.v(p0[0], p0[1], eave, nx, ny, 0, mat, col, a, 0, eave)
	const a1 = mb.v(p1[0], p1[1], eave, nx, ny, 0, mat, col, a, L, eave)
	const a2 = mb.v(r[0], r[1], top, nx, ny, 0, mat, col, a, L / 2, top)
	mb.tri(a0, a1, a2)
}

function bridgeParts(mb, pts, half, lod) {
	// deck sides and piers
	let dist = 0, nextPier = 14
	for (let k = 0; k < pts.length - 1; k++) {
		const [x0, y0, z0] = pts[k], [x1, y1, z1] = pts[k + 1]
		const dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy)
		if (L < 0.01) continue
		const nx = dy / L, ny = -dx / L
		if (z0 > 0.4 || z1 > 0.4) {
			for (const side of [1, -1]) {
				const ox = nx * half * side, oy = ny * half * side
				mb.grow(4, 6)
				const t = 1.1
				const a0 = mb.v(x0 + ox, y0 + oy, Math.max(0, z0 - t), nx * side, ny * side, 0, 3, CONCRETE, 0, dist, z0)
				const a1 = mb.v(x1 + ox, y1 + oy, Math.max(0, z1 - t), nx * side, ny * side, 0, 3, CONCRETE, 0, dist + L, z1)
				const a2 = mb.v(x1 + ox, y1 + oy, z1 + 0.05, nx * side, ny * side, 0, 3, CONCRETE, 0, dist + L, z1)
				const a3 = mb.v(x0 + ox, y0 + oy, z0 + 0.05, nx * side, ny * side, 0, 3, CONCRETE, 0, dist, z0)
				if (side > 0) mb.quad(a0, a1, a2, a3)
				else mb.quad(a1, a0, a3, a2)
			}
		}
		if (lod > 0)
			while (nextPier < dist + L) {
				const t = (nextPier - dist) / L
				const z = z0 + (z1 - z0) * t
				if (z > 3) {
					const cx = x0 + dx * t, cy = y0 + dy * t
					const w = Math.min(half * 0.8, 3), d = 0.9
					const ux = dx / L, uy = dy / L
					const sq = [
						[cx - ux * d - nx * w, cy - uy * d - ny * w],
						[cx + ux * d - nx * w, cy + uy * d - ny * w],
						[cx + ux * d + nx * w, cy + uy * d + ny * w],
						[cx - ux * d + nx * w, cy - uy * d + ny * w],
					]
					if (signedArea(sq) < 0) sq.reverse()
					mb.prism(sq, 0, z - 1.1, 3, CONCRETE, 0)
				}
				nextPier += z > 12 ? 42 : 26
			}
		dist += L
	}
}


// ---- region files: varint/zigzag delta streams, see data/stage3.py ----
function reader(u8) {
	let o = 0
	const r = {
		u() {
			let v = 0, s = 1, b
			do {
				b = u8[o++]
				v += (b & 127) * s
				s *= 128
			} while (b & 128)
			return v
		},
		i() {
			const v = r.u()
			return v % 2 ? -(v + 1) / 2 : v / 2
		},
		b: () => u8[o++],
	}
	return r
}
function readRing(r, cur) {
	const n = r.u()
	const a = new Float64Array(n * 2)
	for (let k = 0; k < n; k++) {
		cur[0] += r.i()
		cur[1] += r.i()
		a[k * 2] = cur[0] * Q
		a[k * 2 + 1] = cur[1] * Q
	}
	return a
}
const blocks = new Map()
function parseRegion(u8) {
	const r = reader(u8)
	const nb = r.u()
	const keys = []
	for (let b = 0; b < nb; b++) {
		const i = r.u(), j = r.u()
		const blk = { ground: [], lines: [], blds: [], trees: null }
		const ng = r.u()
		for (let g = 0; g < ng; g++) {
			const cls = r.u(), np = r.u(), cur = [0, 0], polys = []
			for (let p = 0; p < np; p++) {
				const nr = r.u(), rings = []
				for (let k = 0; k < nr; k++) rings.push(readRing(r, cur))
				polys.push(rings)
			}
			blk.ground.push({ cls, polys })
		}
		const nl = r.u()
		let cur = [0, 0]
		for (let l = 0; l < nl; l++) {
			const cls = r.b(), flags = r.b()
			const xy = readRing(r, cur)
			const n = xy.length / 2
			const pts = new Float32Array(n * 3)
			const hasZ = r.b()
			for (let k = 0; k < n; k++) {
				pts[k * 3] = xy[k * 2]
				pts[k * 3 + 1] = xy[k * 2 + 1]
				pts[k * 3 + 2] = hasZ ? r.b() * 0.25 : 0
			}
			blk.lines.push({ cls, flags, pts })
		}
		const nbld = r.u()
		cur = [0, 0]
		for (let k = 0; k < nbld; k++) {
			const h = r.u() / 10, mh = r.u() / 10, synth = r.b(), rr = r.b() / 255, nr = r.u()
			const rings = []
			for (let q = 0; q < nr; q++) rings.push(Float32Array.from(readRing(r, cur)))
			blk.blds.push({ h, mh, synth, r: rr, rings })
		}
		const nt = r.u()
		const T = new Float32Array(nt * 4)
		let tx = 0, ty = 0
		for (let t = 0; t < nt; t++) {
			tx += r.i()
			ty += r.i()
			T[t * 4] = tx * 0.5
			T[t * 4 + 1] = ty * 0.5
			T[t * 4 + 2] = r.b() / 20
			T[t * 4 + 3] = r.b() + hash(t * 31 + i * 7 + j * 131) * 0.99
		}
		blk.trees = T
		blocks.set(`${i}_${j}`, blk)
		keys.push(`${i}_${j}`)
	}
	return keys
}

function meshGround(blk) {
	if (blk.groundMesh) return blk.groundMesh
	const verts = [], idx = []
	let nv = 0
	for (const { cls, polys } of blk.ground) {
		for (const rings of polys) {
			let len = 0
			for (const r of rings) len += r.length
			const flat = new Float64Array(len)
			const holes = []
			let p = 0
			for (let k = 0; k < rings.length; k++) {
				if (k) holes.push(p / 2)
				flat.set(rings[k], p)
				p += rings[k].length
			}
			const tris = earcut(flat, holes.length ? holes : undefined)
			for (let k = 0; k < flat.length; k += 2) verts.push(flat[k], flat[k + 1], cls)
			for (let k = 0; k < tris.length; k++) idx.push(tris[k] + nv)
			nv += flat.length / 2
		}
	}
	return (blk.groundMesh = { verts: new Float32Array(verts), idx: new Uint32Array(idx), ranges: [[0, idx.length]] })
}

const CELL = 250, NC = 4
let cellOf
const cellOfFine = (x, y) => Math.max(0, Math.min(NC - 1, Math.floor(x / CELL))) + NC * Math.max(0, Math.min(NC - 1, Math.floor(y / CELL)))
const emptyBox = () => [Infinity, Infinity, -Infinity, -Infinity, 0]
const grow = (bb, x, y, r = 0, z = 0) => {
	if (x - r < bb[0]) bb[0] = x - r
	if (y - r < bb[1]) bb[1] = y - r
	if (x + r > bb[2]) bb[2] = x + r
	if (y + r > bb[3]) bb[3] = y + r
	if (z > bb[4]) bb[4] = z
}

function mesh(key, lod) {
	cellOf = lod > 0 ? cellOfFine : () => 0
	const blk = blocks.get(key)
	const res = {}
	const g = meshGround(blk)
	res.ground = { verts: g.verts.slice(), idx: g.idx.slice(), ranges: g.ranges }
	const segs = new Map() // class key -> cell -> [floats]
	const mb = new MeshBuilder(lod > 0 ? 16384 : 4096)
	const glows = []
	blk.lines.forEach(({ cls, flags, pts: flat }, l) => {
		const n = flat.length / 3
		const pts = []
		for (let k = 0; k < n; k++) pts.push([flat[k * 3], flat[k * 3 + 1], flat[k * 3 + 2]])
		const name = LINE_CLASSES[cls]
		const st = LINE_STYLE[name]
		const bridge = flags & BRIDGE
		if (lod === 0 && st[4] === 3 && !bridge) return // paths vanish at overview zooms
		const key = cls * 2 + (bridge ? 1 : 0)
		let byCell = segs.get(key)
		if (!byCell) segs.set(key, (byCell = new Map()))
		let d = 0
		for (let k = 0; k < n - 1; k++) {
			const a = pts[k], b = pts[k + 1]
			// bridges join with butt ends inside a chain (round caps would poke out on slopes)
			const caps = bridge ? (k === 0 ? 1 : 0) + (k === n - 2 ? 2 : 0) : 3
			const c = cellOf((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
			let arr = byCell.get(c)
			if (!arr) byCell.set(c, (arr = []))
			arr.push(a[0], a[1], a[2] + (bridge ? 0.02 : 0), b[0], b[1], b[2] + (bridge ? 0.02 : 0), d, cls + flags * 256 + caps * 65536)
			d += Math.hypot(b[0] - a[0], b[1] - a[1])
		}
		if (bridge) bridgeParts(mb, pts, Math.max(st[0], st[2]) / 2, lod)
		if (lod > 0 && st[4] === 0 && st[2] >= 8 && !(flags & 4)) {
			let next = 9 + hash(l * 13 + cls) * 20
			let dd = 0
			let side = 1
			for (let k = 0; k < n - 1; k++) {
				const a = pts[k], b = pts[k + 1]
				const L = Math.hypot(b[0] - a[0], b[1] - a[1])
				if (L < 1e-3) continue
				while (next < dd + L) {
					const t = (next - dd) / L
					const nx = (b[1] - a[1]) / L, ny = -(b[0] - a[0]) / L
					const off = (st[0] ? st[2] / 2 + 0.8 : st[2] / 2) * side
					glows.push(a[0] + (b[0] - a[0]) * t + nx * off, a[1] + (b[1] - a[1]) * t + ny * off, a[2] + (b[2] - a[2]) * t, st[2] > 13 ? 1 : 0)
					side = -side
					next += st[2] > 13 ? 24 : 28
				}
				dd += L
			}
		}
	})
	// lay segments out by (bridge, cell), classes in drawing order inside each range, so one draw paints them all
	const order = (cls) => LINE_STYLE[LINE_CLASSES[cls]][5] * 32 + cls
	const groups = new Map() // bridge*64 + cell -> [[order, floats]]
	for (const [k, byCell] of segs) {
		for (const [c, a] of byCell) {
			const gk = (k & 1) * 64 + c
			if (!groups.has(gk)) groups.set(gk, [])
			groups.get(gk).push([order(k >> 1), a, k >> 1])
		}
	}
	let total = 0
	for (const m of segs.values()) for (const a of m.values()) total += a.length
	const LI = new Float32Array(total)
	const lranges = []
	let p = 0
	for (const gk of [...groups.keys()].sort((a, b) => a - b)) {
		const list = groups.get(gk).sort((a, b) => a[0] - b[0])
		const start = p
		const bb = emptyBox()
		for (const [, a, cls] of list) {
			const st = LINE_STYLE[LINE_CLASSES[cls]]
			const hw = Math.max(st[0], st[2]) / 2 + 1
			LI.set(a, p)
			for (let i = 0; i < a.length; i += LINE_FLOATS) {
				grow(bb, a[i], a[i + 1], hw, a[i + 2])
				grow(bb, a[i + 3], a[i + 4], hw, a[i + 5])
			}
			p += a.length
		}
		lranges.push([gk >> 6, start / LINE_FLOATS, (p - start) / LINE_FLOATS, bb])
	}
	res.lines = { inst: LI, ranges: lranges }
	// mesh: bridge parts first (whole block), then buildings by cell
	const mranges = []
	if (mb.ni) mranges.push([0, mb.ni, [-50, -50, 1050, 1050, 60]])
	const [bi, bj] = key.split('_').map(Number)
	const cells = Array.from({ length: NC * NC }, () => [])
	blk.blds.forEach((b, i) => {
		const r0 = b.rings[0]
		if (!r0 || r0.length < 6) return
		let cx = 0, cy = 0
		for (let k = 0; k < r0.length; k += 2) (cx += r0[k]), (cy += r0[k + 1])
		cells[cellOf((cx * 2) / r0.length, (cy * 2) / r0.length)].push(i)
	})
	cells.forEach((list) => {
		if (!list.length) return
		const start = mb.ni
		const bb = emptyBox()
		for (const i of list) {
			const { h, mh, synth, r, rings: flat } = blk.blds[i]
			const rings = flat.map((a) => {
				const ring = []
				for (let k = 0; k < a.length; k += 2) ring.push([a[k], a[k + 1]])
				return ring
			})
			building(mb, rings, h, mh, synth, r, lod, (Math.imul(i + 1, 2654435761) ^ Math.imul(bi * 64 + bj, 40503)) >>> 0)
			for (const [x, y] of rings[0]) grow(bb, x, y, 0, h + 4)
		}
		if (mb.ni > start) mranges.push([start, mb.ni - start, bb])
	})
	// trees by cell
	const T = blk.trees
	const nt = T.length / 4
	const tcells = Array.from({ length: NC * NC }, () => [])
	for (let t = 0; t < nt; t++) tcells[cellOf(T[t * 4], T[t * 4 + 1])].push(t)
	const TT = new Float32Array(T.length)
	const tranges = []
	let q = 0
	for (const list of tcells) {
		if (!list.length) continue
		const start = q
		const bb = emptyBox()
		for (const t of list) {
			TT.set(T.subarray(t * 4, t * 4 + 4), q * 4)
			grow(bb, T[t * 4], T[t * 4 + 1], T[t * 4 + 2] + 1, 12)
			q++
		}
		tranges.push([start, q - start, bb])
	}
	res.trees = TT
	res.tranges = tranges
	res.mesh = mb.out()
	res.mranges = mranges
	res.glows = new Float32Array(glows)
	return res
}

self.onmessage = async (e) => {
	const m = e.data
	try {
		if (m.type === 'region') {
			const ds = new Response(new Blob([m.buf]).stream().pipeThrough(new DecompressionStream('gzip')))
			const u8 = new Uint8Array(await ds.arrayBuffer())
			const keys = parseRegion(u8)
			self.postMessage({ type: 'region', id: m.id, keys })
		} else if (m.type === 'mesh') {
			const r = mesh(m.key, m.lod)
			const transfer = [r.ground.verts.buffer, r.ground.idx.buffer, r.lines.inst.buffer, r.trees.buffer, r.mesh.vbuf, r.mesh.idx.buffer, r.glows.buffer]
			self.postMessage({ type: 'mesh', key: m.key, lod: m.lod, r }, transfer)
		}
	} catch (err) {
		self.postMessage({ type: 'error', id: m.id, key: m.key, error: String(err.stack || err) })
	}
}
