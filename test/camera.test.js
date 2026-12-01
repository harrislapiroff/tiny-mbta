import { test } from 'node:test'
import assert from 'node:assert/strict'
import { camera, plane, depth, ground, footprint, planeBounds, transition, apply, invert, turn, wrap, TILT, TOP } from '../src/camera.js'
import { S, Cc } from '../src/config.js'

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`)

test('the default camera is the original north-facing 45° view', () => {
	const cam = camera()
	for (const [x, y, z] of [[10, 20, 0], [-300, 45, 12], [0, -7, -4]]) {
		const [u, v] = plane(cam, x, y, z)
		near(u, x)
		near(v, y * S + z * Cc)
		near(depth(cam, x, y, z), y * Cc - z * S)
	}
})

test('screen right and "away" follow the heading', () => {
	// facing east: east is away from the viewer, south is to the right
	const east = camera(90)
	const [u1, v1] = plane(east, 100, 0)
	near(u1, 0, 1e-9)
	assert.ok(v1 > 0)
	const [u2] = plane(east, 0, -100)
	assert.ok(u2 > 99)
	// facing south: north is towards the viewer (down the screen)
	assert.ok(plane(camera(180), 0, 100)[1] < 0)
})

test('ground inverts plane on the ground, for any camera', () => {
	for (const h of [0, 45, 90, 135, 180, 225, 270, 315, 17.5])
		for (const e of [TILT, TOP]) {
			const cam = camera(h, e)
			const [x, y] = ground(cam, ...plane(cam, 123.4, -567.8))
			near(x, 123.4, 1e-6)
			near(y, -567.8, 1e-6)
		}
})

test('bird’s-eye: height does not move a point, and higher is nearer', () => {
	const cam = camera(0, TOP)
	assert.ok(cam.top)
	assert.deepEqual(plane(cam, 5, 6, 0), plane(cam, 5, 6, 80))
	assert.ok(depth(cam, 5, 6, 80) < depth(cam, 5, 6, 0))
})

test('cameras have distinct cache keys', () => {
	const keys = new Set()
	for (const h of [0, 45, 90, 135, 180, 225, 270, 315]) for (const e of [TILT, TOP]) keys.add(camera(h, e).key)
	assert.equal(keys.size, 16)
	assert.equal(camera(360).key, camera(0).key)
	assert.equal(camera(-45).key, camera(315).key)
})

test('turn and wrap take the short way round', () => {
	near(turn(350, 10), 20)
	near(turn(10, 350), -20)
	near(turn(0, 180), 180)
	near(wrap(-90), 270)
	near(wrap(720 + 45), 45)
})

test('transition carries one camera’s plane onto another’s, exactly on the ground', () => {
	for (const [h0, e0, h1, e1] of [[0, TILT, 45, TILT], [90, TILT, 0, TOP], [315, TOP, 45, TILT], [180, TILT, 180, TOP]]) {
		const a = camera(h0, e0), b = camera(h1, e1)
		const m = transition(a, h1, e1)
		for (const [x, y] of [[0, 0], [250, -40], [-1200, 900]]) {
			const [u, v] = apply(m, ...plane(a, x, y))
			const [u2, v2] = plane(b, x, y)
			near(u, u2, 1e-6)
			near(v, v2, 1e-6)
		}
		const mi = invert(m)
		const [p, q] = apply(mi, ...apply(m, 3, 4))
		near(p, 3, 1e-9)
		near(q, 4, 1e-9)
	}
	assert.deepEqual(transition(camera(45), 45, TILT).map((x) => Math.round(x * 1e9) / 1e9 + 0), [1, 0, 0, 1])
})

test('footprint covers every ground point seen in a plane rectangle', () => {
	const cam = camera(135)
	const fp = footprint(cam, -100, 100, -50, 50, 30)
	for (let i = 0; i <= 10; i++)
		for (let j = 0; j <= 10; j++) {
			const u = -100 + 20 * i, v = -50 + 10 * j
			const [x, y] = ground(cam, u, v)
			assert.ok(x >= fp.x0 - 1e-6 && x <= fp.x1 + 1e-6 && y >= fp.y0 - 1e-6 && y <= fp.y1 + 1e-6)
		}
	// a 30 m tower standing south of the rectangle's bottom edge still reaches into it
	const [bx, by] = ground(cam, 0, -50 - 30 * cam.C + 1)
	assert.ok(bx >= fp.x0 && bx <= fp.x1 && by >= fp.y0 && by <= fp.y1)
})

test('planeBounds contains the projected corners of the box', () => {
	const cam = camera(45)
	const pb = planeBounds(cam, -1000, -2000, 3000, 500, 100)
	for (const [x, y] of [[-1000, -2000], [3000, 500], [-1000, 500], [3000, -2000]]) {
		const [u, v] = plane(cam, x, y, 50)
		assert.ok(u >= pb.u0 && u <= pb.u1 && v >= pb.v0 && v <= pb.v1)
	}
})
