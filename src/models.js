// Procedural low-poly MBTA rolling stock. Each model is built in car-local metres:
// x along the car (front +x), y across (left +y), z up. Vertex: pos3 normal3 colour3 emissive1 (40 bytes as floats).

const hexf = (h) => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255]

class B {
	constructor() {
		this.v = []
		this.i = []
	}
	quad(a, b, c, d, n, col, emit = 0) {
		const base = this.v.length / 10
		for (const p of [a, b, c, d]) this.v.push(p[0], p[1], p[2], n[0], n[1], n[2], col[0], col[1], col[2], emit)
		// orient so the face points along n
		const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
		const cr = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]
		if (cr[0] * n[0] + cr[1] * n[1] + cr[2] * n[2] >= 0) this.i.push(base, base + 1, base + 2, base, base + 2, base + 3)
		else this.i.push(base, base + 2, base + 1, base, base + 3, base + 2)
	}
	box(x0, x1, y0, y1, z0, z1, col, opts = {}) {
		const { top = col, bottom = false, emit = 0, ends = true } = opts
		this.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], col, emit)
		this.quad([x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [0, 1, 0], col, emit)
		if (ends) {
			this.quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], [1, 0, 0], col, emit)
			this.quad([x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [-1, 0, 0], col, emit)
		}
		this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], top, emit)
		if (bottom) this.quad([x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0], [0, 0, -1], col)
	}
	// A panel on the long sides (both), slightly proud of the body.
	sidePanel(x0, x1, z0, z1, w, col, emit = 0, bothSides = true) {
		const e = 0.012
		this.quad([x0, -w - e, z0], [x1, -w - e, z0], [x1, -w - e, z1], [x0, -w - e, z1], [0, -1, 0], col, emit)
		if (bothSides) this.quad([x1, w + e, z0], [x0, w + e, z0], [x0, w + e, z1], [x1, w + e, z1], [0, 1, 0], col, emit)
	}
	endPanel(x, y0, y1, z0, z1, col, emit = 0) {
		const s = Math.sign(x) || 1, e = 0.012 * s
		this.quad([x + e, y0, z0], [x + e, y1, z0], [x + e, y1, z1], [x + e, y0, z1], [s, 0, 0], col, emit)
	}
	// Roof with a rounded crown: three strips.
	roof(x0, x1, w, z, crown, col) {
		const inset = w * 0.55
		this.quad([x0, -w, z], [x1, -w, z], [x1, -inset, z + crown], [x0, -inset, z + crown], norm([0, -crown, w - inset]), col)
		this.quad([x0, inset, z + crown], [x1, inset, z + crown], [x1, w, z], [x0, w, z], norm([0, crown, w - inset]), col)
		this.quad([x0, -inset, z + crown], [x1, -inset, z + crown], [x1, inset, z + crown], [x0, inset, z + crown], [0, 0, 1], col)
		// end caps of the crown
		for (const [x, s] of [
			[x1, 1],
			[x0, -1],
		]) {
			const base = this.v.length / 10
			for (const p of [
				[x, -w, z],
				[x, w, z],
				[x, inset, z + crown],
				[x, -inset, z + crown],
			])
				this.v.push(p[0], p[1], p[2], s, 0, 0, col[0], col[1], col[2], 0)
			if (s > 0) this.i.push(base, base + 1, base + 2, base, base + 2, base + 3)
			else this.i.push(base, base + 2, base + 1, base, base + 3, base + 2)
		}
	}
	out() {
		return { v: new Float32Array(this.v), i: new Uint16Array(this.i) }
	}
}
const norm = (v) => {
	const l = Math.hypot(...v)
	return v.map((x) => x / l)
}

const STEEL = hexf('#d7dadc'), STEEL2 = hexf('#c3c7ca'), ROOF = hexf('#9ea3a8'), UNDER = hexf('#3b3e43'), TRUCK = hexf('#2c2f33')
const GLASS = hexf('#26303a'), DOOR = hexf('#b5babe'), BLACK = hexf('#1c1f23'), HEAD = [1, 0.96, 0.82], TAIL = [1, 0.15, 0.1]

// Rapid transit car. kind: 'Red' | 'Orange' | 'Blue'
export function transitCar(kind, color) {
	const c = hexf(color)
	const L = kind === 'Blue' ? 14.8 : kind === 'Orange' ? 21.3 : kind === 'Green' ? 22.6 : 21.0
	const W = kind === 'Blue' ? 2.84 : kind === 'Green' ? 2.65 : 3.05
	const H = kind === 'Green' ? 3.45 : 3.62
	const b = new B()
	const x0 = -L / 2, x1 = L / 2, w = W / 2
	const zb = 1.0 // floor
	// underframe and trucks
	b.box(x0 + 0.6, x1 - 0.6, -w * 0.82, w * 0.82, 0.35, zb, UNDER)
	for (const tx of [x0 + L * 0.18, x1 - L * 0.18]) b.box(tx - 1.3, tx + 1.3, -w * 0.78, w * 0.78, 0.0, 0.75, TRUCK)
	// body bands
	const body = kind === 'Blue' || kind === 'Green' ? hexf('#e7e9ea') : STEEL
	b.box(x0, x1, -w, w, zb, H - 0.35, body, { top: ROOF })
	b.roof(x0, x1, w, H - 0.35, 0.35, ROOF)
	// stripe below the windows and the window band
	const zw0 = zb + 1.05, zw1 = zb + 2.05
	b.sidePanel(x0 + 0.02, x1 - 0.02, zw0 - 0.32, zw0 - 0.08, w, c)
	if (kind !== 'Orange') b.sidePanel(x0 + 0.02, x1 - 0.02, zw1 + 0.12, zw1 + 0.3, w, c)
	// windows between doors
	const nd = kind === 'Blue' ? 2 : kind === 'Green' ? 4 : 3
	const doorW = 1.35
	const doors = []
	for (let k = 0; k < nd; k++) doors.push(x0 + (L * (k + 0.5)) / nd)
	let x = x0 + 1.2
	const segs = []
	for (const d of doors) {
		segs.push([x, d - doorW / 2 - 0.25])
		x = d + doorW / 2 + 0.25
	}
	segs.push([x, x1 - 1.2])
	for (const [a, e] of segs) {
		if (e - a < 0.6) continue
		const n = Math.max(1, Math.round((e - a) / 1.6))
		for (let k = 0; k < n; k++) {
			const s0 = a + ((e - a) * k) / n + 0.09, s1 = a + ((e - a) * (k + 1)) / n - 0.09
			b.sidePanel(s0, s1, zw0, zw1, w, GLASS, 0.8)
		}
	}
	for (const d of doors) {
		b.sidePanel(d - doorW / 2, d + doorW / 2, zb + 0.05, zw1 + 0.15, w, DOOR)
		b.sidePanel(d - doorW / 2 + 0.12, d - 0.04, zw0 - 0.05, zw1, w, GLASS, 0.8)
		b.sidePanel(d + 0.04, d + doorW / 2 - 0.12, zw0 - 0.05, zw1, w, GLASS, 0.8)
	}
	// cab ends: windscreen, coloured panel, lights
	for (const s of [1, -1]) {
		const xe = s * L / 2
		b.endPanel(xe, -w * 0.82, w * 0.82, zw0 - 0.1, zw1 + 0.1, GLASS, 0.3)
		b.endPanel(xe, -w * 0.9, w * 0.9, zb + 0.15, zw0 - 0.25, c)
		b.endPanel(xe, -w * 0.25, w * 0.25, zw1 + 0.2, zw1 + 0.48, BLACK, 0.6)
	}
	// roof equipment, and a stripe in the line's colour so trains read from above
	const zr = H - 0.35 + 0.35 + 0.012
	b.quad([x0 + 0.3, -w * 0.3, zr], [x1 - 0.3, -w * 0.3, zr], [x1 - 0.3, w * 0.3, zr], [x0 + 0.3, w * 0.3, zr], [0, 0, 1], c)
	if (kind === 'Green') {
		// articulation bellows and a pantograph
		b.sidePanel(-0.35, 0.35, zb, H - 0.3, w, hexf('#3d4146'))
		b.box(-1.6, 1.6, -w * 0.4, w * 0.4, H, H + 0.25, STEEL2)
		b.box(-0.9, 0.9, -0.05, 0.05, H + 0.25, H + 1.1, hexf('#2c2f33'))
		b.box(-0.15, 0.15, -w * 0.6, w * 0.6, H + 1.05, H + 1.15, hexf('#2c2f33'))
	}
	b.box(-L * 0.2, L * 0.2, -w * 0.42, w * 0.42, H, H + 0.3, STEEL2)
	b.quad([-L * 0.2 + 0.2, -w * 0.3, H + 0.31], [L * 0.2 - 0.2, -w * 0.3, H + 0.31], [L * 0.2 - 0.2, w * 0.3, H + 0.31], [-L * 0.2 + 0.2, w * 0.3, H + 0.31], [0, 0, 1], c)
	return { ...b.out(), length: L, width: W, height: H + 0.3, lights: { x: L / 2 + 0.02, y: w * 0.62, z: zb + 0.55 } }
}

// MBTA bi-level coach (Kawasaki/Hyundai-Rotem style).
export function coach(color) {
	const c = hexf(color)
	const L = 25.9, W = 3.2, H = 4.75
	const b = new B()
	const x0 = -L / 2, x1 = L / 2, w = W / 2
	b.box(x0 + 1, x1 - 1, -w * 0.8, w * 0.8, 0.45, 1.25, UNDER)
	for (const tx of [x0 + 3.2, x1 - 3.2]) b.box(tx - 1.4, tx + 1.4, -w * 0.78, w * 0.78, 0, 0.9, TRUCK)
	// gallery body dips between the trucks
	b.box(x0, x1, -w, w, 0.75, H - 0.35, STEEL, { top: ROOF })
	b.roof(x0, x1, w, H - 0.35, 0.3, ROOF)
	b.quad([x0 + 0.4, -w * 0.28, H - 0.04], [x1 - 0.4, -w * 0.28, H - 0.04], [x1 - 0.4, w * 0.28, H - 0.04], [x0 + 0.4, w * 0.28, H - 0.04], [0, 0, 1], c)
	b.sidePanel(x0 + 0.02, x1 - 0.02, 0.75, 1.15, w, c)
	b.sidePanel(x0 + 0.02, x1 - 0.02, H - 0.75, H - 0.55, w, c)
	for (const [z0, z1] of [
		[1.45, 2.25],
		[2.8, 3.75],
	]) {
		const n = 9
		for (let k = 0; k < n; k++) {
			const s0 = x0 + 4.6 + ((L - 9.2) * k) / n + 0.12, s1 = x0 + 4.6 + ((L - 9.2) * (k + 1)) / n - 0.12
			b.sidePanel(s0, s1, z0, z1, w, GLASS, 0.8)
		}
	}
	for (const d of [x0 + 2.1, x1 - 2.1]) b.sidePanel(d - 0.6, d + 0.6, 1.0, 3.1, w, DOOR)
	for (const s of [1, -1]) b.endPanel((s * L) / 2, -w * 0.5, w * 0.5, 1.3, 3.2, STEEL2)
	return { ...b.out(), length: L, width: W, height: H, lights: null }
}

// A cab control car: a coach with a driving cab at the front end.
export function cabCar(color) {
	const m = coach(color)
	const b = new B()
	b.v = Array.from(m.v)
	b.i = Array.from(m.i)
	const L = m.length, w = 1.6
	b.endPanel(L / 2, -w * 0.75, w * 0.75, 2.7, 3.6, GLASS, 0.3)
	b.endPanel(L / 2, -w * 0.95, w * 0.95, 1.0, 1.6, hexf('#f2c230'))
	const o = b.out()
	return { ...o, length: L, width: 3.2, height: 4.75, lights: { x: L / 2 + 0.02, y: 1.0, z: 1.9 } }
}

// HSP46-style locomotive in MBTA purple.
export function locomotive(color) {
	const c = hexf(color)
	const L = 21.2, W = 3.15, H = 4.4
	const b = new B()
	const x0 = -L / 2, x1 = L / 2, w = W / 2
	b.box(x0 + 0.4, x1 - 0.4, -w, w, 0.9, 1.35, UNDER)
	for (const tx of [x0 + 3.6, x1 - 3.6]) b.box(tx - 1.9, tx + 1.9, -w * 0.8, w * 0.8, 0, 1.0, TRUCK)
	// walkway deck, cab at the front, long hood behind
	b.box(x0, x1, -w, w, 1.35, 1.55, hexf('#4a4d52'))
	b.box(x1 - 4.4, x1 - 0.3, -w * 0.96, w * 0.96, 1.55, H - 0.3, c, { top: hexf('#5e1f52') })
	b.roof(x1 - 4.4, x1 - 0.3, w * 0.96, H - 0.3, 0.3, hexf('#5e1f52'))
	b.box(x0 + 0.5, x1 - 4.4, -w * 0.78, w * 0.78, 1.55, H - 0.45, c, { top: hexf('#61225a') })
	b.box(x0 + 2.5, x0 + 7.0, -w * 0.5, w * 0.5, H - 0.45, H - 0.15, hexf('#3e4045'))
	// silver and yellow livery bands
	b.sidePanel(x0 + 0.5, x1 - 0.3, 2.3, 2.55, w * 0.78, hexf('#c9ccd0'))
	b.sidePanel(x1 - 4.4, x1 - 0.3, 2.3, 2.55, w * 0.96, hexf('#c9ccd0'))
	b.sidePanel(x1 - 4.3, x1 - 1.0, 2.8, 3.6, w * 0.96, GLASS, 0.3)
	b.endPanel(x1 - 0.3, -w * 0.8, w * 0.8, 2.85, 3.6, GLASS, 0.3)
	b.endPanel(x1 - 0.3, -w * 0.9, w * 0.9, 1.6, 2.4, hexf('#f2c230'))
	b.endPanel(x0 + 0.5, -w * 0.7, w * 0.7, 1.6, 2.4, hexf('#f2c230'))
	return { ...b.out(), length: L, width: W, height: H, lights: { x: x1 - 0.28, y: 0.95, z: 2.0 } }
}

// A low-floor transit bus: white with bands in the given colour. `artic` adds the bellows of a 60 ft bus.
export function bus(color, L = 12.2, artic = false) {
	const c = hexf(color)
	const W = 2.55, H = 3.0
	const b = new B()
	const x0 = -L / 2, x1 = L / 2, w = W / 2, zb = 0.35
	const WHITE = hexf('#eef0f1')
	const axles = artic ? [x1 - 2.6, x0 + L * 0.42, x0 + 2.6] : [x1 - 2.6, x0 + 3.2]
	for (const tx of axles) b.box(tx - 0.5, tx + 0.5, -w * 0.99, w * 0.99, 0, 0.95, TRUCK)
	b.box(x0, x1, -w, w, zb, H, WHITE, { top: ROOF })
	b.sidePanel(x0 + 0.02, x1 - 0.02, zb, zb + 0.7, w, c)
	b.sidePanel(x0 + 0.02, x1 - 0.02, H - 0.42, H - 0.1, w, c)
	const zw0 = zb + 1.15, zw1 = zb + 2.1
	const n = Math.round((L - 1.6) / 1.5)
	for (let k = 0; k < n; k++) {
		const s0 = x0 + 0.9 + ((L - 1.6) * k) / n + 0.07, s1 = x0 + 0.9 + ((L - 1.6) * (k + 1)) / n - 0.07
		b.sidePanel(s0, s1, zw0, zw1, w, GLASS, 0.8)
	}
	if (artic) b.sidePanel(x0 + L * 0.36, x0 + L * 0.36 + 0.9, zb, H - 0.05, w, hexf('#3d4146'))
	// windscreen, bumper band and destination sign; rear window
	b.endPanel(x1, -w * 0.9, w * 0.9, zb + 0.95, H - 0.4, GLASS, 0.3)
	b.endPanel(x1, -w * 0.92, w * 0.92, zb + 0.1, zb + 0.75, c)
	b.endPanel(x1, -w * 0.62, w * 0.62, H - 0.36, H - 0.08, BLACK, 0.6)
	b.endPanel(x0, -w * 0.75, w * 0.75, zb + 1.5, H - 0.5, GLASS, 0.3)
	// roof: a stripe in the colour so buses read from above, and the air-conditioning unit
	b.quad([x0 + 0.3, -w * 0.45, H + 0.012], [x1 - 0.3, -w * 0.45, H + 0.012], [x1 - 0.3, w * 0.45, H + 0.012], [x0 + 0.3, w * 0.45, H + 0.012], [0, 0, 1], c)
	b.box(x0 + 1.2, x0 + 3.6, -w * 0.6, w * 0.6, H, H + 0.28, STEEL2)
	return { ...b.out(), length: L, width: W, height: H + 0.28, lights: { x: L / 2 + 0.02, y: w * 0.7, z: zb + 0.45 } }
}

// The Mattapan Line's PCC streetcar: orange below, cream above, with a trolley pole.
export function pcc(withPole = true) {
	const L = 14.2, W = 2.54, H = 3.05
	const b = new B()
	const x0 = -L / 2, x1 = L / 2, w = W / 2, zb = 0.45
	const ORANGE = hexf('#e5701c'), CREAM = hexf('#f1e7cc'), SILVER = hexf('#b9bdc1'), MAROON = hexf('#7a2a25')
	for (const tx of [x0 + 2.6, x1 - 2.6]) b.box(tx - 1.0, tx + 1.0, -w * 0.8, w * 0.8, 0, 0.75, TRUCK)
	b.box(x0, x1, -w, w, zb, H - 0.3, CREAM, { top: SILVER })
	b.roof(x0, x1, w, H - 0.3, 0.3, SILVER)
	b.sidePanel(x0 + 0.02, x1 - 0.02, zb, zb + 1.05, w, ORANGE)
	b.sidePanel(x0 + 0.02, x1 - 0.02, zb + 1.05, zb + 1.17, w, MAROON)
	const zw0 = zb + 1.3, zw1 = zb + 2.05
	const n = 9
	for (let k = 0; k < n; k++) {
		const s0 = x0 + 0.8 + ((L - 1.6) * k) / n + 0.08, s1 = x0 + 0.8 + ((L - 1.6) * (k + 1)) / n - 0.08
		b.sidePanel(s0, s1, zw0, zw1, w, GLASS, 0.8)
	}
	for (const s of [1, -1]) {
		const xe = (s * L) / 2
		b.endPanel(xe, -w * 0.8, w * 0.8, zw0, zw1 + 0.05, GLASS, 0.3)
		b.endPanel(xe, -w * 0.92, w * 0.92, zb + 0.05, zb + 1.05, ORANGE)
	}
	// trolley pole base, and the pole itself trailing up and back to the wire (drawn separately in the live map,
	// where it swings to keep its shoe on the wire: see trolleyPole)
	b.box(-0.6, 0.6, -0.25, 0.25, H, H + 0.18, TRUCK)
	if (withPole) b.quad([0, -0.05, H + 0.15], [0, 0.05, H + 0.15], [-5.2, 0.05, H + 1.45], [-5.2, -0.05, H + 1.45], norm([0.24, 0, 1]), TRUCK)
	return { ...b.out(), length: L, width: W, height: H, lights: { x: L / 2 + 0.02, y: 0, z: zb + 0.75 } }
}

// One section of an articulated vehicle: the part of a model in front of (side 1) or behind (side -1) a joint
// across it at x = xj, re-centred on the joint. Every face is a four-vertex quad (see B), so a face wholly on the
// other side is dropped and one that spans the joint is cut short at it.
export function section(m, xj, side) {
	const v = [], i = []
	const nq = m.v.length / 40
	for (let q = 0; q < nq; q++) {
		let other = true
		for (let k = 0; k < 4; k++) if ((m.v[(q * 4 + k) * 10] - xj) * side > 1e-4) other = false
		if (other) continue
		const base = v.length / 10
		for (let k = 0; k < 4; k++) {
			const o = (q * 4 + k) * 10
			const row = Array.from(m.v.subarray(o, o + 10))
			row[0] = side > 0 ? Math.max(row[0], xj) - xj : Math.min(row[0], xj) - xj
			v.push(...row)
		}
		for (let k = 0; k < 6; k++) i.push(m.i[q * 6 + k] - q * 4 + base)
	}
	const L = side > 0 ? m.length / 2 - xj : xj + m.length / 2
	// (the rear section carries the cab-end lights at its own end, for a tail)
	const lights = m.lights ? { ...m.lights, x: side > 0 ? m.lights.x - xj : -m.lights.x - xj } : null
	return { v: new Float32Array(v), i: new Uint16Array(i), length: L, width: m.width, height: m.height, lights }
}

// A trolley pole on its own: pivoting at the origin on the roof (z = 3.2), trailing back along -x to its shoe.
export const POLE = { reach: 5.2, base: 3.2 }
export function trolleyPole() {
	const b = new B()
	const z0 = POLE.base, z1 = z0 + 1.3, L = POLE.reach
	b.quad([0, -0.05, z0], [0, 0.05, z0], [-L, 0.05, z1], [-L, -0.05, z1], norm([0.24, 0, 1]), TRUCK)
	b.quad([0, 0.05, z0], [0, -0.05, z0], [-L, -0.05, z1], [-L, 0.05, z1], norm([-0.24, 0, -1]), TRUCK)
	// the shoe on the wire
	b.box(-L - 0.25, -L + 0.15, -0.08, 0.08, z1 - 0.05, z1 + 0.08, TRUCK)
	return { ...b.out(), length: L, width: 0.2, height: z1, lights: null }
}

export const CAR = {
	Red: { len: 21.0, gap: 0.9 },
	Orange: { len: 21.3, gap: 0.9 },
	Blue: { len: 14.8, gap: 0.8 },
	// two sections, each carried on an end truck and the shared truck under the joint in the middle
	Green: { len: 22.6, gap: 0.6, artic: true },
	CR: { len: 25.9, gap: 1.1, loco: 21.2 },
	// a 40 ft bus: axles 2.6 m behind the nose and 3.2 m ahead of the tail (from the middle, forward +)
	Bus: { len: 12.2, front: 3.5, rear: -2.9 },
	// a 60 ft bus: the front section steers on its front axle and is carried on its middle axle; the trailer hangs
	// from the joint just behind that, on its own rear axle (positions in metres from the joint, forward +)
	SL: { len: 18.3, joint: -2.11, front: 8.66, middle: 0.65, rear: -4.44 },
	Mattapan: { len: 14.2 },
}
