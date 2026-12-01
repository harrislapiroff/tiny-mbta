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
// Distance covered after t seconds of a run from rest to rest (or from speed v0) taking T seconds over D metres.
export function profile(D, T, v0, a, vmax) {
	if (T <= 0.5) return { D, T: Math.max(T, 0.5), v0, vc: D / Math.max(T, 0.5), a: 0, lin: true }
	// find cruise speed vc such that the run covers D in T: accelerate (or brake) from v0 to vc, cruise, brake to 0.
	const dist = (vc) => {
		const t1 = Math.abs(vc - v0) / a, t3 = vc / a
		if (t1 + t3 > T) return -1
		return ((v0 + vc) / 2) * t1 + vc * (T - t1 - t3) + (vc / 2) * t3
	}
	let lo = 0, hi = Math.max(vmax * 1.6, v0)
	if (dist(hi) < D && dist(hi) >= 0) return { D, T, v0, vc: D / T, a, lin: true }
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
	if (got < 0 || D - got > Math.max(0.5, D * 0.001)) return { D, T, v0, vc: D / T, a, lin: true }
	return { D, T, v0, vc, a, t1: Math.abs(vc - v0) / a, t3: vc / a }
}
export function profileAt(p, t) {
	if (t <= 0) return [0, p.v0]
	if (t >= p.T) return [p.D, 0]
	if (p.lin) return [(p.D * t) / p.T, p.D / p.T]
	const { v0, vc, a, t1, t3, T } = p
	const s1 = ((v0 + vc) / 2) * t1
	if (t < t1) {
		const acc = vc > v0 ? a : -a
		return [v0 * t + 0.5 * acc * t * t, v0 + acc * t]
	}
	if (t < T - t3) return [s1 + vc * (t - t1), vc]
	const tc = T - t3
	const s2 = s1 + vc * (tc - t1)
	const u = t - tc
	return [Math.min(p.D, s2 + vc * u - 0.5 * a * u * u), vc - a * u]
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
