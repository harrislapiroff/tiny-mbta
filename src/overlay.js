// Flat things drawn over the map on a 2D canvas: line routes (fading out as the real tracks become visible),
// tunnels as dashed x-ray lines, station names and train labels.
import { kindOf, busName } from './config.js'
import { plane } from './camera.js'

export class Overlay {
	constructor(canvas, trains) {
		this.c = canvas
		this.ctx = canvas.getContext('2d')
		this.trains = trains
		this.build()
	}
	build() {
		const T = this.trains
		this.routes = []
		const order = ['CR', 'Green', 'Blue', 'Orange', 'Red']
		const seen = new Set()
		for (const [rid, r] of Object.entries(T.routes)) {
			const pats = (r.patterns || []).filter((p) => p.typ === 1 && p.dir === 0)
			// runs of [x, y, z] points, above ground or in tunnel; turned into paths for each camera as needed
			const runs = []
			for (const p of pats) {
				const sh = T.shapes.get(p.shape)
				if (!sh || seen.has(sh.id)) continue
				seen.add(sh.id)
				let mode = null, prev = -1
				// thin the polyline: keep points that bend the line or change level
				const keep = [0]
				for (let i = 1; i < sh.n - 1; i++) {
					const a = keep[keep.length - 1]
					const ax = sh.X[a], ay = sh.Y[a], bx = sh.X[i + 1], by = sh.Y[i + 1]
					const L = Math.hypot(bx - ax, by - ay) || 1
					const dev = Math.abs((sh.X[i] - ax) * (by - ay) - (sh.Y[i] - ay) * (bx - ax)) / L
					if (dev > 2.5 || (sh.Z[i] < -1.5) !== (sh.Z[a] < -1.5)) keep.push(i)
				}
				keep.push(sh.n - 1)
				const pt = (i) => [sh.X[i], sh.Y[i], Math.max(0, sh.Z[i])]
				let run = null
				for (const i of keep) {
					const under = sh.Z[i] < -1.5
					if (mode !== under) {
						run = { under, pts: [pt(prev >= 0 ? prev : i)] }
						runs.push(run)
						mode = under
					}
					run.pts.push(pt(i))
					prev = i
				}
			}
			this.routes.push({ id: rid, kind: kindOf(rid), color: r.color, runs, paths: new Map() })
		}
		this.routes.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
		this.stations = T.stations
	}
	// A route's lines in the plane of a camera: { surface, tunnel } paths.
	paths(r, cam) {
		let p = r.paths.get(cam.key)
		if (!p) {
			p = { surface: new Path2D(), tunnel: new Path2D() }
			for (const run of r.runs) {
				const path = run.under ? p.tunnel : p.surface
				run.pts.forEach(([x, y, z], k) => path[k ? 'lineTo' : 'moveTo'](...plane(cam, x, y, z)))
			}
			r.paths.set(cam.key, p)
		}
		return p
	}
	resize(view) {
		if (this.c.width !== view.pw || this.c.height !== view.ph) {
			this.c.width = view.pw
			this.c.height = view.ph
		}
	}
	draw(view, screenTrains) {
		const ctx = this.ctx
		const dpr = view.dpr, sc = view.scale
		ctx.setTransform(1, 0, 0, 1, 0, 0)
		ctx.clearRect(0, 0, this.c.width, this.c.height)
		// route lines in plane coordinates: screen = middle + scale · flip · disp · (p − centre)
		const cam = view.cam, m = view.disp
		const A = m[0] * sc, B = -m[1] * sc, Cx = m[2] * sc, D = -m[3] * sc
		ctx.setTransform(dpr * A, dpr * B, dpr * Cx, dpr * D, dpr * (view.W / 2 - A * view.cu - Cx * view.cv), dpr * (view.H / 2 - B * view.cu - D * view.cv))
		ctx.lineCap = 'round'
		ctx.lineJoin = 'round'
		const far = Math.max(0, Math.min(1, (0.42 - sc) / 0.3))
		const night = view.night
		const b = this.trains.mapBounds
		if (b) {
			ctx.save()
			ctx.beginPath()
			const corners = [[b.X0 + 400, b.Y0 + 400], [b.X1 - 400, b.Y0 + 400], [b.X1 - 400, b.Y1 - 400], [b.X0 + 400, b.Y1 - 400]]
			corners.forEach(([x, y], k) => ctx[k ? 'lineTo' : 'moveTo'](...plane(cam, x, y)))
			ctx.closePath()
			ctx.clip()
		}
		if (far > 0.01) {
			ctx.globalAlpha = far * 0.95
			for (const r of this.routes) {
				const w = r.kind === 'CR' ? 2.2 : r.kind === 'Green' ? 2.8 : 3.4
				ctx.strokeStyle = night > 0.5 ? 'rgba(20,24,40,0.6)' : 'rgba(255,255,255,0.85)'
				const { surface } = this.paths(r, cam)
				ctx.lineWidth = (w + 2.5) / sc
				ctx.stroke(surface)
				ctx.strokeStyle = r.color
				ctx.lineWidth = w / sc
				ctx.stroke(surface)
			}
		}
		// tunnels: always, as a quiet dashed x-ray
		ctx.globalAlpha = 0.42 + far * 0.45
		ctx.setLineDash([6 / sc, 5 / sc])
		for (const r of this.routes) {
			if (r.kind === 'CR') continue
			ctx.strokeStyle = r.color
			ctx.lineWidth = (2.2 + far * 0.8) / sc
			ctx.stroke(this.paths(r, cam).tunnel)
		}
		ctx.setLineDash([])
		ctx.globalAlpha = 1
		if (b) ctx.restore()
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
		// far out, trains become pills on the line so they can still be seen and tapped
		const pill = Math.max(0, Math.min(1, (0.3 - sc) / 0.16))
		if (pill > 0.01) {
			ctx.lineCap = 'round'
			for (const t of screenTrains) {
				if (t.solo) {
					// buses and trolleys: a small dot, so hundreds of them don't bury the map
					const sel = this.trains.selected === t.rec.id
					ctx.globalAlpha = pill
					ctx.fillStyle = '#fff'
					ctx.beginPath()
					ctx.arc(t.sx, t.sy, sel ? 5 : 3.2, 0, Math.PI * 2)
					ctx.fill()
					ctx.fillStyle = this.trains.colors[t.rec.model]
					ctx.beginPath()
					ctx.arc(t.sx, t.sy, sel ? 3.6 : 2.2, 0, Math.PI * 2)
					ctx.fill()
					continue
				}
				let dx = t.ex - t.sx, dy = t.ey - t.sy
				const L = Math.hypot(dx, dy) || 1
				const len = Math.max(6, Math.min(16, L))
				dx = (dx / L) * len
				dy = (dy / L) * len
				const color = this.trains.colors[t.rec.kind]
				const sel = this.trains.selected === t.rec.id
				ctx.globalAlpha = pill * (t.ghost ? 0.85 : 1)
				ctx.strokeStyle = '#fff'
				ctx.lineWidth = sel ? 10 : 8.5
				ctx.beginPath()
				ctx.moveTo(t.sx, t.sy)
				ctx.lineTo(t.sx + dx, t.sy + dy)
				ctx.stroke()
				ctx.strokeStyle = color
				ctx.lineWidth = sel ? 7 : 5.5
				ctx.stroke()
				ctx.fillStyle = '#fff'
				ctx.beginPath()
				ctx.arc(t.sx, t.sy, 1.4, 0, Math.PI * 2)
				ctx.fill()
			}
			ctx.globalAlpha = 1
		}

		// stations
		const boxes = []
		const fits = (x0, y0, x1, y1) => {
			for (const b of boxes) if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return false
			boxes.push([x0, y0, x1, y1])
			return true
		}
		// trains first so their labels win
		const labelTrains = sc > 0.55
		const trainLabels = []
		for (const t of screenTrains) {
			const rec = t.rec
			const sel = this.trains.selected === rec.id
			// buses are labelled only close in, where there is room for them all
			if (!(rec.kind === 'Bus' ? sc > 1.3 : labelTrains) && !sel) continue
			const text = rec.kind === 'Bus' ? `${busName(rec.route)} · ${rec.headsign || ''}` : rec.kind === 'Mattapan' ? `Mattapan · ${rec.headsign || ''}` : rec.kind === 'CR' ? `${rec.tripName ? rec.tripName + ' · ' : ''}${rec.headsign || ''}` : rec.kind === 'Green' ? `${rec.route.slice(6)} · ${rec.headsign || ''}` : rec.headsign || rec.route
			if (!text) continue
			trainLabels.push({ t, text, sel })
		}
		ctx.font = '600 11px Figtree, system-ui, sans-serif'
		ctx.textBaseline = 'middle'
		for (const { t, text, sel } of trainLabels) {
			const x = t.sx, y = t.sy - 14 - Math.min(30, 4 * sc * 3)
			const w = ctx.measureText(text).width + 18
			if (x < -50 || x > view.W + 50 || y < -20 || y > view.H + 20) continue
			if (!sel && !fits(x - w / 2, y - 9, x + w / 2, y + 9)) continue
			const color = this.trains.colors[t.rec.model || t.rec.kind]
			ctx.globalAlpha = t.ghost && !sel ? 0.7 : 1
			ctx.fillStyle = 'rgba(255,255,255,0.94)'
			ctx.shadowColor = 'rgba(20,30,40,0.18)'
			ctx.shadowBlur = 4
			ctx.shadowOffsetY = 1
			roundRect(ctx, x - w / 2, y - 9, w, 18, 9)
			ctx.fill()
			ctx.shadowColor = 'transparent'
			ctx.fillStyle = color
			ctx.beginPath()
			ctx.arc(x - w / 2 + 9, y, 3.5, 0, Math.PI * 2)
			ctx.fill()
			ctx.fillStyle = '#222'
			ctx.fillText(text, x - w / 2 + 15, y + 0.5)
			if (sel) {
				ctx.strokeStyle = color
				ctx.lineWidth = 1.5
				roundRect(ctx, x - w / 2, y - 9, w, 18, 9)
				ctx.stroke()
			}
		}
		ctx.globalAlpha = 1
		// station names
		const showRapid = sc > 0.07, showCR = sc > 0.3
		if (showRapid) {
			ctx.font = '500 11px Figtree, system-ui, sans-serif'
			const list = this.stations.filter((s) => (s.rapid && showRapid) || (s.cr && showCR))
			for (const s of list) {
				const [x, y] = view.worldToScreen(s.x, s.y, 0)
				if (x < -80 || x > view.W + 80 || y < -20 || y > view.H + 20) continue
				const big = s.rapid
				const r = big ? 3.2 : 2.6
				const w = ctx.measureText(s.name).width
				const tx = x + r + 4
				if (!fits(x - r - 1, y - 7, tx + w + 2, y + 7)) continue
				ctx.fillStyle = '#fff'
				ctx.strokeStyle = night > 0.5 ? 'rgba(40,46,60,0.9)' : '#3b4a57'
				ctx.lineWidth = 1.6
				ctx.beginPath()
				ctx.arc(x, y, r, 0, Math.PI * 2)
				ctx.fill()
				ctx.stroke()
				ctx.lineWidth = 3
				ctx.strokeStyle = night > 0.5 ? 'rgba(14,18,32,0.75)' : 'rgba(255,255,255,0.88)'
				ctx.strokeText(s.name, tx, y + 0.5)
				ctx.fillStyle = night > 0.5 ? '#e8edf1' : '#2b3742'
				ctx.fillText(s.name, tx, y + 0.5)
			}
		}
	}
}
function roundRect(ctx, x, y, w, h, r) {
	ctx.beginPath()
	ctx.moveTo(x + r, y)
	ctx.arcTo(x + w, y, x + w, y + h, r)
	ctx.arcTo(x + w, y + h, x, y + h, r)
	ctx.arcTo(x, y + h, x, y, r)
	ctx.arcTo(x, y, x + w, y, r)
	ctx.closePath()
}
