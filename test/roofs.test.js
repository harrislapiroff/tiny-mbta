import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { roofModel, roofF, roofPieces, wallTop, roofHeight, clipHalf, coverage, onion, signedArea, shapeCode, inRings } from '../src/roofs.js'
import { encode, decode } from '../src/detail.js'
import { parseColour, parseLength, parseDirection, readTags, features, simplifyRing } from '../tools/data/osm_detail.mjs'
import { project } from '../src/config.js'

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`)
// 10 m east–west by 6 m north–south, counter-clockwise
const RECT = [[0, 0], [10, 0], [10, 6], [0, 6]]
const circle = (r, n = 24) => Array.from({ length: n }, (_, k) => [r * Math.cos((k / n) * 2 * Math.PI), r * Math.sin((k / n) * 2 * Math.PI)])

// The pieces must tile the footprint, each one flat, and agree with roofF at every corner.
function checkPieces(model, ring) {
	const pieces = roofPieces(model, ring)
	let area = 0
	for (const p of pieces) {
		area += Math.abs(signedArea(p.pts))
		const [x0, y0, f0] = p.pts[0]
		for (const [x, y, f] of p.pts) {
			near(f, f0 + p.gx * (x - x0) + p.gy * (y - y0), 1e-6)
			near(f, roofF(model, x, y), 1e-6)
		}
	}
	near(area, Math.abs(signedArea(ring)), 1e-6)
	return pieces
}

test('clipHalf keeps the part of a ring on the negative side of a line', () => {
	const r = clipHalf(RECT, 1, 0, -4) // x <= 4
	near(Math.abs(signedArea(r)), 24)
	assert.equal(clipHalf(RECT, 1, 0, 20).length, 0)
})

test('a gabled roof rises from the long sides to a ridge along the middle', () => {
	const m = roofModel(RECT, 'gabled')
	near(m.span, 3)
	near(roofF(m, 5, 0), 0)
	near(roofF(m, 5, 6), 0)
	near(roofF(m, 5, 3), 1)
	near(roofF(m, 2, 1.5), 0.5)
	assert.equal(checkPieces(m, RECT).length, 2)
	// the gable end wall peaks at the ridge; the long walls stay at the eaves
	assert.deepEqual(wallTop(m, [10, 0], [10, 6]).map(([t, f]) => [+t.toFixed(6), +f.toFixed(6)]), [[0, 0], [0.5, 1], [1, 0]])
	assert.deepEqual(wallTop(m, [0, 0], [10, 0]).map(([, f]) => f), [0, 0])
})

test('roof:orientation=across turns the ridge; roof:direction sets it square to the slope', () => {
	const across = roofModel(RECT, 'gabled', null, true)
	near(roofF(across, 5, 0), 1)
	near(roofF(across, 0, 3), 0)
	const facing = roofModel(RECT, 'gabled', 90) // slopes face east and west: ridge north–south
	near(roofF(facing, 5, 1), 1)
	near(roofF(facing, 0, 3), 0)
})

test('hipped and half-hipped roofs', () => {
	const m = roofModel(RECT, 'hipped')
	near(roofF(m, 5, 3), 1)
	near(roofF(m, 0, 3), 0) // the hipped end comes down to the eaves
	near(roofF(m, 1.5, 3), 0.5)
	checkPieces(m, RECT)
	const half = roofModel(RECT, 'half-hipped')
	near(roofF(half, 0, 3), 0.5)
	checkPieces(half, RECT)
	const mansard = roofModel(RECT, 'mansard')
	checkPieces(mansard, RECT)
	near(roofF(mansard, 0.6, 3), 0.75)
})

test('pyramids and domes rise from the whole outline to a point over the middle', () => {
	const sq = [[0, 0], [8, 0], [8, 8], [0, 8]]
	const p = roofModel(sq, 'pyramidal')
	near(roofF(p, 4, 4), 1)
	near(roofF(p, 0, 4), 0)
	near(roofF(p, 2, 4), 0.5)
	assert.equal(checkPieces(p, sq).length, 4)
	const c = circle(10)
	const d = roofModel(c, 'dome')
	near(roofF(d, 0, 0), 1)
	near(roofF(d, c[3][0], c[3][1]), 0)
	// a hemisphere, near enough: half way out it is at sqrt(3)/2 of its height
	const r = 10 * Math.cos(Math.PI / 24)
	assert.ok(Math.abs(roofF(d, r / 2, 0) - Math.sqrt(0.75)) < 0.02)
	checkPieces(d, c)
	const H = roofHeight('dome', d, 40, 30, c, true)
	near(H, d.span)
})

test('a skillion slopes down the way roof:direction points', () => {
	const m = roofModel(RECT, 'skillion', 180)
	near(roofF(m, 5, 6), 1)
	near(roofF(m, 5, 0), 0)
	checkPieces(m, RECT)
	const tops = wallTop(m, [10, 0], [10, 6])
	near(tops[0][1], 0)
	near(tops[tops.length - 1][1], 1)
})

test('gambrel and round roofs bend; the walls follow the bends', () => {
	const g = roofModel(RECT, 'gambrel')
	checkPieces(g, RECT)
	assert.equal(wallTop(g, [10, 0], [10, 6]).length, 5)
	const r = roofModel(RECT, 'round')
	checkPieces(r, RECT)
	const end = wallTop(r, [10, 0], [10, 6])
	assert.ok(end.length > 8)
	for (const [t, f] of end) near(f, roofF(r, 10, 6 * t), 1e-9)
})

test('roofs fit footprints that are not rectangles', () => {
	const L = [[0, 0], [12, 0], [12, 5], [5, 5], [5, 10], [0, 10]]
	for (const s of ['gabled', 'hipped', 'pyramidal', 'skillion', 'gambrel', 'round', 'dome']) checkPieces(roofModel(L, s), L)
})

test('flat roofs and onions are not height fields', () => {
	assert.equal(roofModel(RECT, 'flat'), null)
	assert.equal(roofModel(RECT, 'onion'), null)
	const o = onion(circle(4), 30, 10)
	// normals point outwards and the top is at the apex
	for (const [x, y, z, nx, ny, nz] of o.verts) {
		assert.ok(z >= 30 - 1e-9 && z <= 40 + 1e-9)
		assert.ok(nx * x + ny * y >= -1e-9 || nz > 0.99)
	}
	assert.equal(shapeCode('onion'), 5)
	assert.equal(shapeCode('lean_to'), shapeCode('skillion'))
	assert.equal(shapeCode('something'), 0)
})

test('coverage measures how much of a footprint lies under others', () => {
	const under = (x, y) => inRings(x, y, [[[0, 0], [5, 0], [5, 6], [0, 6]]])
	const c = coverage([RECT], under)
	assert.ok(Math.abs(c - 0.5) < 0.1, String(c))
	near(coverage([RECT], () => true), 1)
})

test('tag values: colours, lengths, directions', () => {
	assert.deepEqual(parseColour('#aabbcc'), [0xaa, 0xbb, 0xcc])
	assert.deepEqual(parseColour('abc'), null)
	assert.deepEqual(parseColour('#abc'), [0xaa, 0xbb, 0xcc])
	assert.deepEqual(parseColour('Light Grey'), parseColour('lightgrey'))
	assert.ok(parseColour('red')[0] < 200) // toned down
	assert.ok(parseColour('light brown'))
	assert.equal(parseColour('rainbow'), null)
	near(parseLength('12'), 12)
	near(parseLength('12.5 m'), 12.5)
	near(parseLength('40 ft'), 12.192)
	near(parseLength("10'6\""), 3.2004)
	assert.ok(Number.isNaN(parseLength('tall')))
	assert.equal(parseDirection('SW'), 225)
	assert.equal(parseDirection('-90'), 270)
	assert.equal(parseDirection('up'), null)
	const t = readTags({ building: 'yes', 'building:levels': '3', 'roof:levels': '1', 'roof:shape': 'gabled' })
	assert.equal(t.levelsOnly, true)
	near(t.h, 9.6)
	near(t.roofH, 3)
	assert.equal(t.shape, 1)
})

test('simplifyRing drops points on straight edges only', () => {
	const r = [[0, 0], [5, 0.01], [10, 0], [10, 10], [0, 10]]
	assert.equal(simplifyRing(r, 0.1).length, 4)
	assert.equal(simplifyRing(r, 0.001).length, 5)
})

test('the fixture: parts replace their building, tagged buildings stay, and the file round-trips', () => {
	const osm = JSON.parse(readFileSync(new URL('./fixtures/osm_detail.json', import.meta.url), 'utf8'))
	const f = features(osm, project)
	const parts = f.filter((x) => x.isPart), whole = f.filter((x) => !x.isPart)
	assert.equal(parts.length, 7)
	assert.equal(whole.length, 7) // the two outlines with parts are gone
	// the dome takes its colour from roof:colour; the base part its material, and the building's colour
	const dome = parts.find((p) => p.shape === 4)
	assert.deepEqual(dome.roof, parseColour('gold', 0.6))
	const base = parts.find((p) => p.h === 20 && p.mh === 0)
	assert.equal(base.wallMat, 1)
	assert.deepEqual(base.wall, parseColour('red'))
	assert.equal(base.group, dome.group)
	// the multipolygon: an outer ring joined from two ways, and a courtyard
	const court = whole.find((w) => w.rings.length === 2)
	assert.ok(court && signedArea(court.rings[0]) > 0 && signedArea(court.rings[1]) < 0)
	near(signedArea(court.rings[0]), 900, 5)
	// encode relative to a block corner and back, to a decimetre
	const ox = -100, oy = 2000
	const items = f.map((x) => ({ f: { ...x, groupK: f.indexOf(f.find((y) => y.group === x.group)) }, cover: false }))
	const back = decode(encode([{ i: 3, j: 4, ox, oy, items }])).get('3_4')
	assert.equal(back.length, f.length)
	for (let k = 0; k < f.length; k++) {
		const a = f[k], b = back[k]
		assert.equal(b.shape, a.shape)
		near(b.h, a.h, 0.051)
		assert.deepEqual(b.wall, a.wall)
		assert.equal(b.rings.length, a.rings.length)
		near(b.rings[0][1][0], a.rings[0][1][0] - ox, 0.051)
		near(b.rings[0][1][1], a.rings[0][1][1] - oy, 0.051)
	}
	assert.equal(back[f.indexOf(dome)].group, f.indexOf(f.find((y) => y.group === dome.group)))
})
