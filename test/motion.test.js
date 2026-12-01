import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Shape, undelta, profile, profileAt, bearingToHeading, turnToward } from '../src/motion.js'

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
