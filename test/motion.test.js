import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Shape, undelta, profile, profileAt, quickest, drive, joinShapes, shapeTurns, bearingToHeading, turnToward } from '../src/motion.js'

// an L-shaped track: 100 m east, then 100 m north, climbing 10 m on the second leg
const L = () => new Shape('L', { route: 'Red', dir: 0, p: [0, 0, 0, 100, 0, 0, 100, 100, 10] })

test('Shape measures distance along the track', () => {
	const s = L()
	assert.equal(s.len, 200)
	assert.deepEqual(s.at(50).slice(0, 3), [50, 0, 0])
	assert.deepEqual(s.at(150).slice(0, 3), [100, 50, 5])
	assert.equal(s.at(150)[3], Math.PI / 2)
})

test('Shape clamps positions beyond either end', () => {
	const s = L()
	assert.deepEqual(s.at(-20).slice(0, 2), [0, 0])
	assert.deepEqual(s.at(500).slice(0, 2), [100, 100])
})

test('Shape.snap finds the nearest point and its offset', () => {
	const s = L()
	const r = s.snap(40, 7)
	assert.equal(r.s, 40)
	assert.equal(r.d, 7)
	assert.equal(s.snap(108, 60).s, 160)
})

test('Shape.snap respects a search window around a hint', () => {
	// a track that doubles back alongside itself, as at a terminal loop
	const s = new Shape('U', { p: [0, 0, 0, 100, 0, 0, 100, 10, 0, 0, 10, 0] })
	assert.equal(s.snap(50, 6).s, 160)
	assert.equal(s.snap(50, 6, 40, 30).s, 50)
})

test('Shape.pose averages heading over a car length', () => {
	const [x, y, , h] = L().pose(100, 20)
	assert.deepEqual([x, y], [95, 5])
	assert.ok(Math.abs(h - Math.PI / 4) < 1e-9)
})

test('profile covers the distance in the time, starting and ending at rest', () => {
	const p = profile(1000, 90, 0, 1, 24)
	assert.ok(!p.lin)
	assert.deepEqual(profileAt(p, 0), [0, 0])
	const [d, v] = profileAt(p, 90)
	assert.equal(d, 1000)
	assert.equal(v, 0)
	assert.ok(Math.abs(profileAt(p, 89.999)[0] - 1000) < 0.01)
})

test('profile never runs backwards and stays within its cruise speed', () => {
	for (const v0 of [0, 8, 20]) {
		const p = profile(800, 70, v0, 1, 24)
		let prev = 0
		for (let t = 0; t <= 70; t += 0.5) {
			const [d, v] = profileAt(p, t)
			assert.ok(d >= prev - 1e-9, `distance fell at t=${t}, v0=${v0}`)
			assert.ok(v >= -1e-9 && v <= Math.max(p.vc, v0) + 1e-9)
			prev = d
		}
		assert.ok(Math.abs(prev - 800) < 0.5)
	}
})

test('profile falls back to constant speed when the schedule is physically impossible', () => {
	const p = profile(5000, 20, 0, 1, 24)
	assert.ok(p.lin)
	assert.equal(profileAt(p, 10)[0], 2500)
	assert.ok(profile(100, 0.2, 0, 1, 24).lin)
})

test('bearingToHeading converts compass bearings to map headings', () => {
	const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-12)
	near(bearingToHeading(90), 0) // east
	near(bearingToHeading(0), Math.PI / 2) // north
	near(Math.cos(bearingToHeading(270)), -1) // west
})

test('turnToward takes the short way round', () => {
	const a = (170 * Math.PI) / 180, b = (-170 * Math.PI) / 180
	// 20° apart across the ±180° seam: halfway is 180°, not 0°
	assert.ok(Math.abs(Math.abs(turnToward(a, b, 0.5)) - Math.PI) < 1e-9)
	assert.ok(Math.abs(turnToward(0.2, 0.2 + 4 * Math.PI, 0.5) - 0.2) < 1e-9)
	assert.equal(turnToward(1, 2, 1), 2)
})

test('undelta unpacks delta-coded decimetres', () => {
	assert.deepEqual(undelta([10, 20, 0, 5, -5, 30, -15, 0, -30]), [1, 2, 0, 1.5, 1.5, 3, 0, 1.5, 0])
})

test('Shape keeps to the right of its path', () => {
	// heading east, right is south; after the corner heading north, right is east
	const s = new Shape('L', { p: [0, 0, 0, 100, 0, 0, 100, 100, 0] }, 2)
	assert.deepEqual([s.X[0], s.Y[0]], [0, -2])
	assert.ok(Math.abs(s.X[2] - 102) < 1e-9 && Math.abs(s.Y[2] - 100) < 1e-9)
	// the two directions of the same path end up either side of it
	const back = new Shape('R', { p: [100, 0, 0, 0, 0, 0] }, 2)
	assert.deepEqual([back.X[0], back.Y[0]], [100, 2])
})

test('Shape takes per-vertex offsets in decimetres', () => {
	const s = new Shape('o', { p: [0, 0, 0, 100, 0, 0, 200, 0, 0], o: [0, 20, -35] })
	assert.deepEqual(Array.from(s.Y), [0, -2, 3.5])
	assert.deepEqual(Array.from(s.X), [0, 100, 200])
})

test('profile can end at speed', () => {
	const p = profile(300, 25, 10, 1, 17, 12)
	assert.ok(!p.lin)
	const [d, v] = profileAt(p, 25)
	assert.equal(d, 300)
	assert.equal(v, 12)
	assert.ok(Math.abs(profileAt(p, 24.999)[1] - 12) < 0.01)
	assert.ok(Math.abs(profileAt(p, 24.999)[0] - 300) < 0.02)
})

test('quickest is the time of a full-acceleration run', () => {
	// 0 -> 10 m/s at 1 m/s² takes 10 s and 50 m; braking the same: 100 m in 20 s with no cruise
	assert.ok(Math.abs(quickest(100, 0, 0, 1, 20) - 20) < 1e-9)
	// with a cruise: 300 m, top speed 10: 10 s up, 10 s down, 200 m at 10 m/s
	assert.ok(Math.abs(quickest(300, 0, 0, 1, 10) - 40) < 1e-9)
})

test('drive never creeps: a short distance is driven briskly and the rest of the time is stood', () => {
	const o = { a: 1.2, vmax: 13.5, cruise: 9 }
	const parts = drive(40, 20, o)
	assert.equal(parts.length, 2)
	assert.ok(parts[0].prof && parts[1].stand)
	assert.ok(Math.abs(parts[0].T + parts[1].T - 20) < 1e-9)
	assert.ok(parts[0].prof.vc > 5, 'drives at a real pace')
	// it stood at a stop when the time began: stand first, then pull away
	const first = drive(40, 20, { ...o, standFirst: true })
	assert.ok(first[0].stand && first[1].prof)
	// barely moved: just stands
	assert.ok(drive(1, 10, o)[0].stand)
})

test('drive never exceeds the top speed, taking longer instead', () => {
	const o = { a: 1.2, vmax: 13.5, cruise: 9 }
	const [p] = drive(500, 10, o)
	assert.ok(p.T > 10)
	for (let t = 0; t <= p.T; t += 0.25) assert.ok(profileAt(p.prof, t)[1] <= 13.5 + 1e-6)
	assert.ok(Math.abs(profileAt(p.prof, p.T)[0] - 500) < 1e-6)
})

test('joinShapes runs from the end of one trip round to the start of the next', () => {
	// out east 100 m, then back west along a parallel line 20 m north
	const a = new Shape('a', { p: [0, 0, 0, 100, 0, 0] })
	const b = new Shape('b', { p: [100, 20, 0, 0, 20, 0] })
	const j = joinShapes(a, 60, b)
	assert.ok(j)
	assert.equal(j.base, b)
	// starts where the vehicle is (60 m along a, from the start of that segment), ends at b's end
	assert.deepEqual(j.at(0).slice(0, 2), [0, 0])
	assert.deepEqual(j.at(j.len).slice(0, 2), [0, 20])
	// the way round goes beyond the end of the line before coming back
	let far = 0
	for (let s = 0; s < j.len; s += 1) far = Math.max(far, j.at(s)[0])
	assert.ok(far > 100)
	// b's start sits at baseAt along the joined path
	const [x, y] = j.at(j.baseAt)
	assert.ok(Math.hypot(x - 100, y - 20) < 1e-6)
	assert.equal(joinShapes(a, 0, new Shape('c', { p: [900, 900, 0, 1000, 900, 0] })), null)
})

test('shapeTurns opens a right-angle corner to a bus turning circle and swings out before a right turn', () => {
	const q = shapeTurns([0, 0, 0, 60, 0, 0, 60, -60, 0])
	const pts = []
	for (let i = 0; i < q.length; i += 3) pts.push([q[i], q[i + 1]])
	// the corner is cut: nothing passes within 2 m of the sharp corner
	assert.ok(pts.every(([x, y]) => Math.hypot(x - 60, y) > 2))
	// out to the left (north) before turning right (south)
	assert.ok(Math.max(...pts.filter(([x]) => x < 55).map(([, y]) => y)) > 0.8)
	// and still ends where it ended
	assert.deepEqual(pts[pts.length - 1], [60, -60])
})

test('drive brakes harder, continuously, when it came up too fast to stop at the usual rate', () => {
	const parts = drive(10, 8, { a: 1.2, vmax: 13.5, cruise: 9, v0: 13, v1: 0 })
	const run = parts[0]
	assert.ok(!run.stand)
	assert.ok(Math.abs(run.T - 20 / 13) < 1e-9)
	// starts at its speed, slows steadily, ends at rest at the distance
	assert.ok(Math.abs(profileAt(run.prof, 0.001)[1] - 13) < 0.05)
	let last = Infinity
	for (let t = 0; t <= run.T; t += run.T / 20) {
		const [, v] = profileAt(run.prof, t)
		assert.ok(v <= last + 1e-9 && v >= -1e-9)
		last = v
	}
	assert.equal(profileAt(run.prof, run.T)[0], 10)
	assert.ok(parts[1].stand && Math.abs(parts[0].T + parts[1].T - 8) < 1e-9)
})

test('shapeTurns leaves the tip of a spur where it is', () => {
	const out = shapeTurns([0, 0, 0, 200, 0, 0, 200, -3, 0, 0, -3, 0], 12, 2.0)
	let maxX = -Infinity
	for (let i = 0; i < out.length; i += 3) maxX = Math.max(maxX, out[i])
	assert.ok(maxX > 199, `reaches ${maxX}`)
})

test('drive brakes a moving vehicle with nowhere to go, rather than stopping it dead', () => {
	const parts = drive(0, 10, { a: 1.2, vmax: 13.5, cruise: 9, v0: 10, v1: 0 })
	assert.ok(!parts[0].stand && parts[0].D > 0)
	assert.ok(Math.abs(profileAt(parts[0].prof, 0.001)[1] - 10) < 0.05)
	assert.ok(parts[1].stand)
})

test('profile finds a run between two speeds well above rest', () => {
	const p = profile(60, 6, 12, 1.2, 13.5, 10)
	assert.ok(!p.lin)
	assert.ok(Math.abs(profileAt(p, 0)[1] - 12) < 1e-9)
	const [s, v] = profileAt(p, 6)
	assert.ok(Math.abs(s - 60) < 0.5 && Math.abs(v - 10) < 1e-9)
})

test('drive ends no faster than it can get to in the distance', () => {
	const parts = drive(40, 4, { a: 1.2, vmax: 13.5, cruise: 9, v0: 0, v1: 10 })
	const run = parts[parts.length - 1]
	assert.ok(!run.prof.lin)
	assert.ok(Math.abs(profileAt(run.prof, 0)[1]) < 1e-9)
	assert.ok(Math.abs(profileAt(run.prof, run.T)[0] - 40) < 0.5)
})

test('profile brakes harder rather than run past the distance', () => {
	const p = profile(60.29, 9.25, 13.14, 1.2, 13.5, 6.52)
	let last = 0
	for (let t = 0; t <= 9.25; t += 0.05) {
		const [s] = profileAt(p, t)
		assert.ok(s <= 60.29 + 0.5 && s >= last - 1e-9, `s ${s} at ${t}`)
		last = s
	}
	assert.ok(Math.abs(profileAt(p, 9.25)[1] - 6.52) < 1e-6)
})

test('profile never runs past its distance or backwards (random sweep)', () => {
	let seed = 7
	const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
	for (let k = 0; k < 20000; k++) {
		const v0 = rnd() * 13.5, v1 = rnd() < 0.5 ? 0 : rnd() * 13.5, T = 2 + rnd() * 20, D = 1 + rnd() * 250
		const p = profile(D, T, v0, 1.2, 13.5, v1)
		let last = 0
		for (let i = 0; i <= 40; i++) {
			const [s] = profileAt(p, (p.T * i) / 40)
			assert.ok(s <= D + 0.06 && s >= last - 0.06, JSON.stringify({ D, T, v0, v1, s, i }))
			last = s
		}
	}
})
