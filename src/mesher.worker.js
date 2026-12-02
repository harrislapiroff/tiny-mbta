// Builds GPU-ready geometry for one map block. Runs in a worker so meshing never stalls a frame.
import earcut from 'earcut'
import { LINE_CLASSES, LINE_STYLE, LINE_MARKING, JUNCTION_ROADS } from './config.js'
import { signedArea, minRect, roofModel, roofPieces, wallTop, roofHeight, onion, onionBase, coverage, inRings, centroid } from './roofs.js'
import { decode } from './detail.js'

const Q = 0.25 // metres per stored unit
const BRIDGE = 1, ONEWAY = 8 // line flags (stage2.py): one-way lines run the way their traffic does

const hexb = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]
const pal = (list) => list.map(hexb)
const BRICK = pal(['#ad5f47', '#9a5442', '#b8705a', '#a2644f', '#8f4f3f', '#b4654b', '#a35a48'])
// Back Bay and South End brownstone
const BROWN = pal(['#8c604b', '#7f5746', '#966a52', '#a07560'])
// painted wooden houses: triple-deckers and their neighbours
const CLAP = pal(['#ece5d3', '#c9d4da', '#e8d6aa', '#c5d1b8', '#f1ebdd', '#dcc3b0', '#b9c6d3', '#e8ddcf', '#d8cfa9', '#cfd8d0'])
// limestone, render and concrete, warm rather than grey
const STONE = pal(['#e2d6c0', '#d6c8ad', '#ebdfcb', '#cdbfa6', '#e6d3bd', '#d9cdb8', '#c7bba7', '#efe7d8'])
const GLASS = pal(['#9db3c4', '#a9bccb', '#8ea5b8', '#b4c2cc', '#90a8b5'])
const WARE = pal(['#d9d5cc', '#cdc7bb', '#d3cfc6', '#c5c3be'])
const ROOF_FLAT = pal(['#d5d1c8', '#cbc8c1', '#c1bfba', '#d8d0c2', '#bab9b5', '#cdc5b6', '#b1b0ad'])
const ROOF_PITCH = pal(['#7b818a', '#6c6661', '#8b8781', '#5e6670', '#93695a', '#77706a', '#8a8e93'])
// (street-light poles are material 7: painted metal, none of the stone walls' shading)
const CONCRETE = hexb('#c9c3b8'), PARAPET = hexb('#d8d3c9'), POLE = hexb('#4a4f56')
const PLATFORM = hexb('#d7d3cb')

// Lines are written as per-segment instances: a(xyz) b(xyz) along-distance packed-class, then the stretch of the
// line (as along-distances) between the junctions behind and ahead, where lane markings may be drawn, and for one
// side of a divided road, half the distance to the other side (positive if that is on the left of A→B)
const LINE_FLOATS = 11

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

function hash(n) {
	n = (n ^ 61) ^ (n >>> 16)
	n = n + (n << 3)
	n = n ^ (n >>> 4)
	n = Math.imul(n, 0x27d4eb2d)
	n = n ^ (n >>> 15)
	return (n >>> 0) / 4294967295
}

// Row houses: a block of three to six storeys, long and no deeper than a house and its yard.
function row(outer, rings, area, h) {
	if (h < 8 || h > 24 || area < 500 || rings.length > 1) return false
	const r = minRect(outer)
	if (!r) return false
	const la = r.a1 - r.a0, lb = r.b1 - r.b0
	return Math.min(la, lb) < 32 && Math.max(la, lb) > 2.2 * Math.min(la, lb) && area / r.area > 0.6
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
	} else if (row(outer, rings, area, h)) {
		// a terrace of row houses mapped as one block (Back Bay, the South End, Beacon Hill): brick or brownstone,
		// each house its own shade (the shader varies it every few metres along the wall)
		wall = hash(seed + 6) < 0.45 ? pick(BROWN, 2) : pick(BRICK, 2)
		wallMat = 5
	} else if (area > 2500 && h < 22) wall = pick(WARE, 2)
	else if (h > 7 && h < 26 && hash(seed + 5) < (synth ? 0.4 : 0.55)) wall = area < 600 && hash(seed + 6) < 0.4 ? pick(BROWN, 2) : pick(BRICK, 2)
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
	// a parapet round the roof, capped with a lighter cornice: the roof's edge reads from any angle
	if (lod > 0 && h > 5 && area > 40) parapet(mb, rings, h, h > 30 ? 1.0 : 0.7, wallMat === 2 ? hexb('#c9ccd0') : mix(wall, CORNICE, 0.5), roof, a)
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
const CORNICE = hexb('#efe8dc')
const mix = (a, b, t) => a.map((x, i) => Math.round(x + (b[i] - x) * t))
// A low wall round the edge of a flat roof at height h: outside face, top and inside face, `lip` metres high.
function parapet(mb, rings, h, lip, col, roof, a) {
	const inner = mix(roof, [0, 0, 0], 0.12)
	const d = 0.35
	for (const ring of rings) {
		const n = ring.length
		if (n < 3) continue
		// the outward normal of each edge, and each corner moved d inwards (mitred, within limits)
		const N = []
		for (let k = 0; k < n; k++) {
			const [x0, y0] = ring[k], [x1, y1] = ring[(k + 1) % n]
			const L = Math.hypot(x1 - x0, y1 - y0) || 1
			N.push([(y1 - y0) / L, -(x1 - x0) / L, L])
		}
		const I = ring.map(([x, y], k) => {
			const a1 = N[(k + n - 1) % n], a2 = N[k]
			const mx = a1[0] + a2[0], my = a1[1] + a2[1], dot = 1 + a1[0] * a2[0] + a1[1] * a2[1]
			const f = dot > 0.25 ? d / dot : d / 0.25
			return [x - mx * f, y - my * f]
		})
		mb.grow(n * 12, n * 18)
		const z1 = h + lip
		for (let k = 0; k < n; k++) {
			const [nx, ny, L] = N[k]
			if (L < 0.05) continue
			const [x0, y0] = ring[k], [x1, y1] = ring[(k + 1) % n], [i0x, i0y] = I[k], [i1x, i1y] = I[(k + 1) % n]
			// outside: carries on up from the wall
			mb.quad(mb.v(x0, y0, h, nx, ny, 0, 0, col, a, 0, h), mb.v(x1, y1, h, nx, ny, 0, 0, col, a, L, h), mb.v(x1, y1, z1, nx, ny, 0, 0, col, a, L, z1), mb.v(x0, y0, z1, nx, ny, 0, 0, col, a, 0, z1))
			// top
			mb.quad(mb.v(x0, y0, z1, 0, 0, 1, 0, col, a, x0, y0), mb.v(x1, y1, z1, 0, 0, 1, 0, col, a, x1, y1), mb.v(i1x, i1y, z1, 0, 0, 1, 0, col, a, i1x, i1y), mb.v(i0x, i0y, z1, 0, 0, 1, 0, col, a, i0x, i0y))
			// inside, facing the roof
			mb.quad(mb.v(i1x, i1y, h, -nx, -ny, 0, 0, inner, a, 0, h), mb.v(i0x, i0y, h, -nx, -ny, 0, 0, inner, a, L, h), mb.v(i0x, i0y, z1, -nx, -ny, 0, 0, inner, a, L, z1), mb.v(i1x, i1y, z1, -nx, -ny, 0, 0, inner, a, 0, z1))
		}
	}
}
// ---- detailed buildings: OpenStreetMap building parts and roof shapes (tools/data/buildings_detail.mjs) ----
// Which plain buildings the detailed ones replace (most of their footprint covered), and a height for each
// detailed one: its own, or else that of the plain building it stands in.
function detailPlan(blk) {
	if (blk.plan) return blk.plan
	const D = blk.detail, G = 25, grid = new Map()
	const cellKey = (i, j) => (i + 64) * 4096 + j + 64
	const boxes = D.map((f) => bbox(f.rings[0]))
	boxes.forEach((b, k) => {
		for (let i = Math.floor(b[0] / G); i <= Math.floor(b[2] / G); i++)
			for (let j = Math.floor(b[1] / G); j <= Math.floor(b[3] / G); j++) {
				const c = cellKey(i, j)
				if (!grid.has(c)) grid.set(c, [])
				grid.get(c).push(k)
			}
	})
	// (only by what stands on the ground: parts that start higher up leave the plain building under them)
	const covered = (x, y) =>
		(grid.get(cellKey(Math.floor(x / G), Math.floor(y / G))) || []).some((k) => {
			if (D[k].mh > 1) return false
			// (an outline from a neighbouring block with no height of its own takes its height from the plain
			// building in its own block: this block's plain building, which it can't see, stays)
			if (D[k].cover && !(D[k].h > 0)) return false
			const b = boxes[k]
			return x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3] && inRings(x, y, D[k].rings)
		})
	const hidden = new Set(), plain = []
	blk.blds.forEach((b, i) => {
		const rings = b.rings.map((a) => {
			const ring = []
			for (let k = 0; k < a.length; k += 2) ring.push([a[k], a[k + 1]])
			return ring
		})
		if (!rings[0] || rings[0].length < 3) return
		const bb = bbox(rings[0])
		let near = false
		for (let i = Math.floor(bb[0] / G); i <= Math.floor(bb[2] / G) && !near; i++)
			for (let j = Math.floor(bb[1] / G); j <= Math.floor(bb[3] / G) && !near; j++) near = grid.has(cellKey(i, j))
		if (!near) return
		plain.push([rings, bb, b.h])
		if (coverage(rings, covered) >= 0.5) hidden.add(i)
	})
	const heights = D.map((f) => {
		if (f.h > 0) return f.h
		const [x, y] = centroid(f.rings[0])
		for (const [rings, b, h] of plain) if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3] && inRings(x, y, rings)) return Math.max(h, f.mh + 3)
		return f.mh + 10
	})
	return (blk.plan = { hidden, heights })
}

const WALL_BY_MAT = [null, BRICK, STONE, GLASS, CLAP, [hexb('#c9c3b8')], [hexb('#a7adb2')], STONE, BROWN]
const ROOF_BY_MAT = [null, '#a5553a', '#5a5f66', '#8d9396', '#6fa58c', '#9db3c4', '#d4a93a', '#5e5e60', '#bdb8ae'].map((c) => c && hexb(c))
// One detailed building or part, from its base (min_height) to the top of its roof. Returns the top.
function detailed(mb, f, h, seed) {
	const rings = f.rings, outer = rings[0]
	const area = signedArea(outer)
	if (area < 0.5) return h
	const pick = (list, k) => list[Math.floor(hash(seed * 7 + k) * list.length) % list.length]
	const mh = Math.min(f.mh, h - 0.3)
	// a pitched roof over a courtyard is beyond this; such buildings get a flat one
	let shape = rings.length > 1 ? 0 : f.shape
	const model = shape && shape !== 5 ? roofModel(outer, shape, f.dir, f.across) : null
	if (!model && shape !== 5) shape = 0
	let H = 0, eave = h
	if (shape) {
		// heights counted in storeys stop at the eaves, and the roof goes on top
		H = f.roofH || roofHeight(shape, model, f.levelsOnly ? h + (h - mh) : h, mh, outer, f.isPart)
		if (!f.levelsOnly) {
			H = Math.min(H, h - mh)
			eave = h - H
		}
	}
	const top = eave + H
	// colours: the map's own, else by material, else as the plain buildings are coloured
	let wall = f.wall, wallMat = f.wallMat === 3 ? 2 : 1
	if (!wall && WALL_BY_MAT[f.wallMat]) wall = pick(WALL_BY_MAT[f.wallMat], 2)
	if (!wall) {
		// curtain walls for big towers only: a church tower among them is stone
		if (top > 45 && area > 600 && hash(seed + 3) < 0.65) (wall = pick(GLASS, 2)), (wallMat = 2)
		else wall = hash(seed + 5) < 0.5 ? pick(BRICK, 2) : pick(STONE, 2)
	}
	// no rows of windows on churches, or on small pieces: turrets, drums, chimneys
	if (f.plain || area < 30 || eave - mh < 2) wallMat = 0
	const roof = f.roof || ROOF_BY_MAT[f.roofMat] || (shape ? pick(ROOF_PITCH, 4) : pick(ROOF_FLAT, 1))
	const roofMat = shape ? 4 : 0
	const a = Math.floor(hash(seed + 9) * 255)

	// walls, their tops following the roof
	for (let ri = 0; ri < rings.length; ri++) {
		const ring = rings[ri]
		const n = ring.length
		let per = 0
		for (let k = 0; k < n; k++) {
			const p0 = ring[k], p1 = ring[(k + 1) % n]
			const dx = p1[0] - p0[0], dy = p1[1] - p0[1], L = Math.hypot(dx, dy)
			if (L < 0.05) continue
			const nx = dy / L, ny = -dx / L
			const tops = model && ri === 0 ? wallTop(model, p0, p1) : [[0, 0], [1, 0]]
			mb.grow(tops.length * 4, tops.length * 6)
			for (let s = 0; s < tops.length - 1; s++) {
				const [t0, f0] = tops[s], [t1, f1] = tops[s + 1]
				const z0 = eave + H * f0, z1 = eave + H * f1
				if (z0 - mh < 0.02 && z1 - mh < 0.02) continue
				const x0 = p0[0] + dx * t0, y0 = p0[1] + dy * t0, x1 = p0[0] + dx * t1, y1 = p0[1] + dy * t1
				const u0 = per + L * t0, u1 = per + L * t1
				mb.quad(
					mb.v(x0, y0, mh, nx, ny, 0, wallMat, wall, a, u0, mh),
					mb.v(x1, y1, mh, nx, ny, 0, wallMat, wall, a, u1, mh),
					mb.v(x1, y1, z1, nx, ny, 0, wallMat, wall, a, u1, z1),
					mb.v(x0, y0, z0, nx, ny, 0, wallMat, wall, a, u0, z0),
				)
			}
			per += L
		}
	}
	// the roof
	if (shape === 5) {
		flatTop(mb, rings, eave, roofMat, roof, a)
		const o = onion(outer, eave, H)
		mb.grow(o.verts.length, o.tris.length * 3)
		const base = mb.n
		for (const [x, y, z, nx, ny, nz] of o.verts) mb.v(x, y, z, nx, ny, nz, 4, roof, a, x, y)
		for (const [p, q, r] of o.tris) mb.tri(base + p, base + q, base + r)
	} else if (model) {
		for (const piece of roofPieces(model, outer)) {
			const [nx, ny, nz] = norm([-H * piece.gx, -H * piece.gy, 1])
			const flat = []
			for (const [x, y] of piece.pts) flat.push(x, y)
			const tris = earcut(flat)
			mb.grow(piece.pts.length, tris.length)
			const base = mb.n
			for (const [x, y, fz] of piece.pts) mb.v(x, y, eave + H * fz, nx, ny, nz, roofMat, roof, a, x, y)
			emitTris(mb, base, flat, tris)
		}
	} else {
		flatTop(mb, rings, h, roofMat, roof, a)
		if (!f.isPart && h > 5 && area > 40) parapet(mb, rings, h, h > 30 ? 1.0 : 0.7, wallMat === 2 ? hexb('#c9ccd0') : mix(wall, CORNICE, 0.5), roof, a)
	}
	return top
}
// Triangles from earcut, wound counter-clockwise seen from above.
function emitTris(mb, base, flat, tris) {
	for (let i = 0; i < tris.length; i += 3) {
		const p = tris[i], q = tris[i + 1], s = tris[i + 2]
		const cr = (flat[q * 2] - flat[p * 2]) * (flat[s * 2 + 1] - flat[p * 2 + 1]) - (flat[q * 2 + 1] - flat[p * 2 + 1]) * (flat[s * 2] - flat[p * 2])
		if (cr >= 0) mb.tri(base + p, base + q, base + s)
		else mb.tri(base + p, base + s, base + q)
	}
}
function flatTop(mb, rings, z, mat, col, a) {
	const flat = [], holes = []
	for (let i = 0; i < rings.length; i++) {
		if (i) holes.push(flat.length / 2)
		for (const [x, y] of rings[i]) flat.push(x, y)
	}
	const tris = earcut(flat, holes.length ? holes : undefined)
	mb.grow(flat.length / 2, tris.length)
	const base = mb.n
	for (let i = 0; i < flat.length; i += 2) mb.v(flat[i], flat[i + 1], z, 0, 0, 1, mat, col, a, flat[i], flat[i + 1])
	emitTris(mb, base, flat, tris)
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

// A bridge: the deck as one continuous ribbon (the road drawn on top is separate rectangles, which leave wedges
// open on the outside of every bend), its sides, parapets and piers.
// `covered(x, y, z)` says whether a point lies on some other bridge's deck: where two spans merge or run side by
// side, no parapet is built between them.
function bridgeParts(mb, pts, half, lod, deckCol, parapet, covered) {
	const n = pts.length
	if (n < 2) return
	// edge points, mitred at each vertex so neighbouring segments share them
	const L = [], R = [], nrm = []
	for (let k = 0; k < n; k++) {
		const a = pts[Math.max(0, k - 1)], b = pts[k], c = pts[Math.min(n - 1, k + 1)]
		let ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1]
		const ul = Math.hypot(ux, uy), vl = Math.hypot(vx, vy)
		if (ul > 1e-6) (ux /= ul), (uy /= ul)
		else (ux = vx / (vl || 1)), (uy = vy / (vl || 1))
		if (vl > 1e-6) (vx /= vl), (vy /= vl)
		else (vx = ux), (vy = uy)
		let tx = ux + vx, ty = uy + vy
		const tl = Math.hypot(tx, ty)
		if (tl < 1e-3) (tx = ux), (ty = uy)
		else (tx /= tl), (ty /= tl)
		// the mitre lengthens the offset on a bend (within reason: a hairpin would send it off to infinity)
		const m = half / Math.max(0.5, tx * ux + ty * uy)
		const nx = -ty, ny = tx // left of travel
		nrm.push([nx, ny])
		L.push([b[0] + nx * m, b[1] + ny * m])
		R.push([b[0] - nx * m, b[1] - ny * m])
	}
	const quad2 = (A, B, C, D, nx, ny, nz, col) => {
		// both windings: these are seen from either side
		mb.grow(4, 12)
		const q = [A, B, C, D].map((p) => mb.v(p[0], p[1], p[2], nx, ny, nz, 3, col, 0, p[0], p[1]))
		mb.quad(q[0], q[1], q[2], q[3])
		mb.quad(q[0], q[3], q[2], q[1])
	}
	const SKIRT = 1.1, T = 0.3
	let dist = 0, nextPier = 14
	for (let k = 0; k < n - 1; k++) {
		const [x0, y0, z0] = pts[k], [x1, y1, z1] = pts[k + 1]
		const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy)
		if (len < 0.01) continue
		if (z0 > 0.4 || z1 > 0.4) {
			// deck, a touch below the road surface drawn over it
			quad2([...L[k], z0 - 0.06], [...R[k], z0 - 0.06], [...R[k + 1], z1 - 0.06], [...L[k + 1], z1 - 0.06], 0, 0, 1, deckCol)
			for (const side of [1, -1]) {
				const E = side > 0 ? L : R
				const [nx0, ny0] = nrm[k], [nx1, ny1] = nrm[k + 1]
				const nx = ((nx0 + nx1) / 2) * side, ny = ((ny0 + ny1) / 2) * side
				const open = parapet > 0 && lod > 0 && !covered(E[k][0], E[k][1], z0) && !covered(E[k + 1][0], E[k + 1][1], z1)
				const top = open ? parapet : 0.05
				quad2([...E[k], Math.max(0, z0 - SKIRT)], [...E[k + 1], Math.max(0, z1 - SKIRT)], [...E[k + 1], z1 + top], [...E[k], z0 + top], nx, ny, 0, CONCRETE)
				if (open) {
					// the parapet's top and inner face
					const i0 = [E[k][0] - nx0 * side * T, E[k][1] - ny0 * side * T], i1 = [E[k + 1][0] - nx1 * side * T, E[k + 1][1] - ny1 * side * T]
					quad2([...E[k], z0 + top], [...E[k + 1], z1 + top], [...i1, z1 + top], [...i0, z0 + top], 0, 0, 1, PARAPET)
					quad2([...i0, z0], [...i1, z1], [...i1, z1 + top], [...i0, z0 + top], -nx, -ny, 0, CONCRETE)
				}
			}
		}
		if (lod > 0)
			while (nextPier < dist + len) {
				const t = (nextPier - dist) / len
				const z = z0 + (z1 - z0) * t
				if (z > 3) {
					const cx = x0 + dx * t, cy = y0 + dy * t
					const w = Math.min(half * 0.8, 3), d = 0.9
					const ux = dx / len, uy = dy / len, nx = uy, ny = -ux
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
		dist += len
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

// Where roads meet. For every road line: the junctions along it as { d: distance along, sb: how far back from the
// junction its markings stop, xw: whether it gets a stop line and a crosswalk there }.
// The map's road lines are split at junctions, so roads that meet share a vertex.
const FAR = 1e6
const CROSSING_PATHS = ['footway', 'path', 'cycleway']
function junctions(blk) {
	if (blk.junc) return blk.junc
	const out = (blk.junc = new Map())
	const isRoad = (ln) => JUNCTION_ROADS.includes(LINE_CLASSES[ln.cls])
	// Usually roads that meet share a vertex. But a side street can end against the middle of a straight stretch
	// of the road it joins, which has no vertex there: give it one, at the side street's end point.
	const CELL = 50, ends = new Map()
	const vkey = (p, k, flags) => `${Math.round(p[k * 3] * 4)},${Math.round(p[k * 3 + 1] * 4)},${flags & BRIDGE},${Math.round(p[k * 3 + 2] / 2)}`
	// road segments by grid cell, as [line, segment, ...]
	const index = () => {
		const grid = new Map()
		blk.lines.forEach((ln, l) => {
			if (!isRoad(ln)) return
			const p = ln.pts, n = p.length / 3
			for (let k = 0; k < n - 1; k++) {
				const x0 = Math.floor(Math.min(p[k * 3], p[k * 3 + 3]) / CELL), x1 = Math.floor(Math.max(p[k * 3], p[k * 3 + 3]) / CELL)
				const y0 = Math.floor(Math.min(p[k * 3 + 1], p[k * 3 + 4]) / CELL), y1 = Math.floor(Math.max(p[k * 3 + 1], p[k * 3 + 4]) / CELL)
				for (let i = x0; i <= x1; i++)
					for (let j = y0; j <= y1; j++) {
						const c = i * 4096 + j
						if (!grid.has(c)) grid.set(c, [])
						grid.get(c).push(l, k)
					}
			}
		})
		return grid
	}
	const grid = index()
	blk.lines.forEach((ln) => {
		if (!isRoad(ln)) return
		for (let k = 0; k < ln.pts.length / 3; k++) {
			const key = vkey(ln.pts, k, ln.flags)
			ends.set(key, (ends.get(key) || 0) + 1)
		}
	})
	const inserts = new Map() // line -> [[segment, t, x, y, z]]
	blk.lines.forEach((ln, l) => {
		if (!isRoad(ln)) return
		const p = ln.pts, n = p.length / 3
		for (const k of n > 1 ? [0, n - 1] : []) {
			if (ends.get(vkey(p, k, ln.flags)) > 1) continue
			const x = p[k * 3], y = p[k * 3 + 1], z = p[k * 3 + 2]
			const cand = grid.get(Math.floor(x / CELL) * 4096 + Math.floor(y / CELL)) || []
			for (let i = 0; i < cand.length; i += 2) {
				const l2 = cand[i], k2 = cand[i + 1], o = blk.lines[l2]
				if (l2 === l || (o.flags & BRIDGE) !== (ln.flags & BRIDGE)) continue
				const q = o.pts, ax = q[k2 * 3], ay = q[k2 * 3 + 1], dx = q[k2 * 3 + 3] - ax, dy = q[k2 * 3 + 4] - ay, L2 = dx * dx + dy * dy
				if (L2 < 1) continue
				const t = ((x - ax) * dx + (y - ay) * dy) / L2
				const zt = q[k2 * 3 + 2] + (q[k2 * 3 + 5] - q[k2 * 3 + 2]) * t
				if (t * Math.sqrt(L2) < 0.5 || (1 - t) * Math.sqrt(L2) < 0.5 || Math.hypot(x - ax - dx * t, y - ay - dy * t) > 0.35 || Math.abs(zt - z) > 1) continue
				if (!inserts.has(l2)) inserts.set(l2, [])
				inserts.get(l2).push([k2, t, x, y, z])
				break
			}
		}
	})
	// ... or two roads can simply cross, with no vertex on either
	const seen = new Set()
	const put = (l, k, t, x, y, z) => {
		if (!inserts.has(l)) inserts.set(l, [])
		inserts.get(l).push([k, t, x, y, z])
	}
	for (const cand of grid.values()) {
		for (let i = 0; i < cand.length; i += 2)
			for (let j = i + 2; j < cand.length; j += 2) {
				const la = cand[i], ka = cand[i + 1], lb = cand[j], kb = cand[j + 1]
				if (la === lb) continue
				const A = blk.lines[la], B = blk.lines[lb]
				if ((A.flags & BRIDGE) !== (B.flags & BRIDGE)) continue
				const id = `${la},${ka},${lb},${kb}`
				if (seen.has(id)) continue
				seen.add(id)
				const p = A.pts, q = B.pts
				const ax = p[ka * 3], ay = p[ka * 3 + 1], adx = p[ka * 3 + 3] - ax, ady = p[ka * 3 + 4] - ay
				const bx = q[kb * 3], by = q[kb * 3 + 1], bdx = q[kb * 3 + 3] - bx, bdy = q[kb * 3 + 4] - by
				const den = adx * bdy - ady * bdx
				if (Math.abs(den) < 1e-6) continue
				const t = ((bx - ax) * bdy - (by - ay) * bdx) / den, u = ((bx - ax) * ady - (by - ay) * adx) / den
				if (t < 0 || t > 1 || u < 0 || u > 1) continue
				const za = p[ka * 3 + 2] + (p[ka * 3 + 5] - p[ka * 3 + 2]) * t, zb = q[kb * 3 + 2] + (q[kb * 3 + 5] - q[kb * 3 + 2]) * u
				if (Math.abs(za - zb) > 1) continue
				// if one road already has a vertex here, use it for both, so the two agree on where they meet
				const la_ = Math.hypot(adx, ady), lb_ = Math.hypot(bdx, bdy)
				const endA = t * la_ < 0.5 ? ka : (1 - t) * la_ < 0.5 ? ka + 1 : -1, endB = u * lb_ < 0.5 ? kb : (1 - u) * lb_ < 0.5 ? kb + 1 : -1
				if (endA >= 0 && endB >= 0) continue
				if (endA >= 0) put(lb, kb, u, p[endA * 3], p[endA * 3 + 1], zb)
				else if (endB >= 0) put(la, ka, t, q[endB * 3], q[endB * 3 + 1], za)
				else {
					const x = Math.round((ax + adx * t) * 4) / 4, y = Math.round((ay + ady * t) * 4) / 4
					put(la, ka, t, x, y, za)
					put(lb, kb, u, x, y, zb)
				}
			}
	}
	// Crosswalks. The map has no crossing tags, but it has the footpaths, and where a footpath crosses a road is
	// a crossing. (A pavement running along the road meets it at a shallow angle, if at all, and doesn't count.)
	const crossPts = [] // [road line, x, y]
	const seenX = new Set()
	blk.lines.forEach((ln, lf) => {
		if (!CROSSING_PATHS.includes(LINE_CLASSES[ln.cls])) return
		const f = ln.pts, nf = f.length / 3
		for (let kf = 0; kf < nf - 1; kf++) {
			const fx = f[kf * 3], fy = f[kf * 3 + 1], fdx = f[kf * 3 + 3] - fx, fdy = f[kf * 3 + 4] - fy, fl = Math.hypot(fdx, fdy)
			if (fl < 0.05) continue
			for (let i = Math.floor(Math.min(fx, fx + fdx) / CELL); i <= Math.floor(Math.max(fx, fx + fdx) / CELL); i++)
				for (let j = Math.floor(Math.min(fy, fy + fdy) / CELL); j <= Math.floor(Math.max(fy, fy + fdy) / CELL); j++) {
					const cand = grid.get(i * 4096 + j) || []
					for (let c = 0; c < cand.length; c += 2) {
						const l = cand[c], k = cand[c + 1], road = blk.lines[l]
						if ((road.flags & BRIDGE) !== (ln.flags & BRIDGE)) continue
						const id = `${lf},${kf},${l},${k}`
						if (seenX.has(id)) continue
						seenX.add(id)
						const p = road.pts, ax = p[k * 3], ay = p[k * 3 + 1], adx = p[k * 3 + 3] - ax, ady = p[k * 3 + 4] - ay, al = Math.hypot(adx, ady)
						const den = adx * fdy - ady * fdx
						if (al < 0.05 || Math.abs(den) / (al * fl) < 0.57) continue
						const t = ((fx - ax) * fdy - (fy - ay) * fdx) / den, u = ((fx - ax) * ady - (fy - ay) * adx) / den
						if (t < 0 || t > 1 || u < 0 || u > 1) continue
						const za = p[k * 3 + 2] + (p[k * 3 + 5] - p[k * 3 + 2]) * t
						if (Math.abs(za - (f[kf * 3 + 2] + (f[kf * 3 + 5] - f[kf * 3 + 2]) * u)) > 1) continue
						// at an existing vertex if there is one within reach, else a new one
						const end = t * al < 0.5 ? k : (1 - t) * al < 0.5 ? k + 1 : -1
						const x = end >= 0 ? p[end * 3] : Math.round((ax + adx * t) * 4) / 4, y = end >= 0 ? p[end * 3 + 1] : Math.round((ay + ady * t) * 4) / 4
						if (end < 0) put(l, k, t, x, y, za)
						crossPts.push([l, x, y])
					}
				}
		}
	})
	const nearX = new Map()
	for (const [, x, y] of crossPts) {
		const c = Math.floor(x / 60) * 4096 + Math.floor(y / 60)
		if (!nearX.has(c)) nearX.set(c, [])
		nearX.get(c).push(x, y)
	}
	const crossingNear = (x, y) => {
		for (let i = -1; i <= 1; i++)
			for (let j = -1; j <= 1; j++) {
				const a = nearX.get((Math.floor(x / 60) + i) * 4096 + Math.floor(y / 60) + j)
				if (a) for (let q = 0; q < a.length; q += 2) if (Math.hypot(a[q] - x, a[q + 1] - y) < 60) return true
			}
		return false
	}
	for (const [l, list] of inserts) {
		const old = blk.lines[l].pts, n = old.length / 3
		list.sort((a, b) => a[0] - b[0] || a[1] - b[1])
		const pts = []
		let i = 0
		for (let k = 0; k < n; k++) {
			pts.push(old[k * 3], old[k * 3 + 1], old[k * 3 + 2])
			for (; i < list.length && list[i][0] === k; i++) pts.push(list[i][2], list[i][3], list[i][4])
		}
		blk.lines[l].pts = Float32Array.from(pts)
	}
	const at = new Map() // vertex -> [line, vertex index, ...]
	const info = []
	blk.lines.forEach(({ cls, flags, pts }, l) => {
		const name = LINE_CLASSES[cls]
		if (!JUNCTION_ROADS.includes(name)) return
		const n = pts.length / 3
		const D = new Float32Array(n)
		for (let k = 0; k < n; k++) {
			if (k) D[k] = D[k - 1] + Math.hypot(pts[k * 3] - pts[k * 3 - 3], pts[k * 3 + 1] - pts[k * 3 - 2])
			// same place, same level: a bridge passing over a street is not a junction
			const key = vkey(pts, k, flags)
			let list = at.get(key)
			if (!list) at.set(key, (list = []))
			list.push(l, k)
		}
		info[l] = { D, n, pts, flags, hw: LINE_STYLE[name][2] / 2, len: D[n - 1], mark: LINE_MARKING[name] || 0, oneway: !!(flags & ONEWAY), divided: false, motorway: name === 'motorway' }
	})
	// Divided roads are mapped as two one-way lines, one for each side. Find each one's other half: another
	// one-way road of some standing running alongside, close by, the other way. med[l][k] is half the distance to it from segment k,
	// positive when it lies to the left of the segment.
	const med = (blk.median = new Map())
	const grid2 = index()
	info.forEach((me, l) => {
		if (!me.mark || !me.oneway || me.n < 2) return
		const m = new Float32Array(me.n - 1)
		let paired = 0, signed = 0
		for (let k = 0; k < me.n - 1; k++) {
			const p = me.pts, dx = p[k * 3 + 3] - p[k * 3], dy = p[k * 3 + 4] - p[k * 3 + 1], len = Math.hypot(dx, dy)
			if (len < 1e-3) continue
			const ux = dx / len, uy = dy / len, mx = p[k * 3] + dx / 2, my = p[k * 3 + 1] + dy / 2
			let best = 0
			for (let ci = -1; ci <= 1; ci++)
				for (let cj = -1; cj <= 1; cj++) {
					const cand = grid2.get((Math.floor(mx / CELL) + ci) * 4096 + Math.floor(my / CELL) + cj) || []
					for (let i = 0; i < cand.length; i += 2) {
						const o = info[cand[i]], k2 = cand[i + 1]
						if (!o.mark || !o.oneway || (o.flags & BRIDGE) !== (me.flags & BRIDGE)) continue
						const q = o.pts, ax = q[k2 * 3], ay = q[k2 * 3 + 1], ex = q[k2 * 3 + 3] - ax, ey = q[k2 * 3 + 4] - ay, el = Math.hypot(ex, ey)
						if (el < 1e-3) continue
						// (both sides are sometimes one line, out and back round the end of the median)
						if ((ux * ex + uy * ey) / el > -0.93) continue
						const t = ((mx - ax) * ex + (my - ay) * ey) / (el * el)
						if (t < 0 || t > 1) continue
						// signed distance to the other line: positive on our left
						const side = (ax + ex * t - mx) * -uy + (ay + ey * t - my) * ux
						if (Math.abs(side) < 3 || Math.abs(side) > me.hw + o.hw + 8) continue
						if (!best || Math.abs(side) < Math.abs(best)) best = side
					}
				}
			m[k] = best / 2
			if (best) (paired += len), (signed += Math.sign(best) * len)
		}
		// one side of a divided road for most of its length; where a stretch found no partner, assume the usual gap
		if (paired < me.len * 0.6 || Math.abs(signed) < paired * 0.8) return
		const sign = Math.sign(signed)
		const typical = Array.from(m).filter((v) => Math.sign(v) === sign).map(Math.abs).sort((a, b) => a - b)
		const fill = typical[typical.length >> 1]
		for (let k = 0; k < m.length; k++) if (Math.sign(m[k]) !== sign) m[k] = sign * fill
		med.set(l, m)
		me.divided = true
	})
	// each mapped crossing: the road's lines stop either side of it, with a stop line, and a zebra across it
	// (the shader centres the zebra 2.7 m past where the lines stop)
	blk.crossings = 0
	for (const [l, x, y] of crossPts) {
		const me = info[l]
		let best = -1
		for (let k = 0; k < me.n; k++) if (Math.abs(me.pts[k * 3] - x) < 0.13 && Math.abs(me.pts[k * 3 + 1] - y) < 0.13) best = k
		if (best < 0 || me.motorway) continue
		if (!out.has(l)) out.set(l, [])
		// footpaths are often mapped in several pieces: one crossing per spot
		if (out.get(l).some((j) => j.real && Math.abs(j.d - me.D[best]) < 5)) continue
		out.get(l).push({ d: me.D[best], sb: 2.7, xw: true, real: true })
		blk.crossings++
	}
	for (const list of at.values()) {
		if (list.length < 4) continue
		// every arm leaving this point: a unit direction and the road it belongs to
		const arms = []
		for (let i = 0; i < list.length; i += 2) {
			const l = list[i], k = list[i + 1], { pts, n } = info[l]
			for (const q of [k - 1, k + 1]) {
				if (q < 0 || q >= n) continue
				const dx = pts[q * 3] - pts[k * 3], dy = pts[q * 3 + 1] - pts[k * 3 + 1], len = Math.hypot(dx, dy)
				if (len > 1e-3) arms.push({ l, k, dx: dx / len, dy: dy / len })
			}
		}
		for (let i = 0; i < list.length; i += 2) {
			const l = list[i], k = list[i + 1], me = info[l]
			const mine = arms.find((a) => a.l === l && a.k === k)
			if (!mine) continue
			// the widest road met at a real angle: slip roads and the same road carrying on don't count
			let cross = null
			for (const a of arms) {
				if (a.l === l && a.k === k) continue
				if (Math.abs(mine.dx * a.dy - mine.dy * a.dx) < 0.57) continue
				// (nor do the short links across the median between the two sides of a divided road)
				if (info[a.l].len < 22 && me.divided) continue
				if (!cross || info[a.l].hw > cross.hw) cross = info[a.l]
			}
			if (!cross) continue
			// a stop line and crosswalk where the road met is a through street; side streets only break the lines
			// ... and only where no crossings are mapped nearby. Where they are, they say where the crosswalks are.
			const xw = cross.hw >= 5 && !me.motorway && !cross.motorway && !crossingNear(me.pts[k * 3], me.pts[k * 3 + 1])
			if (!xw && me.hw < 5) continue
			if (!out.has(l)) out.set(l, [])
			out.get(l).push({ d: me.D[k], sb: cross.hw + (xw ? 4.4 : 1.0), xw, real: false })
		}
	}
	return out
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
	const junc = junctions(blk)
	// bridge segments by grid cell, to tell where one deck's edge lies on another deck
	if (!blk.decks) {
		blk.decks = new Map()
		blk.lines.forEach(({ cls, flags, pts }, l) => {
			if (!(flags & BRIDGE)) return
			const st = LINE_STYLE[LINE_CLASSES[cls]], half = Math.max(st[0], st[2]) / 2
			for (let k = 0; k < pts.length / 3 - 1; k++) {
				const seg = [l, pts[k * 3], pts[k * 3 + 1], pts[k * 3 + 2], pts[k * 3 + 3], pts[k * 3 + 4], pts[k * 3 + 5], half]
				for (let i = Math.floor((Math.min(seg[1], seg[4]) - half) / 40); i <= Math.floor((Math.max(seg[1], seg[4]) + half) / 40); i++)
					for (let j = Math.floor((Math.min(seg[2], seg[5]) - half) / 40); j <= Math.floor((Math.max(seg[2], seg[5]) + half) / 40); j++) {
						const c = i * 4096 + j
						if (!blk.decks.has(c)) blk.decks.set(c, [])
						blk.decks.get(c).push(seg)
					}
			}
		})
	}
	const onOtherDeck = (self, x, y, z) => {
		for (const [l, ax, ay, az, bx, by, bz, half] of blk.decks.get(Math.floor(x / 40) * 4096 + Math.floor(y / 40)) || []) {
			if (l === self) continue
			const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)))
			if (Math.hypot(x - ax - dx * t, y - ay - dy * t) < half - 0.4 && Math.abs(az + (bz - az) * t - z) < 2.5) return true
		}
		return false
	}
	// street lights: where the road and track surfaces are (a pole can't stand on one), and the lamps placed so far
	if (lod > 0 && !blk.surfaces) {
		blk.surfaces = new Map()
		blk.lines.forEach(({ cls, flags, pts }, l) => {
			const st = LINE_STYLE[LINE_CLASSES[cls]]
			if ((st[4] !== 0 && st[4] !== 1) || !st[2] || flags & 4) return
			const half = st[2] / 2 + 0.6
			for (let k = 0; k < pts.length / 3 - 1; k++) {
				const seg = [l, pts[k * 3], pts[k * 3 + 1], pts[k * 3 + 2], pts[k * 3 + 3], pts[k * 3 + 4], pts[k * 3 + 5], half]
				for (let i = Math.floor((Math.min(seg[1], seg[4]) - half) / 40); i <= Math.floor((Math.max(seg[1], seg[4]) + half) / 40); i++)
					for (let j = Math.floor((Math.min(seg[2], seg[5]) - half) / 40); j <= Math.floor((Math.max(seg[2], seg[5]) + half) / 40); j++) {
						const c = i * 4096 + j
						if (!blk.surfaces.has(c)) blk.surfaces.set(c, [])
						blk.surfaces.get(c).push(seg)
					}
			}
		})
	}
	// (own: the lamp's own road, left out: on the inside of its bends its kerb is within reach of the next stretch)
	const onSurface = (x, y, z, own) => {
		for (const [sl, ax, ay, az, bx, by, bz, half] of blk.surfaces.get(Math.floor(x / 40) * 4096 + Math.floor(y / 40)) || []) {
			const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)))
			if (sl !== own && Math.hypot(x - ax - dx * t, y - ay - dy * t) < half && Math.abs(az + (bz - az) * t - z) < 3) return true
		}
		return false
	}
	const LAMP_GAP = 22 // no two lamps closer than this, whichever roads they light
	const lamps = new Map()
	const nearLamp = (x, y) => {
		const ci = Math.floor(x / LAMP_GAP), cj = Math.floor(y / LAMP_GAP)
		for (let i = ci - 1; i <= ci + 1; i++)
			for (let j = cj - 1; j <= cj + 1; j++)
				for (const [lx, ly] of lamps.get(i * 4096 + j) || []) if (Math.hypot(lx - x, ly - y) < LAMP_GAP) return true
		return false
	}
	const addLamp = (x, y) => {
		const c = Math.floor(x / LAMP_GAP) * 4096 + Math.floor(y / LAMP_GAP)
		if (!lamps.has(c)) lamps.set(c, [])
		lamps.get(c).push([x, y])
	}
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
		// Spans side by side on one bridge overlap at the same height. Give each its own sliver of height (tracks
		// above roads), or which one shows would change from pixel to pixel.
		const lift = bridge ? 0.02 + (l % 16) * 0.004 + (st[4] === 1 ? 0.1 : 0) : 0
		const J = lod > 0 ? junc.get(l) : null
		// slip roads, the pieces of a rotary: too short to carry lane lines that mean anything
		let total = 0
		for (let k = 0; k < n - 1; k++) total += Math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1])
		const noLines = total < 40
		const M = lod > 0 ? blk.median.get(l) : null
		let d = 0
		for (let k = 0; k < n - 1; k++) {
			const a = pts[k], b = pts[k + 1]
			const len = Math.hypot(b[0] - a[0], b[1] - a[1])
			// bridges join with butt ends inside a chain (round caps would poke out on slopes)
			let caps = bridge ? 0 : 3
			if (noLines) caps += 16
			// markings run from clear of the junction behind this segment to short of the one ahead
			let from = -FAR, to = FAR, xFrom = false, xTo = false, rFrom = false, rTo = false
			if (J)
				for (const j of J) {
					if (j.d <= d + 0.01 && j.d + j.sb > from) (from = j.d + j.sb), (xFrom = j.xw), (rFrom = j.real)
					if (j.d >= d + len - 0.01 && j.d - j.sb < to) (to = j.d - j.sb), (xTo = j.xw), (rTo = j.real)
				}
			// (two junctions too close together for both crosswalks get neither)
			// (a real, mapped crossing is always drawn)
			const room = to > from - 2
			caps += (xFrom && (room || rFrom) ? 4 : 0) + (xTo && (room || rTo) ? 8 : 0)
			const c = cellOf((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
			let arr = byCell.get(c)
			if (!arr) byCell.set(c, (arr = []))
			arr.push(a[0], a[1], a[2] + lift, b[0], b[1], b[2] + lift, d, cls + flags * 256 + caps * 65536, from, to, M ? M[k] : 0)
			d += len
		}
		if (bridge) {
			// the deck shows wherever the road on top leaves a gap: the colour of the pavement beside the road, if any
			const half = Math.max(st[0], st[2]) / 2
			const parapet = st[4] === 0 ? 0.9 : st[4] === 1 ? 0.5 : st[4] === 3 ? 1.0 : 0
			bridgeParts(mb, pts, half, lod, hexb(st[0] ? st[1] : st[3]), parapet, (x, y, z) => onOtherDeck(l, x, y, z))
		}
		if (lod > 0 && st[4] === 0 && st[2] >= 8 && !(flags & 4)) {
			// street lights: a pole at the kerb, staggered from side to side, with its arm reaching over the road.
			// One side of a divided road has them on the kerb side only: the other half lights the other side.
			const big = st[2] > 13
			const gap = big ? 34 : 40
			const poleH = big ? 9 : 7.5, arm = big ? 2.2 : 1.6
			let next = 8 + hash(l * 13 + cls) * gap
			let dd = 0
			let side = hash(l * 7 + 3) < 0.5 ? 1 : -1
			for (let k = 0; k < n - 1; k++) {
				const a = pts[k], b = pts[k + 1]
				const L = Math.hypot(b[0] - a[0], b[1] - a[1])
				if (L < 1e-3) continue
				while (next < dd + L) {
					const t = (next - dd) / L
					const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L
					// (the median, if any, is on the left when M[k] > 0; side 1 is the right)
					const s = M && M[k] ? (M[k] > 0 ? 1 : -1) : side
					const nx = uy * s, ny = -ux * s
					const off = st[2] / 2 + 0.9
					const px = a[0] + (b[0] - a[0]) * t + nx * off, py = a[1] + (b[1] - a[1]) * t + ny * off
					const z = a[2] + (b[2] - a[2]) * t
					// not in a junction, on another road or track, or crowding another lamp
					const ok = !(J && J.some((j) => Math.abs(j.d - next) < j.sb + 2)) && !onSurface(px, py, z, l) && !nearLamp(px, py)
					if (ok) {
						addLamp(px, py)
						// a box centred on (cx, cy), half-length hl along (dx, dy), half-width hw across it
						const box = (cx, cy, dx, dy, hl, hw, z0, z1) => {
							const ex = -dy, ey = dx
							mb.prism([[cx - dx * hl - ex * hw, cy - dy * hl - ey * hw], [cx + dx * hl - ex * hw, cy + dy * hl - ey * hw], [cx + dx * hl + ex * hw, cy + dy * hl + ey * hw], [cx - dx * hl + ex * hw, cy - dy * hl + ey * hw]], z0, z1, 7, POLE, 0)
						}
						box(px, py, ux, uy, 0.11, 0.11, z, z + poleH)
						// the arm reaches out over the road (-n), with the lamp housing at its end
						box(px - nx * arm / 2, py - ny * arm / 2, -nx, -ny, arm / 2, 0.06, z + poleH - 0.12, z + poleH)
						const hx = px - nx * arm, hy = py - ny * arm
						box(hx - nx * 0.15, hy - ny * 0.15, -nx, -ny, 0.4, 0.2, z + poleH - 0.28, z + poleH + 0.03)
						// light: under the lamp, its height above the ground
						glows.push(hx - nx * 0.15, hy - ny * 0.15, z, poleH - 0.3)
						side = -side
					}
					next += ok ? gap : 5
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
	// up close, the detailed buildings stand in for the plain ones they cover
	const det = lod > 0 && blk.detail ? detailPlan(blk) : null
	blk.blds.forEach((b, i) => {
		const r0 = b.rings[0]
		if (!r0 || r0.length < 6 || (det && det.hidden.has(i))) return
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
	if (det) {
		const dcells = Array.from({ length: NC * NC }, () => [])
		blk.detail.forEach((f, k) => {
			if (!f.cover) dcells[cellOf(...centroid(f.rings[0]))].push(k)
		})
		dcells.forEach((list) => {
			if (!list.length) return
			const start = mb.ni
			const bb = emptyBox()
			for (const k of list) {
				const f = blk.detail[k]
				const top = detailed(mb, f, det.heights[k], (Math.imul(f.seed + 1, 2246822519) ^ 0x5bd1e995) >>> 0)
				for (const [x, y] of f.rings[0]) grow(bb, x, y, 2, top + 2)
				// (an onion dome bulges past its footprint)
				if (f.shape === 5) {
					const o = onionBase(f.rings[0]), R = o.r * 1.2 + 2
					for (const [dx, dy] of [[-R, -R], [R, R]]) grow(bb, o.cx + dx, o.cy + dy, 0, top + 2)
				}
			}
			if (mb.ni > start) mranges.push([start, mb.ni - start, bb])
		})
	}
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

// (exported for the unit tests, which run outside a worker)
export { junctions }

if (typeof self !== 'undefined') self.onmessage = async (e) => {
	const m = e.data
	try {
		if (m.type === 'region') {
			const ds = new Response(new Blob([m.buf]).stream().pipeThrough(new DecompressionStream('gzip')))
			const u8 = new Uint8Array(await ds.arrayBuffer())
			const keys = parseRegion(u8)
			if (m.dbuf) {
				// (optional: a damaged file only loses the detailed buildings)
				try {
					const dz = new Response(new Blob([m.dbuf]).stream().pipeThrough(new DecompressionStream('gzip')))
					for (const [k, list] of decode(new Uint8Array(await dz.arrayBuffer()))) if (blocks.has(k)) blocks.get(k).detail = list
				} catch (err) {
					console.warn('detail', m.id, err)
				}
			}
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
