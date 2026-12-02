// Pure track geometry and motion maths, kept free of browser APIs so it can be unit-tested in Node.

// ------------------------------------------------------------------ shapes
/** Unpack a shape stored as delta-coded decimetre triples (buses.json) into flat metres. */
export function undelta(d) {
	const p = new Array(d.length)
	let x = 0, y = 0, z = 0
	for (let i = 0; i < d.length; i += 3) {
		p[i] = (x += d[i]) / 10
		p[i + 1] = (y += d[i + 1]) / 10
		p[i + 2] = (z += d[i + 2]) / 10
	}
	return p
}

export class Shape {
	// s.p is the published path as x, y, z triples. Vehicles keep to the right of it: by s.o (decimetres at each
	// vertex, worked out from the mapped tracks by tools/data/tracks.mjs) or else by `lateral` metres throughout,
	// so the two directions of a line run side by side instead of through each other.
	constructor(id, s, lateral = 0) {
		this.id = id
		this.route = s.route
		this.dir = s.dir
		const p = s.p, n = p.length / 3
		this.X = new Float64Array(n)
		this.Y = new Float64Array(n)
		this.Z = new Float64Array(n)
		this.D = new Float64Array(n)
		for (let i = 0; i < n; i++) {
			const off = s.o ? s.o[i] / 10 : lateral
			let nx = 0, ny = 0
			if (off) {
				// the right-hand normal at a vertex: the mean of the segments either side
				const a = Math.max(0, i - 1) * 3, b = Math.min(n - 1, i + 1) * 3
				const ax = p[i * 3] - p[a], ay = p[i * 3 + 1] - p[a + 1], bx = p[b] - p[i * 3], by = p[b + 1] - p[i * 3 + 1]
				const al = Math.hypot(ax, ay) || 1, bl = Math.hypot(bx, by) || 1
				const tx = ax / al + bx / bl, ty = ay / al + by / bl, tl = Math.hypot(tx, ty)
				if (tl > 1e-6) {
					nx = (ty / tl) * off
					ny = (-tx / tl) * off
				}
			}
			this.X[i] = p[i * 3] + nx
			this.Y[i] = p[i * 3 + 1] + ny
			this.Z[i] = p[i * 3 + 2]
			if (i) this.D[i] = this.D[i - 1] + Math.hypot(this.X[i] - this.X[i - 1], this.Y[i] - this.Y[i - 1])
		}
		this.len = this.D[n - 1]
		this.n = n
		this.stopS = new Map()
	}
	seg(s) {
		const D = this.D
		if (s <= 0) return 0
		if (s >= this.len) return this.n - 2
		let a = 0, b = this.n - 1
		while (b - a > 1) {
			const m = (a + b) >> 1
			if (D[m] <= s) a = m
			else b = m
		}
		return a
	}
	at(s) {
		const i = this.seg(s)
		const L = this.D[i + 1] - this.D[i] || 1
		const t = Math.max(0, Math.min(1, (s - this.D[i]) / L))
		const dx = this.X[i + 1] - this.X[i], dy = this.Y[i + 1] - this.Y[i]
		return [this.X[i] + dx * t, this.Y[i] + dy * t, this.Z[i] + (this.Z[i + 1] - this.Z[i]) * t, Math.atan2(dy, dx)]
	}
	// heading averaged over a car length, so cars don't kink on dense vertices
	pose(s, len) {
		const a = this.at(s + len / 2), b = this.at(s - len / 2)
		const m = this.at(s)
		const h = Math.atan2(a[1] - b[1], a[0] - b[0])
		return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, m[2], h, Math.atan2(a[2] - b[2], len)]
	}
	// Nearest point on the track to (x, y); with a hint, only segments within `window` metres of it are considered.
	snap(x, y, hint, window = Infinity) {
		let best = Infinity, bs = 0
		for (let i = 0; i < this.n - 1; i++) {
			const D0 = this.D[i]
			if (hint !== undefined && (this.D[i + 1] < hint - window || D0 > hint + window)) continue
			const ax = this.X[i], ay = this.Y[i], dx = this.X[i + 1] - ax, dy = this.Y[i + 1] - ay
			const L2 = dx * dx + dy * dy || 1
			const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2))
			const px = ax + dx * t, py = ay + dy * t
			const d = Math.hypot(x - px, y - py)
			if (d < best) {
				best = d
				bs = D0 + t * Math.sqrt(L2)
			}
		}
		return { s: bs, d: best }
	}
}

// ------------------------------------------------------------------ motion
// A run of D metres taking T seconds, from speed v0 to speed v1 (at rest, unless given): accelerate (or brake)
// to a cruise speed vc, hold it, then brake (or accelerate) to v1.
export function profile(D, T, v0, a, vmax, v1 = 0) {
	if (T <= 0.5) return { D, T: Math.max(T, 0.5), v0, v1, vc: D / Math.max(T, 0.5), a: 0, lin: true }
	// find cruise speed vc such that the run covers D in T
	const dist = (vc) => {
		const t1 = Math.abs(vc - v0) / a, t3 = Math.abs(vc - v1) / a
		if (t1 + t3 > T + 1e-9) return -1
		return ((v0 + vc) / 2) * t1 + vc * (T - t1 - t3) + ((vc + v1) / 2) * t3
	}
	// (only cruise speeds it can reach from v0 and come back from to v1 within T: within aT/2 of their middle)
	let lo = Math.max(0, (v0 + v1 - a * T) / 2), hi = Math.min(Math.max(vmax * 1.6, v0, v1), (v0 + v1 + a * T) / 2)
	if (Math.abs(v0 - v1) > a * T || lo > hi) return { D, T, v0, v1, vc: D / T, a, lin: true }
	// (the quickest run sits right at the top of that range: allow for rounding)
	if (dist(hi) < D - Math.max(0.5, D * 0.001) && dist(hi) >= 0) return { D, T, v0, v1, vc: D / T, a, lin: true }
	for (let k = 0; k < 40; k++) {
		const m = (lo + hi) / 2
		const d = dist(m)
		if (d < 0 || d > D) hi = m
		else lo = m
	}
	const vc = lo
	// no cruise speed fits (the run is too far for the time, even at full acceleration): run it at constant speed
	// rather than fall short and jump at the end
	const got = dist(vc)
	// even the slowest run it can make goes too far (it is going too fast for the distance): brake harder
	if (got - D > 0.05) return a < 40 ? profile(D, T, v0, a * 1.5, vmax, v1) : { D, T, v0, v1, vc: D / T, a, lin: true }
	if (got < 0 || D - got > Math.max(0.5, D * 0.001)) return { D, T, v0, v1, vc: D / T, a, lin: true }
	return { D, T, v0, v1, vc, a, t1: Math.abs(vc - v0) / a, t3: Math.abs(vc - v1) / a }
}
/** A steady brake from v0 to v1 over D metres (harder than usual: for a vehicle that came up too fast). */
export function braking(D, v0, v1 = 0) {
	const T = (2 * D) / Math.max(v0 + v1, 0.1)
	return { D, T, v0, v1, vc: v1, a: (v0 - v1) / T, t1: T, t3: 0 }
}
export function profileAt(p, t) {
	if (t <= 0) return [0, p.v0]
	if (t >= p.T) return [p.D, p.v1 ?? 0]
	if (p.lin) return [(p.D * t) / p.T, p.D / p.T]
	const { v0, vc, a, t1, t3, T } = p
	const v1 = p.v1 ?? 0
	const s1 = ((v0 + vc) / 2) * t1
	if (t < t1) {
		const acc = vc > v0 ? a : -a
		return [v0 * t + 0.5 * acc * t * t, v0 + acc * t]
	}
	if (t < T - t3) return [s1 + vc * (t - t1), vc]
	const tc = T - t3
	const s2 = s1 + vc * (tc - t1)
	const u = t - tc
	const acc = v1 > vc ? a : -a
	return [Math.min(p.D, s2 + vc * u + 0.5 * acc * u * u), vc + acc * u]
}
// The shortest time to drive D metres from v0 to v1 with acceleration a and a top speed of vmax.
export function quickest(D, v0, v1, a, vmax) {
	// too fast to brake to v1 within D at the usual rate: braking harder, all the way
	if (v0 * v0 - v1 * v1 > 2 * a * D) return (2 * D) / Math.max(v0 + v1, 0.1)
	// peak speed if it never cruises: accelerate from v0 and brake to v1 over D
	const vp = Math.sqrt(Math.max(0, (2 * a * D + v0 * v0 + v1 * v1) / 2))
	if (vp <= vmax) return Math.max(0, (vp - v0) / a) + Math.max(0, (vp - v1) / a) || D / Math.max(v0, v1, 0.1)
	// (from or to a speed above vmax, slowing to it)
	const d1 = Math.abs(vmax * vmax - v0 * v0) / (2 * a), d3 = Math.abs(vmax * vmax - v1 * v1) / (2 * a)
	return Math.abs(vmax - v0) / a + Math.abs(vmax - v1) / a + (D - d1 - d3) / vmax
}

// How a vehicle with no timetable (a bus) covers D metres in T seconds, as a list of [{T, D, prof} | {T, stand: true}].
// It never creeps: if the distance is short for the time, it stood for part of it (first, if it was standing at a
// stop when the time began; otherwise last, as at a stop or a light ahead) and drove the rest at a brisk pace.
// It never goes faster than vmax: if it can't cover the distance in time, it takes longer (and falls behind).
// o: { a, vmax, cruise (a brisk pace), v0 (its speed now), v1 (its speed at the end, if still moving), standFirst }
export function drive(D, T, o) {
	const { a, vmax, cruise, v0 = 0, standFirst = false } = o
	// (no faster at the end than it can get to in the distance)
	const v1 = Math.min(o.v1 || 0, Math.sqrt(v0 * v0 + 2 * a * Math.max(D, 0)))
	// at speed with (almost) nowhere to go (it ran on past the report): brake hard, a little past it, then stand
	if (D < 1.5 && v0 > 1) D = Math.max(D, (v0 * v0) / (4 * a))
	else if (D < 1.5) return [{ T, stand: true }]
	// too fast to stop (or slow to v1) in the distance at the usual rate: brake harder, then stand
	if (v0 * v0 - v1 * v1 > 2 * a * D) {
		const prof = braking(D, v0, v1)
		return T - prof.T > 0.3 && v1 === 0 ? [{ T: prof.T, D, prof }, { T: T - prof.T, stand: true }] : [{ T: prof.T, D, prof }]
	}
	const tq = quickest(D, v0, v1, a, vmax)
	if (tq >= T) return [{ T: tq, D, prof: profile(D, tq, v0, a, vmax, v1) }]
	// fast enough on average to have kept moving
	if (D / T >= cruise * 0.7) return [{ T, D, prof: profile(D, T, v0, a, vmax, v1) }]
	// otherwise: drive at a brisk pace, ending at rest, and stand for the rest of the time
	const start = standFirst && v0 < 1 ? 0 : v0
	const td = Math.min(T, quickest(D, start, 0, a, Math.min(vmax, cruise)))
	const run = { T: td, D, prof: profile(D, td, start, a, vmax, 0) }
	const stand = { T: T - td, stand: true }
	if (stand.T < 0.3) return [run]
	return standFirst && v0 < 1 ? [stand, run] : [run, stand]
}

// ------------------------------------------------------------------ vehicles without a track
/** A compass bearing (degrees clockwise from north) as a heading in the map's axes (radians anticlockwise from east). */
export const bearingToHeading = (deg) => Math.PI / 2 - (deg * Math.PI) / 180
/** Turn heading h a fraction k of the way toward target, the short way round. */
export function turnToward(h, target, k) {
	let d = (target - h) % (2 * Math.PI)
	if (d > Math.PI) d -= 2 * Math.PI
	if (d < -Math.PI) d += 2 * Math.PI
	return h + d * k
}

// ------------------------------------------------------------------ shaping a bus's path
// The radius of the circle through three points (Infinity when they are in line).
function circumR(a, b, c) {
	const ab = Math.hypot(b[0] - a[0], b[1] - a[1]), bc = Math.hypot(c[0] - b[0], c[1] - b[1]), ca = Math.hypot(a[0] - c[0], a[1] - c[1])
	const cross = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]))
	return cross < 1e-9 ? Infinity : (ab * bc * ca) / (2 * cross)
}
/** Resample a path (flat x, y, z triples) every `step` metres, keeping its corners' places roughly. */
export function resample(p, step) {
	const out = [[p[0], p[1], p[2]]]
	let carry = 0
	for (let i = 3; i < p.length; i += 3) {
		const ax = p[i - 3], ay = p[i - 2], az = p[i - 1], bx = p[i], by = p[i + 1], bz = p[i + 2]
		const L = Math.hypot(bx - ax, by - ay)
		let t = step - carry
		while (t <= L) {
			const k = t / L
			out.push([ax + (bx - ax) * k, ay + (by - ay) * k, az + (bz - az) * k])
			t += step
		}
		carry = L - (t - step)
	}
	const n = p.length
	const last = out[out.length - 1]
	if (Math.hypot(last[0] - p[n - 3], last[1] - p[n - 2]) > 0.2) out.push([p[n - 3], p[n - 2], p[n - 1]])
	return out
}
/**
 * A bus's path through turns: no tighter than minR metres (a bus can't turn on the spot), and out to the left
 * by up to `swing` metres before and through a right turn, the way a driver takes one to keep the rear wheels
 * off the kerb. Input and output are flat x, y, z triples.
 */
export function shapeTurns(p, minR = 11, swing = 1.2) {
	const pts = resample(p, 2)
	const n = pts.length
	if (n < 9) return p
	const K = 3 // the circle is judged over neighbours 6 m either side
	// a turn back on itself (the end of a spur, a U-turn between lanes) can't be opened out to minR: smoothing would
	// only pull its tip back, short of the end, so it is left as it is
	const pin = new Uint8Array(n)
	for (let i = K; i < n - K; i++) {
		const a = pts[i - K], b = pts[i], c = pts[i + K]
		let t = Math.atan2(c[1] - b[1], c[0] - b[0]) - Math.atan2(b[1] - a[1], b[0] - a[0])
		t = Math.abs(Math.atan2(Math.sin(t), Math.cos(t)))
		if (t > (135 * Math.PI) / 180) for (let j = i - K; j <= i + K; j++) pin[j] = 1
	}
	for (let it = 0; it < 60; it++) {
		let moved = false
		for (let i = K; i < n - K; i++) {
			if (pin[i] || circumR(pts[i - K], pts[i], pts[i + K]) >= minR) continue
			// pull the point towards the middle of its neighbours: corner by corner, the turn opens out
			for (let j = Math.max(1, i - 1); j <= Math.min(n - 2, i + 1); j++) {
				if (pin[j]) continue
				const a = pts[j - 1], b = pts[j + 1]
				pts[j][0] = (pts[j][0] + (a[0] + b[0]) / 2) / 2
				pts[j][1] = (pts[j][1] + (a[1] + b[1]) / 2) / 2
			}
			moved = true
		}
		if (!moved) break
	}
	if (swing > 0) {
		// how sharply it turns right at each point (0..1), then the swing out ahead of and through those turns
		const right = new Float64Array(n)
		for (let i = K; i < n - K; i++) {
			const a = pts[i - K], b = pts[i], c = pts[i + K]
			const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])
			if (cr < 0 && !pin[i]) right[i] = Math.max(0, Math.min(1, (25 - circumR(a, b, c)) / 10))
		}
		const off = new Float64Array(n)
		for (let i = 0; i < n; i++) {
			let m = 0
			for (let j = Math.max(0, i - 3); j <= Math.min(n - 1, i + 9); j++) m = Math.max(m, right[j])
			off[i] = m
		}
		// eased in and out over about 16 m
		const W = 4, sm = new Float64Array(n)
		for (let i = 0; i < n; i++) {
			let s = 0, c = 0
			for (let j = Math.max(0, i - W); j <= Math.min(n - 1, i + W); j++) (s += off[j]), c++
			sm[i] = (s / c) * swing
		}
		const moved = pts.map((q) => q.slice())
		for (let i = 1; i < n - 1; i++) {
			if (!sm[i] || pin[i]) continue
			const dx = pts[i + 1][0] - pts[i - 1][0], dy = pts[i + 1][1] - pts[i - 1][1], L = Math.hypot(dx, dy) || 1
			moved[i][0] += (-dy / L) * sm[i]
			moved[i][1] += (dx / L) * sm[i]
		}
		return moved.flat()
	}
	return pts.flat()
}

// ------------------------------------------------------------------ turning round at the end of the line
/**
 * One path for a vehicle changing trip at a terminal: the trip it is finishing from `from` metres along `a`, the
 * way round from a's end to the start of `b` (a curve leaving along a's last heading and arriving along b's
 * first), then all of `b`. Null if b doesn't start near a's end. The result knows `base` (b) and `baseAt` (where
 * b begins along it), so positions on b can be read as positions on the joined path.
 */
export function joinShapes(a, from, b, near = 250) {
	const [ex, ey, ez, eh] = a.at(a.len)
	const [sx, sy, sz, sh] = b.at(0)
	const gap = Math.hypot(sx - ex, sy - ey)
	if (gap > near) return null
	const p = []
	const i0 = a.seg(Math.max(0, from))
	for (let i = i0; i < a.n; i++) p.push(a.X[i], a.Y[i], a.Z[i])
	// the way round: a cubic Bézier, its handles along the two headings (a U-turn when they face apart)
	// (needed too where the two ends meet but face apart: otherwise it would spin round on the spot)
	let dh = sh - eh
	dh = Math.abs(Math.atan2(Math.sin(dh), Math.cos(dh)))
	if (gap > 2 || dh > Math.PI / 3) {
		const k = Math.max(gap * 0.6, 12)
		const c1 = [ex + Math.cos(eh) * k, ey + Math.sin(eh) * k], c2 = [sx - Math.cos(sh) * k, sy - Math.sin(sh) * k]
		const N = Math.max(6, Math.ceil(gap / 3) + 8)
		for (let j = 1; j < N; j++) {
			const t = j / N, u = 1 - t
			const w0 = u * u * u, w1 = 3 * u * u * t, w2 = 3 * u * t * t, w3 = t * t * t
			p.push(w0 * ex + w1 * c1[0] + w2 * c2[0] + w3 * sx, w0 * ey + w1 * c1[1] + w2 * c2[1] + w3 * sy, ez + (sz - ez) * t)
		}
	}
	const pre = p.length / 3
	for (let i = 0; i < b.n; i++) p.push(b.X[i], b.Y[i], b.Z[i])
	const j = new Shape(b.id, { route: b.route, dir: b.dir, p })
	j.base = b
	j.baseAt = j.D[pre]
	j.offset = a.D[i0]
	return j
}
