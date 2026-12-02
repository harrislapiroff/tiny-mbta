// Drives both bus lengths along every bus route in public/buses.json, steered as the page steers them (Trains.steer),
// and lists the street corners (turns of 20 degrees or more) where a body leaves the roadway: where a corner of it is further from every mapped road's
// centre line than half that road's width. Nothing is changed; this is a report for whoever tunes shapeTurns.
//
//   node tools/data/check_buses.mjs [--all]      (--all lists every place, not just the worst 40)
import { readFileSync } from 'node:fs'
import { mapLines, SegmentIndex } from './mbta.mjs'
import { LINE_CLASSES, LINE_STYLE } from '../../src/config.js'
import { Shape, undelta } from '../../src/motion.js'
import { Trains } from '../../src/trains.js'
import { CAR } from '../../src/models.js'

const STEP = 1, SLACK = 0.4 // metres: how far along between checks, and how far over a kerb is let pass
const { bounds, lines } = mapLines()
const [X0, Y0, X1, Y1] = bounds
const roads = new SegmentIndex(40)
for (const l of lines) {
	const st = LINE_STYLE[LINE_CLASSES[l.cls]]
	if (st[4] !== 0 || !st[2]) continue
	for (let k = 1; k < l.pts.length; k++) roads.add(l.pts[k - 1], l.pts[k], { half: st[2] / 2 })
}
const onRoad = (x, y) => roads.near(x, y, 16).some((h) => h.d <= h.seg.data.half + SLACK)

const b = JSON.parse(readFileSync('public/buses.json', 'utf8'))
const T = Object.create(Trains.prototype)
// section lengths of the 60 ft bus, as the page's models have them
const SLf = CAR.SL.len / 2 - CAR.SL.joint, SLr = CAR.SL.len / 2 + CAR.SL.joint
T.meshes = { SLf: { model: { length: SLf } }, SLr: { model: { length: SLr } } }
const W = 2.55
const places = new Map() // "route x,y" -> { route, x, y, model, worst }
let checked = 0, hits = 0, corners = 0
for (const s of Object.values(b.shapes)) {
	const sh = new Shape('x', { route: s.route, p: undelta(s.d) })
	for (const model of ['Bus', 'SL']) {
		const rec = { model, shape: sh, solo: true, sDisp: CAR[model].len, kind: 'Bus' }
		for (let at = CAR[model].len; at < sh.len - CAR[model].len; at += STEP) {
			const [px, py, pz] = sh.at(at)
			if (px < X0 || px > X1 || py < Y0 || py > Y1 || pz < -1) {
				rec.rig = null
				continue
			}
			rec.sDisp = at
			T.steer(rec)
			// only corners: where the route turns by more than 20 degrees within 15 m either side (stations drawn as
			// areas and car parks' narrow aisles would otherwise fill the list)
			let turn = sh.at(at + 15)[3] - sh.at(at - 15)[3]
			turn = Math.abs(Math.atan2(Math.sin(turn), Math.cos(turn)))
			if (turn < (20 * Math.PI) / 180) continue
			// and on a street (8 m or more wide), not in a station or a car park
			if (!roads.near(px, py, 10).some((h) => h.seg.data.half >= 4 && h.d <= h.seg.data.half)) continue
			checked++
			for (const c of T.consist(rec)) {
				const ux = Math.cos(c.h), uy = Math.sin(c.h)
				// a section sits at its joint and reaches forward (sec 1) or back (sec -1); a whole bus is centred
				const f = c.sec === 1 ? [c.len, 0] : c.sec === -1 ? [0, -c.len] : [c.len / 2, -c.len / 2]
				for (const along of f)
					for (const side of [W / 2, -W / 2]) {
						const x = c.x + ux * along - uy * side, y = c.y + uy * along + ux * side
						corners++
						if (onRoad(x, y)) continue
						const key = `${s.route} ${Math.round(x / 25) * 25},${Math.round(y / 25) * 25}`
						const e = places.get(key) || { route: s.route, x: Math.round(x), y: Math.round(y), model, n: 0 }
						e.n++
						hits++
						places.set(key, e)
					}
			}
		}
	}
}
// the same place is usually found by several patterns of a route: count each place once per route
const list = [...places.values()].filter((e) => e.n >= 3).sort((p, q) => q.n - p.n)
console.log(`${checked} positions in street corners checked, ${hits} body corners off the road (${((100 * hits) / corners).toFixed(1)}% of ${corners} corner checks); ${list.length} places where a body leaves the road (a corner off it for 3+ checks)`)
for (const e of process.argv.includes('--all') ? list : list.slice(0, 40)) console.log(`  route ${e.route.padEnd(5)} at ${e.x}, ${e.y}  (${e.model}, ${e.n} corner checks)`)
