// Which track does each direction run on?  Adds lateral offsets to the rail shapes in public/transit.json.
//
//   node tools/data/tracks.mjs
//
// The MBTA publishes one path per line, shared by both directions, so trains drawn on it meet head-on.
// This lays each shape over the map's own rail lines (OpenStreetMap maps every track), finds the pair of
// tracks the line runs on, and records how far to the right of the published path the right-hand track is.
// Where the map has no track to follow (tunnels), trains keep a standard distance right of the path.
// The result is an `o` array per shape: decimetres to the right of travel at each vertex of `p`.
// Vertices are added to `p` where the offset changes between existing ones. Safe to run again.
import { readFileSync, writeFileSync } from 'node:fs'
import { mapLines, SegmentIndex } from './mbta.mjs'
import { LINE_CLASSES, kindOf } from '../../src/config.js'

const STEP = 10 // metres between samples
const DEFAULT = 2.0 // half the usual spacing of a pair of tracks
const REACH = 11 // how far from the published path a track may be
const FILE = process.argv[2] || 'public/transit.json'

const { lines } = mapLines()
const index = { rail: new SegmentIndex(40), subway: new SegmentIndex(40), light_rail: new SegmentIndex(40) }
for (const l of lines) {
	const idx = index[LINE_CLASSES[l.cls]]
	if (idx) for (let k = 1; k < l.pts.length; k++) idx.add(l.pts[k - 1], l.pts[k])
}
index.any = new SegmentIndex(40)
for (const l of lines) if (index[LINE_CLASSES[l.cls]]) for (let k = 1; k < l.pts.length; k++) index.any.add(l.pts[k - 1], l.pts[k])
const CLASS = { Red: 'subway', Orange: 'subway', Blue: 'subway', Green: 'light_rail', Mattapan: 'light_rail', CR: 'rail' }

// Tracks running our way near a point, as distances to the right of travel (negative: to the left).
function tracksAt(idx, x, y, hx, hy) {
	const hl = Math.hypot(hx, hy) || 1
	const out = []
	for (const c of idx.near(x, y, REACH)) {
		const s = c.seg, sx = s.b[0] - s.a[0], sy = s.b[1] - s.a[1], sl = Math.hypot(sx, sy) || 1
		if (Math.abs(hx * sx + hy * sy) / (hl * sl) < 0.95) continue
		const lat = ((c.px - x) * hy - (c.py - y) * hx) / hl
		if (!out.some((o) => Math.abs(o - lat) < 1.5)) out.push(lat)
	}
	return out
}
// The line's own pair is the two tracks nearest its path; each direction takes the right-hand one.
// Reversing the direction flips every sign, so the two directions always choose different tracks of the pair.
function choose(tracks) {
	if (!tracks.length) return NaN
	const pair = tracks.sort((a, b) => Math.abs(a) - Math.abs(b)).slice(0, 2)
	// "two tracks" more than a few metres apart are different lines side by side: keep to the near one
	if (pair.length === 2 && Math.abs(pair[0] - pair[1]) > 7) return pair[0]
	return Math.max(...pair)
}

const t = JSON.parse(readFileSync(FILE, 'utf8'))
let before = 0, after = 0
const report = {}
for (const [sid, sh] of Object.entries(t.shapes)) {
	const kind = sh.route ? kindOf(sh.route) : 'unassigned'
	const idx = index[CLASS[kind] || 'any']
	const p = sh.p, n = p.length / 3
	before += n
	// samples: every original vertex, and points every STEP metres between them
	const S = []
	for (let i = 0; i < n; i++) {
		const a = [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]
		S.push({ x: a[0], y: a[1], z: a[2], orig: true })
		if (i === n - 1) break
		const b = [p[i * 3 + 3], p[i * 3 + 4], p[i * 3 + 5]]
		const L = Math.hypot(b[0] - a[0], b[1] - a[1]), m = Math.floor(L / STEP)
		for (let q = 1; q < m; q++) {
			const f = q / m
			S.push({ x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f, z: a[2] + (b[2] - a[2]) * f })
		}
	}
	const N = S.length
	const o = new Float64Array(N)
	let found = 0
	for (let k = 0; k < N; k++) {
		const a = S[Math.max(0, k - 1)], b = S[Math.min(N - 1, k + 1)]
		// tunnels aren't in the map; whatever is near them on the surface is some other line
		const c = !idx || S[k].z < -1.5 ? NaN : choose(tracksAt(idx, S[k].x, S[k].y, b.x - a.x, b.y - a.y))
		o[k] = c
		if (!Number.isNaN(c)) found++
	}
	// short gaps (a junction, a missing bit of track) carry on from their neighbours; long ones use the default
	for (let k = 0; k < N; k++) {
		if (!Number.isNaN(o[k])) continue
		let j = k
		while (j < N && Number.isNaN(o[j])) j++
		const short = (j - k) * STEP < 120 && k > 0 && j < N
		for (let q = k; q < j; q++) o[q] = short ? o[k - 1] + ((o[j] - o[k - 1]) * (q - k + 1)) / (j - k + 1) : DEFAULT
		k = j - 1
	}
	// a median takes out momentary jumps to a neighbouring track; then nothing moves sideways faster than a turnout
	const med = Float64Array.from(o, (_, k) => {
		const w = Array.from(o.slice(Math.max(0, k - 4), Math.min(N, k + 5))).sort((a, b) => a - b)
		return w[w.length >> 1]
	})
	const maxStep = STEP / 9
	for (let k = 1; k < N; k++) med[k] = Math.max(med[k - 1] - maxStep, Math.min(med[k - 1] + maxStep, med[k]))
	for (let k = N - 2; k >= 0; k--) med[k] = Math.max(med[k + 1] - maxStep, Math.min(med[k + 1] + maxStep, med[k]))
	const sm = Float64Array.from(med, (_, k) => (med[Math.max(0, k - 1)] + med[k] + med[Math.min(N - 1, k + 1)]) / 3)
	// keep the original vertices, plus samples wherever the offset can't be interpolated between them
	const keep = S.map((s) => !!s.orig)
	const stack = []
	let lastKept = 0
	for (let k = 1; k < N; k++) if (keep[k]) (stack.push([lastKept, k]), (lastKept = k))
	while (stack.length) {
		const [i, j] = stack.pop()
		let worst = 0, at = -1
		for (let k = i + 1; k < j; k++) {
			const d = Math.abs(sm[k] - (sm[i] + ((sm[j] - sm[i]) * (k - i)) / (j - i)))
			if (d > worst) (worst = d), (at = k)
		}
		if (worst > 0.3) {
			keep[at] = true
			stack.push([i, at], [at, j])
		}
	}
	sh.p = []
	sh.o = []
	S.forEach((s, k) => {
		if (!keep[k]) return
		sh.p.push(+s.x.toFixed(1), +s.y.toFixed(1), +s.z.toFixed(1))
		sh.o.push(Math.round(sm[k] * 10))
	})
	after += sh.o.length
	const r = (report[kind] ||= { shapes: 0, samples: 0, onTrack: 0 })
	r.shapes++
	r.samples += N
	r.onTrack += found
}
writeFileSync(FILE, JSON.stringify(t))
for (const [k, r] of Object.entries(report)) console.log(`${k}: ${r.shapes} shapes, ${Math.round((100 * r.onTrack) / r.samples)}% of their length matched to a mapped track`)
console.log(`${before} → ${after} vertices; wrote ${FILE}`)
