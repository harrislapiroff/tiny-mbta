import { test } from 'node:test'
import assert from 'node:assert/strict'
import { project, unproject, LAT0, LON0, kindOf, busName, hex } from '../src/config.js'
import { sunElevation, skyState } from '../src/sky.js'

test('project puts the origin at the map centre, x east and y north', () => {
	const [x0, y0] = project(LON0, LAT0)
	assert.ok(Math.abs(x0) < 1e-6 && Math.abs(y0) < 1e-6)
	const [x, y] = project(LON0 + 0.01, LAT0 + 0.01)
	assert.ok(x > 0 && y > 0)
	// a hundredth of a degree of longitude at this latitude is about 823 m
	assert.ok(Math.abs(x - 823) < 3, String(x))
})

test('unproject inverts project', () => {
	for (const [lon, lat] of [[-71.0605, 42.3555], [-71.4, 42.1], [-70.9, 42.6]]) {
		const [lon2, lat2] = unproject(...project(lon, lat))
		assert.ok(Math.abs(lon - lon2) < 1e-9 && Math.abs(lat - lat2) < 1e-9)
	}
})

test('kindOf groups routes into line families', () => {
	assert.equal(kindOf('Red'), 'Red')
	assert.equal(kindOf('Green-E'), 'Green')
	assert.equal(kindOf('CR-Fitchburg'), 'CR')
	assert.equal(kindOf('Mattapan'), 'Mattapan')
	assert.equal(kindOf('66'), 'Bus')
	assert.equal(kindOf('741'), 'Bus')
	assert.equal(kindOf(undefined), undefined)
})

test('busName gives Silver Line routes their names', () => {
	assert.equal(busName('741'), 'SL1')
	assert.equal(busName('66'), '66')
})

test('hex parses colours to 0–1 channels', () => {
	assert.deepEqual(hex('#ff0080'), [1, 0, 128 / 255])
})

test('sunElevation matches Boston at the solstices', () => {
	// solar noon on 21 June is about 16:45 UTC, with the sun near 71° up; on 21 December about 24°
	assert.ok(Math.abs(sunElevation(Date.UTC(2025, 5, 21, 16, 45), 42.36, -71.06) - 71.1) < 0.5)
	assert.ok(Math.abs(sunElevation(Date.UTC(2025, 11, 21, 16, 42), 42.36, -71.06) - 24.2) < 0.5)
	assert.ok(sunElevation(Date.UTC(2025, 5, 21, 5, 0), 42.36, -71.06) < -15)
})

test('skyState runs from day to night', () => {
	const noon = skyState(Date.UTC(2025, 5, 21, 16, 45), null)
	assert.equal(noon.night, 0)
	assert.deepEqual(noon.tint, [1, 1, 1])
	const midnight = skyState(Date.UTC(2025, 5, 21, 5, 0), null)
	assert.equal(midnight.night, 1)
	assert.ok(midnight.tint.every((c) => c < 0.6))
	assert.equal(skyState(0, 'night').night, 1)
	assert.equal(skyState(0, 'day').night, 0)
})
