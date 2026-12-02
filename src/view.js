// Camera state and gestures: drag to pan (with inertia), wheel / pinch / double-tap to zoom, twist or right-drag
// to turn.
//
// The map is drawn from cached tiles cut for one camera (`cam`). Turning or tilting moves the camera's goal at once,
// but the screen keeps showing the old tiles, carried by a 2D map (`disp`) that is exact for the ground, until tiles
// for the new camera are ready; then it switches over.
import { MAX_SCALE } from './config.js'
import { camera, plane, ground, planeBounds, transition, turn, wrap, apply, invert, IDENTITY, TILT, TOP, STEP } from './camera.js'

const TURN_MS = 480
// a cut under fog: the fog comes in, the camera moves while the view is covered, then the fog lifts
const FOG_IN = 350, FOG_HOLD = 80, FOG_OUT = 600
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches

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
		this.cam = camera(0, TILT)
		this.goal = { heading: 0, elev: TILT } // where the camera is headed (snapped)
		this.shown = { heading: 0, elev: TILT } // what the screen shows right now
		this.disp = IDENTITY
		this.dispInv = IDENTITY
		this.twist = null // a turn in progress under the user's fingers: { base, deg }
		this.turnAnim = null
		this.nextPending = 0
		this.onCamera = null
		this.fogCut = null // { t0, moved, movedAt }
		this.mapBusy = false // tiles still to draw for this view (set by main.js)
	}
	setBounds(b) {
		this.b = b // {X0,Y0,X1,Y1}
		this.planeBounds()
	}
	planeBounds() {
		if (this.b) this.pb = planeBounds(this.cam, this.b.X0, this.b.Y0, this.b.X1, this.b.Y1)
	}

	// ---------------------------------------------------------------- the camera
	get heading() {
		return this.goal.heading
	}
	get top() {
		return this.goal.elev >= TOP
	}
	/** Turn by deg degrees (positive turns the camera clockwise, so the map turns anticlockwise). */
	rotateBy(deg) {
		this.setCamera(Math.round((this.goal.heading + deg) / STEP) * STEP, this.goal.elev)
	}
	setHeading(h) {
		this.setCamera(h, this.goal.elev)
	}
	setTop(on) {
		this.setCamera(this.goal.heading, on ? TOP : TILT)
	}
	setCamera(heading, elev, animate = true) {
		heading = wrap(heading)
		this.goal = { heading, elev }
		this.touched = performance.now()
		if (!animate || reducedMotion) {
			this.turnAnim = null
			this.shown = { ...this.goal }
		} else this.turnAnim = { from: { ...this.shown }, to: { ...this.goal }, t0: performance.now(), ms: TURN_MS }
		this.goalCam = camera(heading, elev)
		this.waitSince = performance.now()
		this.nextPending = Infinity
		this.updateDisp()
		this.onCamera?.()
	}
	get turning() {
		return !!(this.twist || this.turnAnim || this.goalCam && this.goalCam.key !== this.cam.key)
	}
	updateDisp() {
		const s = this.shown
		const same = Math.abs(turn(this.cam.heading, s.heading)) < 1e-6 && Math.abs(s.elev - this.cam.elev) < 1e-6
		this.disp = same ? IDENTITY : transition(this.cam, s.heading, s.elev)
		this.dispInv = same ? IDENTITY : invert(this.disp)
		this.dirty = true
	}
	// The view the camera is turning to, for its tiles to be rendered ahead (none while the user is still turning).
	// The view the camera is turning to, for its tiles to be rendered ahead. Mid-twist, that's the heading it
	// would snap to if let go now.
	nextView() {
		let cam = this.goalCam
		if (this.twist) {
			const h = wrap(Math.round(this.shown.heading / STEP) * STEP)
			if (!this.twistCam || this.twistCam.heading !== h || this.twistCam.elev !== this.goal.elev) this.twistCam = camera(h, this.goal.elev)
			cam = this.twistCam
		}
		if (!cam || cam.key === this.cam.key) return null
		const [cu, cv] = plane(cam, ...ground(this.cam, this.cu, this.cv))
		return { cam, cu, cv, scale: this.scale, W: this.W, H: this.H, dpr: this.dpr }
	}
	// Change over to the goal camera, keeping the same ground point in the middle of the screen.
	switchCamera() {
		const from = this.cam, to = this.goalCam
		const carry = (u, v) => plane(to, ...ground(from, u, v))
		;[this.cu, this.cv] = carry(this.cu, this.cv)
		if (this.zoomAnim) {
			const a = this.zoomAnim
			a.from = [...carry(a.from[0], a.from[1]), a.from[2]]
			a.to = [...carry(a.to[0], a.to[1]), a.to[2]]
		}
		this.cam = to
		this.planeBounds()
		this.updateMin()
		this.clamp()
		this.updateDisp()
		this.onCamera?.()
	}
	stepCamera(now) {
		if (this.turnAnim) {
			const a = this.turnAnim
			const t = Math.min(1, (now - a.t0) / a.ms)
			const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2
			this.shown = { heading: wrap(a.from.heading + turn(a.from.heading, a.to.heading) * e), elev: a.from.elev + (a.to.elev - a.from.elev) * e }
			if (t >= 1) {
				this.turnAnim = null
				this.shown = { ...a.to }
				this.waitSince = now
			}
			this.updateDisp()
			this.onCamera?.()
		} else if (this.twist) {
			this.shown = { heading: wrap(this.twist.base + this.twist.deg), elev: this.goal.elev }
			this.updateDisp()
		}
		// once there and the new tiles are ready (or have been a while coming), switch over
		if (!this.twist && !this.turnAnim && this.goalCam && this.goalCam.key !== this.cam.key && (this.nextPending === 0 || now - this.waitSince > 5000)) this.switchCamera()
	}
	startTwist() {
		this.twist = { base: this.shown.heading, deg: 0 }
		this.turnAnim = null
	}
	endTwist() {
		if (!this.twist) return
		const h = this.shown.heading
		this.twist = null
		this.shown = { heading: h, elev: this.goal.elev }
		this.setCamera(Math.round(h / STEP) * STEP, this.goal.elev)
	}

	// ---------------------------------------------------------------- the plane and the screen
	/** Move the view by an offset given in the displayed plane (metres; x right, y up the screen). */
	panDisplay(du, dv) {
		const [a, b] = apply(this.dispInv, du, dv)
		this.cu += a
		this.cv += b
	}
	/** The ground point in the middle of the screen. */
	groundCenter() {
		return ground(this.cam, this.cu, this.cv)
	}
	/** The plane point that puts world point (x, y) in the middle of the screen. */
	planeAt(x, y, z = 0) {
		return plane(this.cam, x, y, z)
	}
	lookAt(x, y) {
		;[this.cu, this.cv] = plane(this.cam, x, y)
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
		if (!this.pb) return
		const w = this.pb.u1 - this.pb.u0, h = this.pb.v1 - this.pb.v0
		this.minScale = 0.94 * Math.min(this.W / w, this.H / h)
	}
	clamp() {
		this.scale = Math.min(MAX_SCALE, Math.max(this.minScale, this.scale))
		if (!this.pb) return
		const { u0, u1, v0, v1 } = this.pb
		const hu = this.W / 2 / this.scale, hv = this.H / 2 / this.scale
		// keep the model on screen; when it is smaller than the screen, centre it
		const cl = (x, a, b) => Math.min(b, Math.max(a, x))
		const mu = hu * 0.8, mv = hv * 0.8
		this.cu = 2 * hu >= u1 - u0 ? (u0 + u1) / 2 : cl(this.cu, u0 + hu - mu, u1 - hu + mu)
		this.cv = 2 * hv >= v1 - v0 ? (v0 + v1) / 2 : cl(this.cv, v0 + hv - mv, v1 - hv + mv)
	}
	// screen (CSS px) <-> plane (u, v)
	toPlane(x, y) {
		const [a, b] = apply(this.dispInv, (x - this.W / 2) / this.scale, -(y - this.H / 2) / this.scale)
		return [this.cu + a, this.cv + b]
	}
	toScreen(u, v) {
		const [a, b] = apply(this.disp, u - this.cu, v - this.cv)
		return [a * this.scale + this.W / 2, -b * this.scale + this.H / 2]
	}
	worldToScreen(x, y, z = 0) {
		return this.toScreen(...plane(this.cam, x, y, z))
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
		this.stepCamera(now)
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
			this.panDisplay((this.vel[0] * dt) / this.scale, (this.vel[1] * dt) / this.scale)
			this.vel[0] *= k
			this.vel[1] *= k
			if (Math.hypot(...this.vel) < 6) this.vel = [0, 0]
			this.clamp()
			this.dirty = true
		}
		const cut = this.fogCut
		if (cut && !cut.moved && now - cut.t0 >= FOG_IN) {
			// covered: jump straight to what is being followed
			cut.moved = true
			cut.movedAt = now
			const p = this.followTarget()
			if (p) {
				;[this.cu, this.cv] = p
				this.zoomAnim = null
				this.vel = [0, 0]
				this.clamp()
				this.dirty = true
			}
		}
		// hold the fog a little longer (up to a second or so) while the map there is still being drawn
		// (judged from the frame after the move, when mapBusy describes the new place)
		if (cut && cut.moved && now > cut.movedAt && this.mapBusy && now - cut.t0 > FOG_IN + FOG_HOLD / 2 && now - cut.movedAt < 1200) cut.t0 = Math.max(cut.t0, now - FOG_IN - FOG_HOLD / 2)
		if (cut && now - cut.t0 >= FOG_IN + FOG_HOLD + FOG_OUT) this.fogCut = null
		// while the fog comes in the camera waits, rather than sweeping across the map under it
		if (this.follow && !(cut && !cut.moved)) {
			const p = this.followTarget()
			if (p) {
				const k = 1 - Math.exp(-dt * 5)
				this.cu += (p[0] - this.cu) * k
				this.cv += (p[1] - this.cv) * k
				this.clamp()
				this.dirty = true
			}
		}
	}
	// The middle of the screen that puts the followed vehicle where it is wanted on screen, or null.
	followTarget() {
		const f = this.follow?.()
		if (!f) return null
		// f: the world point to follow, and where on screen to keep it (px from the middle)
		const [x, y, z, sx, sy] = f
		const [pu, pv] = plane(this.cam, x, y, Math.max(0, z))
		const [ou, ov] = apply(this.dispInv, sx / this.scale, -sy / this.scale)
		return [pu - ou, pv - ov]
	}
	/** Cut to the followed vehicle's new place under fog, instead of sweeping the camera across the map. */
	cut() {
		const now = performance.now()
		const c = this.fogCut
		// already on its way in: it will move to wherever the vehicle is by then
		if (c && !c.moved) return
		// (resuming from the fog as thick as it is now: the inverse of the ease in fogAlpha)
		const a = this.fogAlpha(now)
		this.fogCut = { t0: now - (0.5 - Math.sin(Math.asin(1 - 2 * a) / 3)) * FOG_IN, moved: false }
	}
	/** How thick the fog of a cut is, 0 to 1. */
	fogAlpha(now) {
		const c = this.fogCut
		if (!c) return 0
		const e = now - c.t0
		const ease = (t) => t * t * (3 - 2 * t)
		if (e < FOG_IN) return ease(e / FOG_IN)
		if (e < FOG_IN + FOG_HOLD) return 1
		return 1 - ease(Math.min(1, (e - FOG_IN - FOG_HOLD) / FOG_OUT))
	}

	// Turn the shown view by deg about screen point (x, y), keeping the ground there in place.
	twistAt(x, y, deg) {
		if (!this.twist) this.startTwist()
		const [pu, pv] = this.toPlane(x, y)
		this.twist.deg += deg
		this.shown = { heading: wrap(this.twist.base + this.twist.deg), elev: this.goal.elev }
		this.updateDisp()
		const [qu, qv] = this.toPlane(x, y)
		this.cu += pu - qu
		this.cv += pv - qv
		this.clamp()
		this.touched = performance.now()
		this.onCamera?.()
	}
	stopFollowing() {
		if (!this.follow) return
		this.follow = null
		this.unfollow?.()
	}

	attach(onTap) {
		const c = this.canvas
		const pts = new Map()
		let last = null, moved = 0, downAt = 0, lastTap = 0, pinch = null, turning = false
		const hist = []
		const angle = (a, b) => (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI
		c.addEventListener('contextmenu', (e) => e.preventDefault())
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
				// right button, or shift with the left: turn the map instead of moving it
				turning = e.pointerType === 'mouse' && (e.button === 2 || e.shiftKey)
				if (turning) c.classList.add('turning')
			} else if (pts.size === 2) {
				const [a, b] = [...pts.values()]
				// a twist only turns the map once it is clearly meant (pinching alone wobbles a few degrees)
				pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], ang: angle(a, b), twist: 0, on: false }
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
				const ang = angle(a, b)
				let da = ang - pinch.ang
				if (da > 180) da -= 360
				if (da < -180) da += 360
				pinch.twist += da
				if (!pinch.on && Math.abs(pinch.twist) > 14) {
					pinch.on = true
					da = pinch.twist
				}
				// fingers turning clockwise on screen turn the map clockwise: the camera turns the other way
				if (pinch.on) this.twistAt(m[0], m[1], -da)
				this.zoomAt(m[0], m[1], d / pinch.d)
				this.panDisplay(-(m[0] - pinch.m[0]) / this.scale, (m[1] - pinch.m[1]) / this.scale)
				this.clamp()
				Object.assign(pinch, { d, m, ang })
				moved += 10
				this.stopFollowing()
				return
			}
			if (pts.size === 1 && last) {
				const dx = e.clientX - last[0], dy = e.clientY - last[1]
				moved += Math.abs(dx) + Math.abs(dy)
				last = [e.clientX, e.clientY]
				if (turning) {
					if (moved > 4) this.twistAt(this.W / 2, this.H / 2, -dx * 0.3)
					return
				}
				if (moved > 4) {
					this.stopFollowing()
					c.classList.add('dragging')
				}
				this.panDisplay(-dx / this.scale, dy / this.scale)
				this.touched = performance.now()
				this.clamp()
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
				hist.length = 0
				if (pinch?.on) this.endTwist()
				pinch = null
				return
			}
			if (pts.size) return
			this.dragging = false
			c.classList.remove('dragging', 'turning')
			if (this.twist) {
				this.endTwist()
				pinch = null
				turning = false
				return
			}
			const now = performance.now()
			if (turning) {
				turning = false
			} else if (moved < 6 && now - downAt < 500) {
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
			if (d) {
				const [a, b] = apply(this.dispInv, d[0], d[1])
				this.animateTo(this.cu + a, this.cv + b, this.scale, 250)
			}
			const key = e.key.toLowerCase()
			if (key === 'q') this.rotateBy(-STEP)
			else if (key === 'e') this.rotateBy(STEP)
			else if (key === 'n') this.setHeading(0)
			else if (key === 't') this.setTop(!this.top)
		})
	}
}
