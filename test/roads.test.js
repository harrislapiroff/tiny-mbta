import { test } from 'node:test'
import assert from 'node:assert/strict'
import { junctions } from '../src/mesher.worker.js'
import { LINE_CLASSES } from '../src/config.js'

const line = (name, pts, flags = 0) => ({ cls: LINE_CLASSES.indexOf(name), flags, pts: Float32Array.from(pts.flatMap(([x, y, z = 0]) => [x, y, z])) })

test('roads that cross without sharing a vertex still form a junction', () => {
	const blk = { lines: [line('primary', [[0, 100], [200, 100]]), line('secondary', [[100, 0], [100, 200]])] }
	const j = junctions(blk)
	// each road gains a vertex at the crossing, and stops its markings short of the other
	assert.deepEqual(Array.from(blk.lines[0].pts.slice(3, 6)), [100, 100, 0])
	assert.deepEqual(Array.from(blk.lines[1].pts.slice(3, 6)), [100, 100, 0])
	assert.equal(j.get(0).length, 1)
	assert.equal(j.get(0)[0].d, 100)
	assert.ok(j.get(0)[0].xw && j.get(1)[0].xw)
	// the wider the road crossed, the further back the stop line
	assert.ok(j.get(1)[0].sb > j.get(0)[0].sb)
})

test('a side street breaks the lines of a main road but earns it no crosswalk', () => {
	const blk = { lines: [line('primary', [[0, 0], [200, 0]]), line('minor', [[100, 0], [100, 80]])] }
	const j = junctions(blk)
	assert.equal(j.get(0)[0].xw, false)
	assert.equal(j.get(0)[0].d, 100)
	// the side street itself stops and gives way to the main road
	assert.equal(j.get(1)[0].xw, true)
})

test('side streets meeting each other, bridges overhead and a road carrying on are not junctions', () => {
	assert.equal(junctions({ lines: [line('minor', [[0, 0], [100, 0]]), line('minor', [[50, -50], [50, 50]])] }).size, 0)
	assert.equal(junctions({ lines: [line('primary', [[0, 0], [100, 0]]), line('primary', [[50, -50, 6], [50, 50, 6]], 1)] }).size, 0)
	assert.equal(junctions({ lines: [line('primary', [[0, 0], [100, 0]]), line('primary', [[100, 0], [200, 5]])] }).size, 0)
})

test('the two sides of a divided road find each other', () => {
	// eastbound to the south, westbound 10 m north of it: each has the other on its left
	const blk = { lines: [line('primary', [[0, 0], [300, 0]], 8), line('primary', [[300, 10], [0, 10]], 8), line('primary', [[0, 200], [300, 200]], 8), line('primary', [[0, 20], [300, 20]])] }
	junctions(blk)
	assert.deepEqual(Array.from(blk.median.get(0)), [5])
	assert.deepEqual(Array.from(blk.median.get(1)), [5])
	// a one-way street on its own, and a two-way street however close, are not
	assert.equal(blk.median.has(2), false)
	assert.equal(blk.median.has(3), false)
})

test('a footpath crossing a road makes a crosswalk; a pavement running alongside does not', () => {
	const blk = {
		lines: [
			line('secondary', [[0, 0], [200, 0]]),
			line('footway', [[80, -20], [80, 20]]), // straight across
			line('footway', [[80.5, -20], [81, 20]]), // the same crossing, mapped in a second piece
			line('footway', [[0, 7], [200, 7.5]]), // the pavement
			line('footway', [[150, -20, 6], [150, 20, 6]], 1), // a footbridge overhead
		],
	}
	const j = junctions(blk)
	assert.equal(blk.crossings, 1)
	assert.deepEqual(j.get(0), [{ d: 80, sb: 2.7, xw: true, real: true }])
	// the road gained a vertex there, so the lines can stop either side
	assert.deepEqual(Array.from(blk.lines[0].pts.slice(3, 6)), [80, 0, 0])
})

test('junctions near mapped crossings get no made-up crosswalk', () => {
	const roads = [line('primary', [[0, 100], [200, 100]]), line('secondary', [[100, 0], [100, 200]])]
	const far = junctions({ lines: [...roads] })
	assert.equal(far.get(0)[0].xw, true)
	const near = junctions({ lines: [line('primary', [[0, 100], [200, 100]]), line('secondary', [[100, 0], [100, 200]]), line('footway', [[88, 80], [88, 120]])] })
	const atJunction = near.get(0).find((j) => !j.real), mapped = near.get(0).find((j) => j.real)
	assert.equal(atJunction.xw, false)
	assert.equal(mapped.d, 88)
})
