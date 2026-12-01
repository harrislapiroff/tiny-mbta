// Shared helpers for the Node data tools: a polite MBTA API client and the map's road and rail lines.
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'

const API = 'https://api-v3.mbta.com'
const KEY = process.env.MBTA_API_KEY || ''
let last = 0
/** GET from the MBTA API, spaced to stay under the keyless limit (20 a minute). `cache` is a directory for raw responses. */
export async function api(path, cache) {
	const file = cache && `${cache}/${createHash('sha1').update(path).digest('hex').slice(0, 16)}.json`
	if (file && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'))
	const gap = (KEY ? 100 : 3500) - (Date.now() - last)
	if (gap > 0) await new Promise((r) => setTimeout(r, gap))
	last = Date.now()
	const res = await fetch(API + path, { headers: KEY ? { 'x-api-key': KEY } : {} })
	if (!res.ok) throw new Error(`${res.status} ${path}`)
	const text = await res.text()
	if (file) {
		mkdirSync(cache, { recursive: true })
		writeFileSync(file, text)
	}
	return JSON.parse(text)
}

/** Google encoded polyline → [[lon, lat], …] */
export function decodePolyline(s) {
	const out = []
	let i = 0, lat = 0, lon = 0
	const next = () => {
		let r = 0, shift = 0, b
		do {
			b = s.charCodeAt(i++) - 63
			r |= (b & 31) << shift
			shift += 5
		} while (b >= 32)
		return r & 1 ? ~(r >> 1) : r >> 1
	}
	while (i < s.length) {
		lat += next()
		lon += next()
		out.push([lon / 1e5, lat / 1e5])
	}
	return out
}

// ---- the map's line work, read back out of public/map (format: see stage3.py and src/mesher.worker.js) ----
const Q = 0.25
function reader(u8) {
	let o = 0
	const r = {
		u() {
			let v = 0, s = 1, b
			do {
				b = u8[o++]
				v += (b & 127) * s
				s *= 128
			} while (b & 128)
			return v
		},
		i() {
			const v = r.u()
			return v % 2 ? -(v + 1) / 2 : v / 2
		},
		b: () => u8[o++],
	}
	return r
}
function ring(r, cur) {
	const n = r.u()
	const a = new Float64Array(n * 2)
	for (let k = 0; k < n; k++) {
		cur[0] += r.i()
		cur[1] += r.i()
		a[k * 2] = cur[0] * Q
		a[k * 2 + 1] = cur[1] * Q
	}
	return a
}
/** Every line in the map as { cls, flags, pts: [[x, y, z], …] } in map metres. flags & 1 marks a bridge. */
export function mapLines(dir = 'public/map') {
	const idx = JSON.parse(readFileSync(`${dir}/index.json`, 'utf8'))
	const [X0, Y0] = idx.bounds
	const out = []
	for (const name of new Set(idx.blocks.map((b) => b.r))) {
		const r = reader(gunzipSync(readFileSync(`${dir}/${name}.bin`)))
		const nb = r.u()
		for (let b = 0; b < nb; b++) {
			const ox = X0 + r.u() * idx.bs, oy = Y0 + r.u() * idx.bs
			for (let g = r.u(); g > 0; g--) {
				r.u()
				const cur = [0, 0]
				for (let p = r.u(); p > 0; p--) for (let k = r.u(); k > 0; k--) ring(r, cur)
			}
			let cur = [0, 0]
			for (let l = r.u(); l > 0; l--) {
				const cls = r.b(), flags = r.b()
				const xy = ring(r, cur)
				const hasZ = r.b()
				const pts = []
				for (let k = 0; k < xy.length / 2; k++) pts.push([ox + xy[k * 2], oy + xy[k * 2 + 1], hasZ ? r.b() * 0.25 : 0])
				out.push({ cls, flags, pts })
			}
			cur = [0, 0]
			for (let k = r.u(); k > 0; k--) {
				r.u(), r.u(), r.b(), r.b()
				for (let q = r.u(); q > 0; q--) ring(r, cur)
			}
			for (let t = r.u(); t > 0; t--) r.i(), r.i(), r.b(), r.b()
		}
	}
	return { bounds: idx.bounds, lines: out }
}

/** A grid of line segments for nearest-segment queries. */
export class SegmentIndex {
	constructor(cell = 40) {
		this.cell = cell
		this.grid = new Map()
		this.n = 0
	}
	add(a, b, data) {
		const c = this.cell
		const seg = { a, b, data }
		for (let i = Math.floor(Math.min(a[0], b[0]) / c); i <= Math.floor(Math.max(a[0], b[0]) / c); i++)
			for (let j = Math.floor(Math.min(a[1], b[1]) / c); j <= Math.floor(Math.max(a[1], b[1]) / c); j++) {
				const k = i * 100003 + j
				if (!this.grid.has(k)) this.grid.set(k, [])
				this.grid.get(k).push(seg)
			}
		this.n++
	}
	/** Segments within r of (x, y) as { seg, d, t, px, py }, nearest first. */
	near(x, y, r) {
		const c = this.cell, out = [], seen = new Set()
		for (let i = Math.floor((x - r) / c); i <= Math.floor((x + r) / c); i++)
			for (let j = Math.floor((y - r) / c); j <= Math.floor((y + r) / c); j++)
				for (const seg of this.grid.get(i * 100003 + j) || []) {
					if (seen.has(seg)) continue
					seen.add(seg)
					const { a, b } = seg
					const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1
					const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / L2))
					const px = a[0] + dx * t, py = a[1] + dy * t
					const d = Math.hypot(x - px, y - py)
					if (d <= r) out.push({ seg, d, t, px, py })
				}
		return out.sort((p, q) => p.d - q.d)
	}
}

/** The tunnels stage2.py set aside (the map itself leaves them out): [[class, [[x, y], …]], …] */
export function tunnelLines(file = new URL('./tunnels.json', import.meta.url)) {
	return JSON.parse(readFileSync(file, 'utf8'))
}

/**
 * Tidy a run of sideways offsets sampled every `step` metres (NaN where nothing was found).
 * Short gaps carry on from their neighbours and long ones take `fallback`; a median removes momentary jumps
 * to a neighbouring track or lane; then nothing moves sideways faster than 1 in `slope`.
 */
export function smoothOffsets(o, step, fallback, slope = 9) {
	const N = o.length
	o = Float64Array.from(o)
	for (let k = 0; k < N; k++) {
		if (!Number.isNaN(o[k])) continue
		let j = k
		while (j < N && Number.isNaN(o[j])) j++
		const short = (j - k) * step < 120 && k > 0 && j < N
		for (let q = k; q < j; q++) o[q] = short ? o[k - 1] + ((o[j] - o[k - 1]) * (q - k + 1)) / (j - k + 1) : fallback
		k = j - 1
	}
	const med = Float64Array.from(o, (_, k) => {
		const w = Array.from(o.slice(Math.max(0, k - 4), Math.min(N, k + 5))).sort((a, b) => a - b)
		return w[w.length >> 1]
	})
	const max = step / slope
	for (let k = 1; k < N; k++) med[k] = Math.max(med[k - 1] - max, Math.min(med[k - 1] + max, med[k]))
	for (let k = N - 2; k >= 0; k--) med[k] = Math.max(med[k + 1] - max, Math.min(med[k + 1] + max, med[k]))
	return Float64Array.from(med, (_, k) => (med[Math.max(0, k - 1)] + med[k] + med[Math.min(N - 1, k + 1)]) / 3)
}
