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
	if (T <= 0.5) return { D, T: Math.max(T, 0.5), v0, v1: D / Math.max(T, 0.5), vc: D / Math.max(T, 0.5), a: 0, lin: true }
	// find cruise speed vc such that the run covers D in T
	const dist = (vc) => {
		const t1 = Math.abs(vc - v0) / a, t3 = Math.abs(vc - v1) / a
		if (t1 + t3 > T) return -1
		return ((v0 + vc) / 2) * t1 + vc * (T - t1 - t3) + ((vc + v1) / 2) * t3
	}
	let lo = 0, hi = Math.max(vmax * 1.6, v0, v1)
	if (dist(hi) < D && dist(hi) >= 0) return { D, T, v0, v1: D / T, vc: D / T, a, lin: true }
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
	if (got < 0 || D - got > Math.max(0.5, D * 0.001)) return { D, T, v0, v1: D / T, vc: D / T, a, lin: true }
	return { D, T, v0, v1, vc, a, t1: Math.abs(vc - v0) / a, t3: Math.abs(vc - v1) / a }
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
	// peak speed if it never cruises: accelerate from v0 and brake to v1 over D
	const vp = Math.sqrt(Math.max(0, (2 * a * D + v0 * v0 + v1 * v1) / 2))
	if (vp <= vmax) return Math.max(0, (vp - v0) / a) + Math.max(0, (vp - v1) / a) || D / Math.max(v0, v1, 0.1)
	const d1 = (vmax * vmax - v0 * v0) / (2 * a), d3 = (vmax * vmax - v1 * v1) / (2 * a)
	return (vmax - v0) / a + (vmax - v1) / a + (D - d1 - d3) / vmax
}

// How a vehicle with no timetable (a bus) covers D metres in T seconds, as a list of [{T, D, prof} | {T, stand: true}].
// It never creeps: if the distance is short for the time, it stood for part of it (first, if it was standing at a
// stop when the time began; otherwise last, as at a stop or a light ahead) and drove the rest at a brisk pace.
// It never goes faster than vmax: if it can't cover the distance in time, it takes longer (and falls behind).
// o: { a, vmax, cruise (a brisk pace), v0 (its speed now), v1 (its speed at the end, if still moving), standFirst }
export function drive(D, T, o) {
	const { a, vmax, cruise, v0 = 0, v1 = 0, standFirst = false } = o
	if (D < 1.5) return [{ T, stand: true }]
	const tq = quickest(D, v0, v1, a, vmax)
	if (tq >= T) return [{ T: tq, D, prof: profile(D, tq, v0, a, vmax, v1) }]
	// fast enough on average to have kept moving
	if (D / T >= cruise * 0.7) return [{ T, D, prof: profile(D, T, v0, a, vmax, v1) }]
	// otherwise: drive at a brisk pace, ending at rest, and stand for the rest of the time
	const start = standFirst ? 0 : v0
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
