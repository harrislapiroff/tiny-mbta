// The camera: an orthographic view of the model from a compass heading, either tilted down at 45° or looking
// straight down (bird's-eye). Everything that turns world metres into the screen plane goes through here.
//
// World: x east, y north, z up (metres). For a camera facing `heading` (degrees clockwise from north):
//   a = along the screen's right, b = along the ground away from the viewer,
//   u = a (screen right), v = b·sin(elev) + z·cos(elev) (screen up), depth = b·cos(elev) − z·sin(elev).
// The tile cache, the trains and the overlay all draw in (u, v): "the plane".

export const TILT = 45 // degrees of elevation for the usual view
export const TOP = 90 // bird's-eye
export const STEP = 45 // rotation snaps to multiples of this many degrees

const rad = (d) => (d * Math.PI) / 180
export const wrap = (d) => ((d % 360) + 360) % 360
/** The shortest signed turn from heading a to heading b, in degrees (−180, 180]. */
export const turn = (a, b) => {
	const d = wrap(b - a)
	return d > 180 ? d - 360 : d
}

export function camera(heading = 0, elev = TILT) {
	heading = wrap(Math.round(heading * 1000) / 1000)
	const h = rad(heading), e = rad(elev)
	const c = Math.cos(h), s = Math.sin(h)
	const S = Math.sin(e), C = Math.abs(Math.cos(e)) < 1e-9 ? 0 : Math.cos(e)
	return {
		heading, elev, S, C,
		r: [c, -s], // screen right, on the ground
		f: [s, c], // away from the viewer, on the ground
		top: elev >= TOP - 1e-6,
		key: `${Math.round(heading * 10)}:${Math.round(elev)}`,
		// packed for shaders: right.x, right.y, sin(elev), cos(elev)
		u4: new Float32Array([c, -s, S, C]),
	}
}

/** World → plane (u, v). */
export function plane(cam, x, y, z = 0) {
	const a = x * cam.r[0] + y * cam.r[1], b = x * cam.f[0] + y * cam.f[1]
	return [a, b * cam.S + z * cam.C]
}
/** World → depth along the view ray (bigger is further away). */
export function depth(cam, x, y, z = 0) {
	return (x * cam.f[0] + y * cam.f[1]) * cam.C - z * cam.S
}
/** Plane → the ground point (z = 0) drawn there. */
export function ground(cam, u, v) {
	const a = u, b = v / cam.S
	return [a * cam.r[0] + b * cam.f[0], a * cam.r[1] + b * cam.f[1]]
}
/** World-space bounding box of the ground under a plane rectangle, raised by up to zmax (so it can be seen in it). */
export function footprint(cam, u0, u1, v0, v1, zmax = 0) {
	const b0 = (v0 - zmax * cam.C) / cam.S, b1 = v1 / cam.S
	const corners = []
	for (const a of [u0, u1])
		for (const b of [b0, b1]) corners.push([a * cam.r[0] + b * cam.f[0], a * cam.r[1] + b * cam.f[1]])
	const xs = corners.map((p) => p[0]), ys = corners.map((p) => p[1])
	return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys), corners }
}
/** Plane bounding box of a world box (x0, y0, x1, y1), with things up to zmax tall standing on it. */
export function planeBounds(cam, X0, Y0, X1, Y1, zmax = 0) {
	let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity
	for (const x of [X0, X1])
		for (const y of [Y0, Y1])
			for (const z of [0, zmax]) {
				const [u, v] = plane(cam, x, y, z)
				u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v)
			}
	return { u0, u1, v0, v1 }
}

/**
 * The 2×2 map that carries the plane of camera `from` onto the plane of a camera at heading/elevation `to`,
 * exactly for the ground. Used to show cached tiles while the camera turns or tilts, until tiles for the new
 * view are ready. Column-major [m00, m10, m01, m11], as WebGL's uniformMatrix2fv takes it.
 */
export function transition(from, toHeading, toElev) {
	const d = rad(turn(from.heading, toHeading))
	const c = Math.cos(d), s = Math.sin(d), S2 = Math.sin(rad(toElev))
	// diag(1, S2) · R(d) · diag(1, 1 / S1), where R takes (a, b) to the turned camera's (a', b')
	const k = 1 / from.S
	return [c, s * S2, -s * k, c * S2 * k]
}
export const IDENTITY = [1, 0, 0, 1]
export const apply = (m, x, y) => [m[0] * x + m[2] * y, m[1] * x + m[3] * y]
export function invert(m) {
	const det = m[0] * m[3] - m[2] * m[1] || 1e-9
	return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det]
}
