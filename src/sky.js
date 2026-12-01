// Sun elevation (degrees) for a time and place, good to a fraction of a degree.
export function sunElevation(ms, lat, lon) {
	const rad = Math.PI / 180
	const d = ms / 86400000 + 2440587.5 - 2451545.0
	const g = (357.529 + 0.98560028 * d) * rad
	const q = 280.459 + 0.98564736 * d
	const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad
	const e = (23.439 - 0.00000036 * d) * rad
	const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L))
	const dec = Math.asin(Math.sin(e) * Math.sin(L))
	const gmst = (18.697374558 + 24.06570982441908 * d) % 24
	const ha = (gmst * 15 + lon) * rad - ra
	return Math.asin(Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(ha)) / rad
}

// How dark it is (0 day … 1 night) and the colour the map is multiplied by.
const forced = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('sky')
export function skyState(ms, q = forced) {
	const el = sunElevation(ms, 42.36, -71.06)
	let night = q ? { night: 1, dusk: 0.5, day: 0 }[q] ?? 0 : Math.max(0, Math.min(1, (-el + 1) / 7))
	const dusk = q === 'dusk' ? 1 : Math.max(0, 1 - Math.abs(el - 1) / 7) * (1 - night * 0.6)
	const day = [1, 1, 1]
	const nightTint = [0.34, 0.38, 0.52]
	const duskTint = [1.0, 0.86, 0.74]
	const tint = day.map((c, i) => {
		const t = c * (1 - night) + nightTint[i] * night
		return t * (1 - dusk * 0.35) + duskTint[i] * t * dusk * 0.35
	})
	return { night, tint, el }
}
