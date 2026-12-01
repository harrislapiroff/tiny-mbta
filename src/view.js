// Camera state and gestures: drag to pan (with inertia), wheel / pinch / double-tap to zoom.
import { S, Cc, MAX_SCALE } from './config.js'

export class View {
	constructor(canvas) {
		this.canvas = canvas
		this.cu = 0
		this.cv = 0
		this.scale = 1
		this.dpr = 1
		this.W = 1
		this.H = 1
		this.minScale = 0.02
		this.vel = [0, 0]
		this.zoomAnim = null
		this.dirty = true
	}
	setBounds(b) {
		this.b = b // {X0,Y0,X1,Y1}
	}
	resize() {
		const r = this.canvas.getBoundingClientRect()
		this.W = Math.max(1, r.width)
		this.H = Math.max(1, r.height)
		const mobile = matchMedia('(pointer: coarse)').matches
		this.dpr = Math.min(window.devicePixelRatio || 1, mobile ? 3 : 2, this.dprCap || 3)
		this.pw = Math.round(this.W * this.dpr)
		this.ph = Math.round(this.H * this.dpr)
		if (this.canvas.width !== this.pw || this.canvas.height !== this.ph) {
			this.canvas.width = this.pw
			this.canvas.height = this.ph
		}
		this.updateMin()
		this.clamp()
		this.dirty = true
	}
	// The whole model fits the screen at the furthest zoom, like Tiny SFO's overview.
	updateMin() {
		if (!this.b) return
		const w = this.b.X1 - this.b.X0, h = (this.b.Y1 - this.b.Y0) * S
		this.minScale = 0.94 * Math.min(this.W / w, this.H / h)
	}
	clamp() {
		this.scale = Math.min(MAX_SCALE, Math.max(this.minScale, this.scale))
		if (!this.b) return
		const u0 = this.b.X0, u1 = this.b.X1, v0 = this.b.Y0 * S, v1 = this.b.Y1 * S
		const hu = this.W / 2 / this.scale, hv = this.H / 2 / this.scale
		// keep the model on screen; when it is smaller than the screen, centre it
		const cl = (x, a, b) => Math.min(b, Math.max(a, x))
		const mu = hu * 0.8, mv = hv * 0.8
		this.cu = 2 * hu >= u1 - u0 ? (u0 + u1) / 2 : cl(this.cu, u0 + hu - mu, u1 - hu + mu)
		this.cv = 2 * hv >= v1 - v0 ? (v0 + v1) / 2 : cl(this.cv, v0 + hv - mv, v1 - hv + mv)
	}
	// screen (CSS px) <-> plane (u, v)
	toPlane(x, y) {
		return [this.cu + (x - this.W / 2) / this.scale, this.cv - (y - this.H / 2) / this.scale]
	}
	toScreen(u, v) {
		return [(u - this.cu) * this.scale + this.W / 2, -(v - this.cv) * this.scale + this.H / 2]
	}
	worldToScreen(x, y, z = 0) {
		return this.toScreen(x, y * S + z * Cc)
	}
	zoomAt(x, y, factor) {
		this.touched = performance.now()
		const [pu, pv] = this.toPlane(x, y)
		this.scale = Math.min(MAX_SCALE, Math.max(this.minScale, this.scale * factor))
		const [qu, qv] = this.toPlane(x, y)
		this.cu += pu - qu
		this.cv += pv - qv
		this.clamp()
		this.dirty = true
	}
	animateTo(cu, cv, scale, ms = 900) {
		this.zoomAnim = { from: [this.cu, this.cv, Math.log(this.scale)], to: [cu, cv, Math.log(Math.min(MAX_SCALE, Math.max(this.minScale, scale)))], t0: performance.now(), ms }
		this.vel = [0, 0]
	}
	step(now, dt) {
		if (this.zoomAnim) {
			const a = this.zoomAnim
			const t = a.ms > 0 ? Math.min(1, (now - a.t0) / a.ms) : 1
			const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2
			this.cu = a.from[0] + (a.to[0] - a.from[0]) * e
			this.cv = a.from[1] + (a.to[1] - a.from[1]) * e
			this.scale = Math.exp(a.from[2] + (a.to[2] - a.from[2]) * e)
			this.clamp()
			this.dirty = true
			if (t >= 1) this.zoomAnim = null
		}
		if (!this.dragging && (this.vel[0] || this.vel[1])) {
			const k = Math.exp(-dt * 4.2)
			this.cu += (this.vel[0] * dt) / this.scale
			this.cv += (this.vel[1] * dt) / this.scale
			this.vel[0] *= k
			this.vel[1] *= k
			if (Math.hypot(...this.vel) < 6) this.vel = [0, 0]
			this.clamp()
			this.dirty = true
		}
		if (this.follow) {
			const p = this.follow()
			if (p) {
				const k = 1 - Math.exp(-dt * 5)
				this.cu += (p[0] - this.cu) * k
				this.cv += (p[1] - this.cv) * k
				this.clamp()
				this.dirty = true
			}
		}
	}

	attach(onTap) {
		const c = this.canvas
		const pts = new Map()
		let last = null, moved = 0, downAt = 0, lastTap = 0, pinch = null
		const hist = []
		c.addEventListener('pointerdown', (e) => {
			c.setPointerCapture(e.pointerId)
			pts.set(e.pointerId, [e.clientX, e.clientY])
			this.vel = [0, 0]
			this.zoomAnim = null
			if (pts.size === 1) {
				last = [e.clientX, e.clientY]
				moved = 0
				downAt = performance.now()
				this.dragging = true
				hist.length = 0
			} else if (pts.size === 2) {
				const [a, b] = [...pts.values()]
				pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] }
			}
		})
		c.addEventListener('pointermove', (e) => {
			if (!pts.has(e.pointerId)) {
				this.hover?.(e.clientX, e.clientY)
				return
			}
			pts.set(e.pointerId, [e.clientX, e.clientY])
			if (pts.size === 2 && pinch) {
				const [a, b] = [...pts.values()]
				const d = Math.hypot(a[0] - b[0], a[1] - b[1]), m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
				this.zoomAt(m[0], m[1], d / pinch.d)
				this.cu -= (m[0] - pinch.m[0]) / this.scale
				this.cv += (m[1] - pinch.m[1]) / this.scale
				this.clamp()
				pinch = { d, m }
				moved += 10
				this.follow = null
				this.unfollow?.()
				return
			}
			if (pts.size === 1 && last) {
				const dx = e.clientX - last[0], dy = e.clientY - last[1]
				moved += Math.abs(dx) + Math.abs(dy)
				if (moved > 4) {
					if (this.follow) {
						this.follow = null
						this.unfollow?.()
					}
					c.classList.add('dragging')
				}
				this.cu -= dx / this.scale
				this.cv += dy / this.scale
				this.touched = performance.now()
				this.clamp()
				last = [e.clientX, e.clientY]
				hist.push([performance.now(), e.clientX, e.clientY])
				while (hist.length > 6) hist.shift()
				this.dirty = true
			}
		})
		const up = (e) => {
			if (!pts.has(e.pointerId)) return
			pts.delete(e.pointerId)
			if (pts.size === 1) {
				last = [...pts.values()][0]
				pinch = null
				return
			}
			if (pts.size) return
			this.dragging = false
			c.classList.remove('dragging')
			const now = performance.now()
			if (moved < 6 && now - downAt < 500) {
				if (now - lastTap < 320) {
					this.animateTo(...this.toPlane(e.clientX, e.clientY), this.scale * 2.4, 500)
					lastTap = 0
				} else {
					lastTap = now
					onTap?.(e.clientX, e.clientY)
				}
			} else if (hist.length >= 2) {
				const a = hist[0], b = hist[hist.length - 1]
				const dt = (b[0] - a[0]) / 1000
				if (dt > 0 && now - b[0] < 80) this.vel = [-(b[1] - a[1]) / dt, (b[2] - a[2]) / dt]
				const sp = Math.hypot(...this.vel)
				if (sp > 4000) this.vel = this.vel.map((v) => (v * 4000) / sp)
			}
			pinch = null
		}
		c.addEventListener('pointerup', up)
		c.addEventListener('pointercancel', up)
		c.addEventListener(
			'wheel',
			(e) => {
				e.preventDefault()
				this.zoomAnim = null
				let dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1)
				const k = e.ctrlKey ? 0.012 : 0.0022
				this.zoomAt(e.clientX, e.clientY, Math.exp(-Math.max(-300, Math.min(300, dy)) * k))
			},
			{ passive: false },
		)
		window.addEventListener('keydown', (e) => {
			if (e.target.closest?.('input, textarea') || e.metaKey || e.ctrlKey || e.altKey) return
			const k = { '+': 1.5, '=': 1.5, '-': 1 / 1.5, _: 1 / 1.5 }[e.key]
			if (k) this.animateTo(this.cu, this.cv, this.scale * k, 300)
			const pan = 120 / this.scale
			const d = { ArrowLeft: [-pan, 0], ArrowRight: [pan, 0], ArrowUp: [0, pan], ArrowDown: [0, -pan] }[e.key]
			if (d) this.animateTo(this.cu + d[0], this.cv + d[1], this.scale, 250)
		})
	}
}
