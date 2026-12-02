// Flat things drawn over the map on a 2D canvas: line routes (fading out as the real tracks become visible),
// tunnels as dashed x-ray lines, station names and train labels, the road ahead of the followed vehicle, and the
// fog drawn across a cut.
import { kindOf, busName } from './config.js'
import { plane } from './camera.js'

export class Overlay {
	constructor(canvas, trains) {
		this.c = canvas
		this.ctx = canvas.getContext('2d')
		this.trains = trains
		this.followed = null // the vehicle the camera follows (set by main.js)
		this.peek = true // paint the road ahead of it
		this.peekA = 0 // the ribbon's fade, in and out with the selection
		this.peekRec = null
		this.badgeA = 1 // the followed vehicle's badge, which fades away close in
		this.t = performance.now()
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
		const now = performance.now()
		const dt = Math.min(0.1, (now - this.t) / 1000)
		this.t = now
		const marks = this.drawPeek(view, dt)
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
		for (const [x, y, r, color, a] of marks) {
			ctx.globalAlpha = a
			ctx.fillStyle = '#fff'
			ctx.strokeStyle = color
			ctx.lineWidth = Math.max(1.5, r * 0.45)
			ctx.beginPath()
			ctx.arc(x, y, r, 0, Math.PI * 2)
			ctx.fill()
			ctx.stroke()
		}
		ctx.globalAlpha = 1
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
		// close in, the followed vehicle is plain to see in the middle of the screen: its badge fades away
		const close = this.followed != null && sc > 2.2
		this.badgeA += ((close ? 0 : 1) - this.badgeA) * (1 - Math.exp(-dt * 6))
		for (const { t, text, sel } of trainLabels) {
			const x = t.sx, y = t.sy - 14 - Math.min(30, 4 * sc * 3)
			const w = ctx.measureText(text).width + 18
			if (x < -50 || x > view.W + 50 || y < -20 || y > view.H + 20) continue
			const dir = this.heading(view, t.rec)
			// (room for the fan too, which reaches up to 6 px beyond the pill on the side it points to)
			const F = 6
			const fx0 = dir && dir[0] < -0.3 ? F : 0, fx1 = dir && dir[0] > 0.3 ? F : 0, fy0 = dir && dir[1] < -0.3 ? F : 0, fy1 = dir && dir[1] > 0.3 ? F : 0
			// (a label faded away takes no room from the others)
			const fade = t.rec.id === this.followed ? this.badgeA : 1
			if (fade < 0.02) continue
			if (!sel && !fits(x - w / 2 - fx0, y - 9 - fy0, x + w / 2 + fx1, y + 9 + fy1)) continue
			const color = this.trains.colors[t.rec.model || t.rec.kind]
			ctx.globalAlpha = (t.ghost && !sel ? 0.7 : 1) * fade
			if (dir) fan(ctx, x, y, w, dir, color)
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
		this.drawStations(view, fits)
		// fog across a cut (see View.cut)
		const fog = view.fogAlpha(now)
		if (fog > 0) {
			ctx.setTransform(1, 0, 0, 1, 0, 0)
			ctx.globalAlpha = fog
			ctx.fillStyle = `rgb(${view.fog.map((c) => Math.round(c * 255)).join(',')})`
			ctx.fillRect(0, 0, this.c.width, this.c.height)
			ctx.globalAlpha = 1
		}
	}
	drawStations(view, fits) {
		const ctx = this.ctx
		const sc = view.scale, night = view.night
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
	// The way a vehicle is going, as a unit vector on screen, or null.
	heading(view, rec) {
		let x, y, z, h
		if (rec.free) {
			if (rec.fx === undefined) return null
			;[x, y, z, h] = [rec.fx, rec.fy, 0, rec.fh]
		} else if (rec.shape && rec.sDisp !== undefined) {
			// along the track, averaged over a car length so dense vertices don't make it twitch
			;[x, y, z, h] = rec.shape.pose(rec.sDisp, 12)
		} else return null
		z = Math.max(0, z)
		const [ax, ay] = view.worldToScreen(x, y, z)
		const [bx, by] = view.worldToScreen(x + Math.cos(h), y + Math.sin(h), z)
		const L = Math.hypot(bx - ax, by - ay)
		return L > 1e-6 ? [(bx - ax) / L, (by - ay) / L] : null
	}
	// The next 400 m of the followed vehicle's route, painted on the street as a translucent ribbon, with a mark
	// at each stop along it. It is drawn in the plane like the route lines, but at the track's own depth, so in a
	// tunnel it leads on from the x-rayed train. Returns the stop marks, to be drawn on top in screen space:
	// [x, y, radius, colour, alpha].
	drawPeek(view, dt) {
		const T = this.trains
		const rec = this.peek && this.followed != null ? T.vehicles.get(this.followed) : null
		const ok = rec && rec.shape && !rec.free && rec.sDisp !== undefined
		// a new vehicle fades in from nothing; on deselection the last one fades out where it was
		if (ok && rec !== this.peekRec) {
			this.peekRec = rec
			this.peekA = 0
		}
		this.peekA = Math.max(0, Math.min(1, this.peekA + (ok ? dt : -dt) * 3.5))
		const r = this.peekRec
		if (this.peekA <= 0 || !r || !r.shape || r.free || r.sDisp === undefined) return []
		const sh = r.shape, s0 = r.sDisp, s1 = Math.min(sh.len, s0 + 400)
		if (s1 - s0 < 5) return []
		// sample every 3 m, then smooth (the ends stay put) so the published path's kinks round off
		const n = Math.max(2, Math.ceil((s1 - s0) / 3) + 1)
		let P = []
		for (let i = 0; i < n; i++) P.push(sh.at(s0 + ((s1 - s0) * i) / (n - 1)))
		for (let pass = 0; pass < 2; pass++) {
			const Q = P.map((p) => [...p])
			for (let i = 1; i < n - 1; i++) {
				const k = Math.min(4, i, n - 1 - i)
				let x = 0, y = 0, z = 0
				for (let j = i - k; j <= i + k; j++) {
					x += P[j][0]
					y += P[j][1]
					z += P[j][2]
				}
				Q[i] = [x / (2 * k + 1), y / (2 * k + 1), z / (2 * k + 1)]
			}
			P = Q
		}
		const cam = view.cam, sc = view.scale
		const pts = P.map(([x, y, z]) => plane(cam, x, y, z))
		const color = T.colors[r.model || r.kind]
		// narrow far out, about a lane wide close in
		const px = Math.max(3, Math.min(10, 1.5 + 3 * sc))
		// drawn solid on a layer of its own, then laid over the map translucent (a translucent stroke would show
		// darker where its edge and its fill overlap)
		const L = (this.layer ??= document.createElement('canvas'))
		if (L.width !== this.c.width || L.height !== this.c.height) {
			L.width = this.c.width
			L.height = this.c.height
		}
		const g = L.getContext('2d')
		g.setTransform(1, 0, 0, 1, 0, 0)
		g.clearRect(0, 0, L.width, L.height)
		g.setTransform(this.ctx.getTransform())
		g.lineJoin = 'round'
		const stroke = (i0, i1, w, style, cap) => {
			g.lineWidth = w / sc
			g.strokeStyle = style
			g.lineCap = cap
			g.beginPath()
			for (let i = i0; i <= i1; i++) g[i > i0 ? 'lineTo' : 'moveTo'](...pts[i])
			g.stroke()
		}
		// a darker edge, so even the yellow of the buses holds its own on pale ground
		stroke(0, n - 1, px + 2, shade(color, 0.62), 'round')
		stroke(0, n - 1, px, color, 'round')
		// the last quarter fades out, rubbed away piece by piece
		g.globalCompositeOperation = 'destination-out'
		const tail = Math.floor(n * 0.75), steps = 10
		for (let k = 0; k < steps; k++) {
			const i0 = tail + Math.floor(((n - 1 - tail) * k) / steps), i1 = tail + Math.floor(((n - 1 - tail) * (k + 1)) / steps)
			g.globalAlpha = (k + 0.5) / steps
			if (i1 > i0) stroke(i0, i1, px + 6, '#000', k === steps - 1 ? 'round' : 'butt')
		}
		g.globalAlpha = 1
		g.globalCompositeOperation = 'source-over'
		const ctx = this.ctx
		ctx.save()
		ctx.setTransform(1, 0, 0, 1, 0, 0)
		ctx.globalAlpha = this.peekA * 0.55
		ctx.drawImage(L, 0, 0)
		ctx.restore()
		// stops along the stretch (a bus's are learned with its predictions: see Trains.pollSelected)
		const marks = []
		const seen = new Set()
		for (const id of [r.stopId, ...(r.preds || []).map((p) => p.stop)]) {
			if (!id || seen.has(id)) continue
			seen.add(id)
			const s = T.stopS(sh, id, s0)
			if (s === undefined || s < s0 + 3 || s > s1) continue
			const [x, y, z] = sh.at(s)
			const [sx, sy] = view.worldToScreen(x, y, z)
			const fade = Math.min(1, 1.25 - (s - s0) / 400 / 0.8)
			marks.push([sx, sy, Math.max(2.5, px * 0.42), color, this.peekA * Math.max(0.25, fade)])
		}
		return marks
	}
}
// A small blunt fan on the edge of a label pill (centred at x, y, w wide, 18 high), pointing along dir.
function fan(ctx, x, y, w, [dx, dy], color) {
	// on the rounded end it points out of, where the edge faces that way; heading up or down the screen, it
	// slides along the flat top or bottom instead of jumping from end to end
	const cx = x + (w / 2 - 9) * Math.max(-1, Math.min(1, dx * 4))
	const fx = cx + dx * 5, fy = y + dy * 5
	const ang = Math.atan2(dy, dx)
	ctx.beginPath()
	ctx.moveTo(fx, fy)
	ctx.arc(fx, fy, 10, ang - 0.55, ang + 0.55)
	ctx.closePath()
	ctx.fillStyle = color
	ctx.strokeStyle = 'rgba(255,255,255,0.94)'
	ctx.lineWidth = 2
	ctx.lineJoin = 'round'
	ctx.stroke()
	ctx.fill()
}
// A hex colour darkened by factor k.
function shade(hex, k) {
	const n = parseInt(hex.slice(1), 16)
	return `rgb(${Math.round(((n >> 16) & 255) * k)},${Math.round(((n >> 8) & 255) * k)},${Math.round((n & 255) * k)})`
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
