import { createGL } from './gl.js'
import { MapRenderer } from './map.js'
import { View } from './view.js'
import { skyState } from './sky.js'
import { project, unproject, hex } from './config.js'
import { TILT, TOP } from './camera.js'
import { Trains } from './trains.js'
import { Overlay } from './overlay.js'
import { UI } from './ui.js'
import { welcomeTrain } from './welcome.js'

const params = new URLSearchParams(location.search)
const canvas = document.getElementById('gl')
const cover = document.getElementById('welcome')
const stopWelcome = welcomeTrain(document.getElementById('welcome-train'))
const FOG = hex('#d9e0e3')
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches

// Replace the welcome line with a message when the app can't start.
function fail(message) {
	const p = cover.querySelector('p')
	p.textContent = message
	p.classList.add('error')
	cover.setAttribute('role', 'alert')
	cover.dataset.failed = '1'
	stopWelcome()
}

// The cover is the colour the map fades into: tinted for night like the map itself.
{
	const sky = skyState(Date.now())
	const fog = FOG.map((c, i) => Math.round(c * sky.tint[i] * 255))
	cover.style.setProperty('--fog', fog.join(' '))
	if (sky.night > 0.5) {
		cover.style.setProperty('--ink', '#e8edf1')
		cover.style.setProperty('--glow', 'rgb(8 13 32 / .5)')
	}
	document.querySelector('meta[name=theme-color]').content = `rgb(${fog.join(',')})`
}

const gl = createGL(canvas)
if (!gl) {
	fail('Tiny MBTA needs WebGL 2, which this browser doesn’t offer.')
	throw new Error('no webgl2')
}
const view = new View(canvas)
const map = new MapRenderer(gl, './')
const trains = new Trains(gl, './')
let overlay, ui
window.__tiny = { view, map, trains }

const START = { lon: -71.0605, lat: 42.3555, scale: 0.55 }

async function boot() {
	await Promise.all([map.load(), trains.load()])
	// the camera: ?heading=90 and ?top=1, or from a shared view's hash (below)
	let heading = Number(params.get('heading')) || 0, top = params.get('top') === '1'
	let at = project(START.lon, START.lat)
	view.scale = Number(params.get('z')) || START.scale
	if (params.get('at')) {
		const [lon, lat] = params.get('at').split(',').map(Number)
		at = project(lon, lat)
	}
	if (params.get('xy')) at = params.get('xy').split(',').map(Number)
	// a shared view: #lat,lon,zoom[,heading[,tilt]] (kept up to date as the map is moved)
	const shared = location.hash.slice(1).split(',').map(Number)
	if (shared.length >= 3 && shared.length <= 5 && shared.every(Number.isFinite)) {
		at = project(shared[1], shared[0])
		view.scale = shared[2]
		if (shared.length >= 4) heading = shared[3]
		top = shared[4] === TOP
	}
	view.setCamera(heading, top ? TOP : TILT, false)
	view.switchCamera()
	view.setBounds(map.bounds)
	view.resize()
	view.lookAt(...at)
	view.clamp()
	trains.mapBounds = map.bounds
	// buses can be hidden (the panel's toggle, remembered; or ?buses=0)
	let buses = params.get('buses')
	try {
		buses ??= localStorage.getItem('tiny-mbta:buses')
	} catch {}
	trains.showBuses = buses !== '0'
	if (params.has('clean')) for (const id of ['hud', 'zoom', 'camera', 'panel-toggle']) document.getElementById(id).style.display = 'none'
	overlay = new Overlay(document.getElementById('labels'), trains)
	ui = new UI(trains, view)
	// the road ahead of the followed vehicle (?peek=0 turns it off)
	overlay.peek = params.get('peek') !== '0'
	// a followed vehicle put down somewhere else entirely: cut to it under fog rather than sweep the map past
	trains.onReplace = (rec, from, to) => {
		if (rec.id !== trains.selected || !view.follow || !opened) return
		const [ax, ay] = view.worldToScreen(from[0], from[1], Math.max(0, from[2] || 0))
		const [bx, by] = view.worldToScreen(to[0], to[1], Math.max(0, to[2] || 0))
		if (Math.hypot(bx - ax, by - ay) > Math.max(view.W, view.H)) view.cut()
	}
	view.attach((x, y) => pick(x, y, true))
	view.hover = (x, y) => canvas.classList.toggle('clickable', !!pick(x, y, false))
	document.getElementById('zoom-in').onclick = () => view.animateTo(view.cu, view.cv, view.scale * 1.8, 350)
	document.getElementById('zoom-out').onclick = () => view.animateTo(view.cu, view.cv, view.scale / 1.8, 350)
	cameraControls()
	window.addEventListener('resize', () => view.resize())
	window.addEventListener('keydown', (e) => {
		if (e.target.closest?.('input, textarea') || e.metaKey || e.ctrlKey || e.altKey) return
		if (e.key === 'Escape' && trains.selected) trains.select(null)
		if (e.key === '0') home()
	})
	// a lost GPU context can't be patched up piecemeal: start over cleanly
	canvas.addEventListener('webglcontextlost', (e) => e.preventDefault())
	canvas.addEventListener('webglcontextrestored', () => location.reload())
	if (params.get('snapshot')) {
		const snap = await (await fetch('snapshot.json')).json()
		trains.start(snap)
	} else trains.start()
	requestAnimationFrame(loop)
}

// Back to the opening view of downtown.
function home() {
	trains.select(null)
	view.animateTo(...view.planeAt(...project(START.lon, START.lat)), START.scale, reducedMotion ? 0 : 700)
}

// The compass (shows north; turns the map back to north) and its turn and bird's-eye buttons.
function cameraControls() {
	const $ = (id) => document.getElementById(id)
	const needle = $('compass-needle'), compass = $('compass'), topBtn = $('top-view')
	$('turn-left').onclick = () => view.rotateBy(-45)
	$('turn-right').onclick = () => view.rotateBy(45)
	compass.onclick = () => view.setHeading(0)
	topBtn.onclick = () => view.setTop(!view.top)
	const sync = () => {
		// the needle follows what is on screen, so it turns with the map as it moves
		needle.style.transform = `rotate(${-view.shown.heading}deg)`
		const north = Math.round(view.heading) % 360 === 0
		compass.setAttribute('aria-label', north ? 'North is up' : 'Turn north up')
		compass.title = north ? 'North is up' : 'Turn north up (N)'
		compass.classList.toggle('turned', !north)
		topBtn.setAttribute('aria-pressed', view.top ? 'true' : 'false')
		topBtn.title = view.top ? 'Tilted view (T)' : 'Bird’s-eye view (T)'
	}
	view.onCamera = sync
	sync()
}

// Keep the address bar pointing at the current view, once it has come to rest.
let hashed = '', hashSettle = 0
function shareView(now, moving) {
	if (moving || !opened) {
		hashSettle = now
		return
	}
	if (now - hashSettle < 500) return
	const [lon, lat] = unproject(...view.groundCenter())
	const cam = view.top ? `,${Math.round(view.heading)},${TOP}` : view.heading ? `,${Math.round(view.heading)}` : ''
	const h = `#${lat.toFixed(5)},${lon.toFixed(5)},${view.scale.toFixed(3)}${cam}`
	if (h === hashed) return
	hashed = h
	hashSettle = now // also spaces out writes: browsers throttle replaceState
	try {
		history.replaceState(null, '', h)
	} catch {}
}

function pick(x, y, act) {
	const list = trains.onScreen || []
	let best = null, bd = 18
	for (const t of list) {
		const dx = t.ex - t.sx, dy = t.ey - t.sy
		const L2 = dx * dx + dy * dy || 1
		const k = Math.max(0, Math.min(1, ((x - t.sx) * dx + (y - t.sy) * dy) / L2))
		const d = Math.hypot(x - (t.sx + dx * k), y - (t.sy + dy * k))
		if (d < bd) {
			bd = d
			best = t
		}
	}
	if (act) {
		trains.select(best ? best.rec.id : null)
		if (best) ui.setFollow(true)
	}
	return best
}

let lastT = performance.now(), opened = false
const bootAt = performance.now()
let fpsN = 0, fpsT = performance.now()
function loop(now) {
	requestAnimationFrame(loop)
	const dt = Math.min(0.1, (now - lastT) / 1000)
	lastT = now
	view.step(now, dt)
	map.pumpRegions(...view.groundCenter())
	const sky = skyState(Date.now())
	view.tint = sky.tint
	view.night = sky.night
	view.fog = FOG.map((c, i) => c * sky.tint[i])
	gl.bindFramebuffer(gl.FRAMEBUFFER, null)
	gl.viewport(0, 0, view.pw, view.ph)
	gl.clearColor(view.fog[0], view.fog[1], view.fog[2], 1)
	gl.depthMask(true)
	gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
	// spend more of the frame on tiles while the cover is up or the view is still
	const moving = view.dragging || view.zoomAnim || view.vel[0] || view.vel[1] || view.follow || view.turning || now - (view.touched || 0) < 250
	// (and under the fog of a cut, which has the new place's tiles to draw before it lifts)
	const covered = !opened || view.fogAlpha(now) >= 1
	const budget = covered ? 40 : moving ? 3 : 6
	const pending = map.draw(view, budget, covered ? 64 : moving ? (map.mobile ? 1 : 2) : 4)
	view.mapBusy = pending > 0
	trains.update(dt)
	const screen = trains.draw(view, map.bounds)
	overlay.resize(view)
	overlay.followed = view.follow && ui.following ? trains.selected : null
	overlay.draw(view, screen)
	if (!opened && !params.has('hold') && now - bootAt > 1200 && ((pending === 0 && (trains.status.ok || trains.status.error)) || now - bootAt > 20000)) open()
	fpsN++
	if (now - fpsT > 1000) {
		window.__tiny.fps = (fpsN * 1000) / (now - fpsT)
		fpsN = 0
		fpsT = now
	}
	shareView(now, moving)
	govern(now, dt)
}

// If frames run long while the map is settled and visible, render at a lower resolution rather than stutter.
let slow = 0
function govern(now, dt) {
	if (!opened || document.hidden || map.pending > 0 || now - bootAt < 8000) {
		slow = 0
		return
	}
	slow = dt > 0.024 ? slow + 1 : Math.max(0, slow - 2)
	if (slow > 90 && view.dpr > 1.25) {
		view.dprCap = Math.max(1.25, view.dpr - 0.5)
		view.resize()
		slow = 0
		console.info('Tiny MBTA: lowering resolution to', view.dpr)
	}
}

function open() {
	opened = true
	// a gentle settle from a little further out, as the cover lifts
	if (!reducedMotion) {
		const target = view.scale
		view.scale = Math.max(view.minScale, target * 0.62)
		view.animateTo(view.cu, view.cv, target, 2600)
	}
	cover.classList.add('open')
	setTimeout(() => {
		cover.remove()
		stopWelcome()
	}, 2200)
}

boot().catch((e) => {
	console.error(e)
	document.body.dataset.error = String(e.stack || e)
	if (!opened) fail('Tiny MBTA couldn’t load its map. Check the connection and reload to try again.')
})
