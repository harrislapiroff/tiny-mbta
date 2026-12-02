// The panel: home, attribution and train pages, with a small 3D preview of the selected train.
import { transitCar, coach, cabCar, locomotive, bus, pcc } from './models.js'
import { SUN, busName, SILVER_LINE } from './config.js'
import { PARAMS } from './trains.js'

const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const STATUS = { STOPPED_AT: 'Stopped at', INCOMING_AT: 'Arriving at', IN_TRANSIT_TO: 'Heading to' }
const OCC = {
	EMPTY: 'Empty', MANY_SEATS_AVAILABLE: 'Many seats', FEW_SEATS_AVAILABLE: 'Few seats', STANDING_ROOM_ONLY: 'Standing room',
	CRUSHED_STANDING_ROOM_ONLY: 'Very crowded', FULL: 'Full', NOT_ACCEPTING_PASSENGERS: 'Not boarding',
}
const CHIP_NAME = { Red: 'Red', Orange: 'Orange', Blue: 'Blue', Green: 'Green', Mattapan: 'Mattapan', CR: 'Commuter Rail', Bus: 'Bus' }
const CHIP_TITLE = { Red: 'a Red Line train', Orange: 'an Orange Line train', Blue: 'a Blue Line train', Green: 'a Green Line train', Mattapan: 'a Mattapan trolley', CR: 'a Commuter Rail train', Bus: 'a bus' }
const LINE_NAME = { Red: 'Red Line', Orange: 'Orange Line', Blue: 'Blue Line', Green: 'Green Line' }
const FLEET = { Red: 'Red Line car', Orange: 'CRRC Orange Line car', Blue: 'Siemens Blue Line car', Green: 'Light rail vehicles', CR: 'Bi-level coaches', Mattapan: 'PCC streetcar', Bus: '40 ft bus', SL: '60 ft articulated bus' }

export class UI {
	constructor(trains, view) {
		this.trains = trains
		this.view = view
		this.hud = $('hud')
		$('attribution-open').onclick = () => this.show('attribution')
		$('attribution-back').onclick = () => this.show('home')
		$('panel-back').onclick = () => this.trains.select(null)
		$('panel-follow').onclick = () => this.setFollow(!this.following)
		$('panel-toggle').onclick = () => this.collapse(!this.hud.classList.contains('collapsed'))
		$('panel-close').onclick = () => this.collapse(true)
		// one chip per line: a live count, and a button that visits that line's trains in turn
		this.chips = {}
		for (const [kind, name] of Object.entries(CHIP_NAME)) {
			const b = document.createElement('button')
			b.type = 'button'
			b.className = 'chip'
			b.disabled = true
			b.innerHTML = `<i style="background:${trains.colors[kind]}"></i>${name} <b>0</b>`
			b.onclick = () => this.visit(kind)
			$('counts').append(b)
			this.chips[kind] = { b, n: b.querySelector('b'), name, count: -1 }
		}
		$('buses-toggle').onclick = () => {
			const on = !trains.showBuses
			trains.setBuses(on)
			try {
				localStorage.setItem('tiny-mbta:buses', on ? '1' : '0')
			} catch {}
		}
		trains.listeners.add(() => this.refresh())
		this.preview = new Preview($('train-preview'))
		setInterval(() => this.refresh(true), 1000)
		view.unfollow = () => this.setFollow(false)
	}
	collapse(c) {
		this.hud.classList.toggle('collapsed', c)
		$('panel-toggle').hidden = !c
	}
	show(page) {
		this.hud.dataset.view = page
		for (const p of ['home', 'attribution', 'train']) $(`${p}-page`).inert = p !== page
	}
	// Select the next train of a line (in a stable order), so repeated presses tour the whole line.
	visit(kind) {
		const T = this.trains
		const ids = [...T.vehicles.values()].filter((r) => r.kind === kind && r.missing < 3 && (r.shape || r.free) && !r.off).map((r) => r.id).sort()
		if (!ids.length) return
		T.select(ids[(ids.indexOf(T.selected) + 1) % ids.length])
		this.setFollow(true)
	}
	setFollow(on) {
		this.following = on
		$('panel-follow').setAttribute('aria-pressed', on ? 'true' : 'false')
		$('panel-follow').title = on ? 'Stop following' : 'Follow'
		const T = this.trains
		if (on) {
			this.view.follow = () => {
				const r = T.vehicles.get(T.selected)
				const p = r && T.position(r)
				if (!p) return null
				let [x, y, z] = p
				const v = this.view
				// look ahead: hold the vehicle back from the middle, so more of the road ahead is in view (the point is
				// taken along its route, so the view turns only as the vehicle gets round a corner)
				const L = Math.min(150, (0.18 * Math.min(v.W, v.H)) / v.scale)
				if (r.shape && r.sDisp !== undefined) [x, y] = r.shape.at(Math.min(r.shape.len, r.sDisp + L))
				else if (r.free && r.fh !== undefined) (x += Math.cos(r.fh) * L), (y += Math.sin(r.fh) * L)
				// keep the train in the part of the screen the panel doesn't cover
				const box = this.hud.getBoundingClientRect()
				let du = 0, dv = 0
				if (!this.hud.classList.contains('collapsed')) {
					if (box.top > v.H * 0.3) dv = (v.H - box.top) / 2
					else if (box.right < v.W * 0.5) du = -box.right / 2
				}
				return [x, y, z, -du, -dv]
			}
		} else this.view.follow = null
	}
	refresh(tick) {
		const T = this.trains
		// home: live counts
		// buses beyond the edge of the model aren't drawn, so they aren't counted either
		const counts = { Red: 0, Orange: 0, Blue: 0, Green: 0, Mattapan: 0, CR: 0, Bus: 0 }
		for (const r of T.vehicles.values()) if (r.missing < 3 && counts[r.kind] !== undefined && !(r.solo && r.off)) counts[r.kind]++
		for (const [k, n] of Object.entries(counts)) {
			const c = this.chips[k]
			if (c.count === n) continue
			c.count = n
			c.n.textContent = n
			c.b.disabled = !n
			c.b.title = n ? `Show ${CHIP_TITLE[k]}` : ''
		}
		$('buses-toggle').textContent = T.showBuses ? 'Hide buses' : 'Show buses'
		const st = T.status
		// "live" only while reports keep arriving
		const stale = st.ok && !st.snapshot && Date.now() - st.last > 45000
		$('feed').textContent = st.snapshot ? 'Showing a saved snapshot' : stale ? `Paused · updated ${ago(st.last)}` : st.ok ? `Live · updated ${ago(st.last)}` : st.error ? `Reconnecting… (${st.error})` : 'Connecting…'
		$('feed').classList.toggle('bad', !st.ok && !!st.error)

		const rec = T.vehicles.get(T.selected)
		if (!rec) {
			if (this.hud.dataset.view === 'train') {
				this.show('home')
				this.setFollow(false)
			}
			this.preview.set(null)
			return
		}
		if (this.hud.dataset.view !== 'train') {
			this.show('train')
			this.collapse(false)
		}
		const isCR = rec.kind === 'CR'
		const route = T.routes[rec.route]
		const isBus = rec.kind === 'Bus'
		$('train-title').textContent = isBus ? (SILVER_LINE[rec.route] ? `Silver Line ${busName(rec.route)}` : `Bus ${rec.route}`) : rec.kind === 'Mattapan' ? 'Mattapan Trolley' : isCR ? `${route?.name?.replace(' Line', '') || 'Commuter Rail'} ${rec.tripName || ''}`.trim() : rec.kind === 'Green' ? `Green Line ${rec.route.slice(6)}` : LINE_NAME[rec.kind]
		$('train-title').style.setProperty('--c', T.colors[rec.model || rec.kind])
		this.preview.set(rec.kind, T.colors[rec.model || rec.kind], isCR ? (rec.dir === 0 ? 'loco' : 'cab') : rec.model || rec.kind)
		const dest = rec.headsign || route?.dest?.[rec.dir] || ''
		const dirName = route?.dirs?.[rec.dir] || ''
		$('train-dest').innerHTML = `<span class="to">${dirName ? esc(dirName) + ' to' : 'To'}</span>${esc(dest || '—')}`
		// status line
		const stop = T.stopName(rec.stopId)
		$('train-status').textContent = stop ? `${STATUS[rec.status] || 'Near'} ${stop}` : ''
		// upcoming stops
		const now = T.now()
		const up = (rec.preds || []).filter((p) => (rec.status === 'STOPPED_AT' ? p.seq > rec.seq : p.seq >= rec.seq) && (p.arr || p.dep) && (p.arr || p.dep) > now - 30000).slice(0, isCR ? 6 : 5)
		$('train-next').innerHTML = up.length
			? up
					.map((p) => {
						const t = p.arr || p.dep
						const m = Math.round((t - now) / 60000)
						const when = m <= 0 ? 'Now' : m < 60 ? `${m} min` : new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
						return `<li><span>${esc(T.stopName(p.stop) || p.stop)}</span><b>${when}</b></li>`
					})
					.join('')
			: `<li class="none">No predictions right now</li>`
		// details
		// the speed the train reported if it gave one; otherwise the drawn speed, which can briefly overshoot while catching up
		const mph = Math.round((rec.speed ?? Math.min(rec.vDisp || 0, PARAMS[rec.kind].vmax)) * 2.23694)
		const cars = rec.carriages.map((c) => c.label).filter(Boolean)
		const occ = rec.carriages.map((c) => c.occupancy_status).find((o) => o && o !== 'NO_DATA_AVAILABLE') || rec.occupancy
		const rows = [
			[rec.solo ? 'Vehicle' : 'Train', isBus ? (rec.label ? `Bus ${rec.label}` : '—') : rec.kind === 'Green' ? `Branch ${rec.route.slice(6)}` : isCR ? [rec.tripName && `Train ${rec.tripName}`, rec.label && `${isLoco(rec.label) ? 'Locomotive' : 'Car'} ${rec.label}`].filter(Boolean).join(' · ') || '—' : rec.label ? `Car ${rec.label}` : '—'],
			['Cars', cars.length ? ((cars.length > 4 || rec.kind === 'Green') && !isCR ? `${cars.length} · ${cars.join(' ')}` : `${cars.length}`) : '—'],
			['Equipment', FLEET[rec.model || rec.kind]],
			['Speed', rec.status === 'STOPPED_AT' || mph < 1 ? 'Stopped' : `${mph} mph`],
		]
		if (rec.solo) rows.splice(1, 1) // one vehicle: no car list
		if (occ && OCC[occ]) rows.push(['Crowding', OCC[occ]])
		if (rec.shape && rec.shape.at(rec.sDisp)[2] < -1.5) rows.push(['Where', 'In a tunnel'])
		$('train-details').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')
		$('train-updated').textContent = `Position ${ago(rec.updated - T.skew)}`
	}
}
const isLoco = (l) => /^(10\d\d|11\d\d|20[0-4]\d)$/.test(l)
function ago(t) {
	const s = Math.max(0, Math.round((Date.now() - t) / 1000))
	if (s < 5) return 'just now'
	if (s < 60) return `${s} s ago`
	return `${Math.round(s / 60)} min ago`
}

// A turntable view of one car, drawn into its own little canvas.
class Preview {
	constructor(canvas) {
		this.c = canvas
		this.gl = canvas.getContext('webgl2', { antialias: true, alpha: true, premultipliedAlpha: true })
		this.models = {}
		this.t0 = performance.now()
		const gl = this.gl
		if (!gl) return
		const vs = `#version 300 es
in vec3 aPos; in vec3 aN; in vec3 aCol; uniform mat4 uM; out vec3 vN; out vec3 vCol;
void main(){ vN = mat3(uM) * aN; vCol = aCol; gl_Position = vec4((uM * vec4(aPos, 1.0)).xyz * vec3(1.0, 1.0, -0.02), 1.0); }`
		const fs = `#version 300 es
precision highp float; in vec3 vN; in vec3 vCol; out vec4 o; uniform vec3 uL;
void main(){ vec3 n = normalize(vN); float d = max(dot(n, uL), 0.0); o = vec4(vCol * (0.62 + 0.55 * d) + 0.04 * max(n.y, 0.0), 1.0); }`
		const mk = (t, s) => {
			const x = gl.createShader(t)
			gl.shaderSource(x, s)
			gl.compileShader(x)
			return x
		}
		const p = gl.createProgram()
		gl.attachShader(p, mk(gl.VERTEX_SHADER, vs))
		gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs))
		gl.linkProgram(p)
		this.p = p
		this.uM = gl.getUniformLocation(p, 'uM')
		this.uL = gl.getUniformLocation(p, 'uL')
		this.loop = this.loop.bind(this)
	}
	set(kind, color, model) {
		const key = model ? `${model}` : null
		if (key === this.key) return
		this.key = key
		if (!key || !this.gl) {
			this.mesh = null
			return
		}
		const gl = this.gl
		if (!this.models[key]) {
			const m = model === 'loco' ? locomotive(color) : model === 'cab' ? cabCar(color) : model === 'coach' ? coach(color) : model === 'Bus' ? bus(color) : model === 'SL' ? bus(color, 18.3, true) : model === 'Mattapan' ? pcc() : transitCar(model, color)
			const vao = gl.createVertexArray()
			gl.bindVertexArray(vao)
			const vb = gl.createBuffer()
			gl.bindBuffer(gl.ARRAY_BUFFER, vb)
			gl.bufferData(gl.ARRAY_BUFFER, m.v, gl.STATIC_DRAW)
			const loc = (n) => gl.getAttribLocation(this.p, n)
			gl.enableVertexAttribArray(loc('aPos'))
			gl.vertexAttribPointer(loc('aPos'), 3, gl.FLOAT, false, 40, 0)
			gl.enableVertexAttribArray(loc('aN'))
			gl.vertexAttribPointer(loc('aN'), 3, gl.FLOAT, false, 40, 12)
			gl.enableVertexAttribArray(loc('aCol'))
			gl.vertexAttribPointer(loc('aCol'), 3, gl.FLOAT, false, 40, 24)
			const ib = gl.createBuffer()
			gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib)
			gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, m.i, gl.STATIC_DRAW)
			gl.bindVertexArray(null)
			this.models[key] = { vao, n: m.i.length, len: m.length, h: m.height }
		}
		this.mesh = this.models[key]
		if (!this.running) {
			this.running = true
			requestAnimationFrame(this.loop)
		}
	}
	loop(now) {
		if (!this.mesh) {
			this.running = false
			return
		}
		requestAnimationFrame(this.loop)
		const c = this.c, gl = this.gl
		const dpr = Math.min(2, devicePixelRatio || 1)
		const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr)
		if (!w || !h) return
		if (c.width !== w || c.height !== h) {
			c.width = w
			c.height = h
		}
		gl.viewport(0, 0, w, h)
		gl.clearColor(0, 0, 0, 0)
		gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
		gl.enable(gl.DEPTH_TEST)
		gl.enable(gl.CULL_FACE)
		gl.useProgram(this.p)
		const a = ((now - this.t0) / 1000) * 0.45 + 0.6
		const el = 0.42
		// rotate about z by a, tilt by el, scale to fit
		const s = 1.75 / (this.mesh.len * 1.02)
		const ca = Math.cos(a), sa = Math.sin(a), ce = Math.cos(el), se = Math.sin(el)
		const asp = w / h
		// world -> view: rz(a) then rx(-(90-el))
		const R = [
			[ca, -sa, 0],
			[sa * se, ca * se, ce],
			[sa * ce * -1, -ca * ce, se],
		]
		const sx = s / asp, sy = s
		const zc = this.mesh.h / 2
		const M = new Float32Array([
			R[0][0] * sx, R[1][0] * sy, R[2][0], 0,
			R[0][1] * sx, R[1][1] * sy, R[2][1], 0,
			R[0][2] * sx, R[1][2] * sy, R[2][2], 0,
			-zc * R[0][2] * sx, -zc * R[1][2] * sy - 0.06, -zc * R[2][2], 1,
		])
		gl.uniformMatrix4fv(this.uM, false, M)
		const L = [SUN[0] * ca + SUN[1] * sa, 0.5, 0.75]
		const l = Math.hypot(...L)
		gl.uniform3f(this.uL, L[0] / l, L[1] / l, L[2] / l)
		gl.bindVertexArray(this.mesh.vao)
		gl.cullFace(gl.BACK)
		gl.frontFace(gl.CCW)
		gl.drawElements(gl.TRIANGLES, this.mesh.n, gl.UNSIGNED_SHORT, 0)
	}
}
