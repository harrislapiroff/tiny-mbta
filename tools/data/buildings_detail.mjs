// Detailed buildings from OpenStreetMap: building parts with their own heights, roof shapes, colours and materials
// (the State House dome, church spires, the towers' setbacks), and whole buildings with a roof shape or colours.
// The vector tiles the rest of the map comes from carry only footprints and heights.
//   node tools/data/buildings_detail.mjs [--input osm.json]
// Reads public/map/index.json, writes public/map/d_I_J.bin beside each region file and notes in index.json which
// blocks have detail (and how tall it reaches). The Overpass response is kept in .mapbuild/osm_detail.json; delete
// it to fetch afresh. Behind a proxy, Node's fetch needs NODE_USE_ENV_PROXY=1.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { project, unproject } from '../../src/config.js'
import { features } from './osm_detail.mjs'
import { encode } from '../../src/detail.js'
import { roofModel, roofHeight } from '../../src/roofs.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const MAP = join(ROOT, 'public', 'map')
const arg = (name) => {
	const i = process.argv.indexOf(name)
	return i > 0 ? process.argv[i + 1] : null
}
const index = JSON.parse(readFileSync(join(MAP, 'index.json'), 'utf8'))
const [X0, Y0, X1, Y1] = index.bounds
const BS = index.bs

// ---------------------------------------------------------------- fetch (once)
async function fetchOsm(file) {
	const [w, s] = unproject(X0, Y0), [e, n] = unproject(X1, Y1)
	const bb = [s, w, n, e].map((v) => v.toFixed(4)).join(',')
	const tagged = ['roof:shape', 'building:colour', 'roof:colour', 'building:material', 'roof:material']
		.flatMap((k) => [`way["building"]["${k}"];`, `relation["building"]["${k}"];`])
		.join('\n  ')
	// every part, the buildings they belong to (found through the nodes they share), and the tagged buildings
	const query = `[out:json][timeout:300][maxsize:268435456][bbox:${bb}];
(
  way["building:part"];
  relation["building:part"];
)->.p;
node(w.p)->.pn;
(
  .p;
  way(bn.pn)["building"];
  ${tagged}
);
out body geom qt;`
	for (let attempt = 1; ; attempt++) {
		console.log('overpass: fetching', bb, attempt > 1 ? `(attempt ${attempt})` : '')
		try {
			const res = await fetch('https://overpass-api.de/api/interpreter', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'tiny-mbta map build' },
				body: 'data=' + encodeURIComponent(query),
			})
			if (res.ok) {
				const text = await res.text()
				// a query that ran out of time or memory still answers 200, with a remark and whatever it had
				// (the response's own remark, not a building's remark=* tag)
				let j = null
				try {
					j = JSON.parse(text)
				} catch {}
				if (j && Array.isArray(j.elements) && !j.remark) {
					writeFileSync(file, text)
					return j
				}
			}
			console.warn('overpass:', res.status)
		} catch (e) {
			console.warn('overpass:', e.message)
		}
		if (attempt >= 5) throw new Error('Overpass did not answer')
		await new Promise((r) => setTimeout(r, 60000 * attempt))
	}
}

const cache = join(ROOT, '.mapbuild', 'osm_detail.json')
const input = arg('--input')
let osm
if (input) osm = JSON.parse(readFileSync(input, 'utf8'))
else if (existsSync(cache)) osm = JSON.parse(readFileSync(cache, 'utf8'))
else {
	mkdirSync(dirname(cache), { recursive: true })
	osm = await fetchOsm(cache)
}

// ---------------------------------------------------------------- sort into blocks
const inside = (r) => {
	let x = 0, y = 0
	for (const p of r) (x += p[0]), (y += p[1])
	x /= r.length
	y /= r.length
	return x > X0 && x < X1 && y > Y0 && y < Y1
}
const all = features(osm, project, inside)
const meta = new Map(index.blocks.map((b) => [`${b.i}_${b.j}`, b]))
const blocks = new Map() // "i_j" -> [{ f, cover }]
const add = (i, j, item) => {
	const k = `${i}_${j}`
	if (!meta.has(k)) return false
	if (!blocks.has(k)) blocks.set(k, [])
	blocks.get(k).push(item)
	return true
}
let dropped = 0
for (const f of all) {
	const bi = Math.floor((f.c[0] - X0) / BS), bj = Math.floor((f.c[1] - Y0) / BS)
	if (!add(bi, bj, { f, cover: false })) {
		dropped++
		continue
	}
	// the outline also goes to the neighbouring blocks it reaches, to hide their plain buildings under it
	let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
	for (const [x, y] of f.rings[0]) (x0 = Math.min(x0, x)), (y0 = Math.min(y0, y)), (x1 = Math.max(x1, x)), (y1 = Math.max(y1, y))
	for (let i = Math.floor((x0 - X0) / BS); i <= Math.floor((x1 - X0) / BS); i++)
		for (let j = Math.floor((y0 - Y0) / BS); j <= Math.floor((y1 - Y0) / BS); j++)
			if (i !== bi || j !== bj) add(i, j, { f: { ...f, rings: [f.rings[0]] }, cover: true })
}

// ---------------------------------------------------------------- write
for (const f of readdirSync(MAP)) if (/^d_.*\.bin$/.test(f)) unlinkSync(join(MAP, f))
for (const b of index.blocks) {
	delete b.d
	// (bp: a block's own bounds from stage3, kept wherever detail widened them, so a rerun starts from those)
	if (b.bp) (b.bb = b.bp), delete b.bp
}
const regions = new Map()
for (const [k, items] of blocks) {
	const [i, j] = k.split('_').map(Number)
	// full entries first, then the outlines from neighbours; groups as offsets within the block
	items.sort((a, b) => a.cover - b.cover || a.f.group - b.f.group)
	const firstOf = new Map()
	items.forEach(({ f, cover }, n) => {
		if (cover) return
		if (!firstOf.has(f.group)) firstOf.set(f.group, n)
		f.groupK = firstOf.get(f.group)
	})
	const m = meta.get(k)
	if (items.some((x) => !x.cover)) m.bp = m.bb.slice()
	// (blocks holding only outlines from their neighbours count too: their region's file must still be loaded)
	m.d = items.length
	for (const { f, cover } of items) {
		if (cover) continue
		for (const [x, y] of f.rings[0]) {
			m.bb[0] = Math.min(m.bb[0], Math.floor(x))
			m.bb[1] = Math.min(m.bb[1], Math.floor(y))
			m.bb[2] = Math.max(m.bb[2], Math.ceil(x))
			m.bb[3] = Math.max(m.bb[3], Math.ceil(y))
		}
		// (heights in storeys stop at the eaves: the roof goes on top, as tall as the mesher will make it)
		let roof = 0
		if (f.levelsOnly && f.shape) {
			const outer = f.rings[0]
			const model = f.shape !== 5 ? roofModel(outer, f.shape, f.dir, f.across) : null
			roof = f.roofH || roofHeight(f.shape, model, f.h + (f.h - f.mh), f.mh, outer, f.isPart)
		}
		// (no height of its own: the mesher gives it the plain building's under it, already counted, or 10 m)
		const h = f.h > 0 ? f.h : f.mh + 10
		m.bb[4] = Math.max(m.bb[4], Math.ceil(h + roof))
	}
	const r = m.r
	if (!regions.has(r)) regions.set(r, [])
	regions.get(r).push({ i, j, ox: X0 + i * BS, oy: Y0 + j * BS, items })
}
let total = 0, nParts = 0, nWhole = 0, nCover = 0
for (const [r, list] of regions) {
	list.sort((a, b) => a.i - b.i || a.j - b.j)
	const gz = gzipSync(encode(list), { level: 9 })
	writeFileSync(join(MAP, `d_${r}.bin`), gz)
	total += gz.length
	for (const b of list)
		for (const { f, cover } of b.items) cover ? nCover++ : f.isPart ? nParts++ : nWhole++
}
writeFileSync(join(MAP, 'index.json'), JSON.stringify(index))
console.log(`detail: ${nParts} parts, ${nWhole} whole buildings (${nCover} outlines shared with neighbouring blocks, ${dropped} outside) in ${regions.size} files, ${(total / 1024).toFixed(0)} KB`)
